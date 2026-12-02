import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer } from '../../src/server.mjs';
import { diagnosticExample, report, request, requestLimits } from '../../contracts/examples.mjs';

async function start(t, options) {
  const server = createServer(options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new URL('http://127.0.0.1:' + server.address().port);
}

function send(url, path, { method = 'GET', headers, chunks = [] } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { path, method, headers }, (res) => {
      const body = [];
      res.on('data', (chunk) => body.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(body).toString() }));
    });
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

function post(url, value, headers = {}) {
  return fetch(new URL('/api/replay', url), {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(value),
  });
}

test('default workbench URL, demo and replay produce usable responses', async (t) => {
  const url = await start(t);
  const page = await send(url, '/');
  assert.equal(page.status, 200);
  assert.match(page.body, /Field Survival/i);
  const demo = await fetch(new URL('/api/demo', url));
  assert.equal(demo.status, 200);
  const demoReport = await demo.json();
  assert.equal(demoReport.reportVersion, 1);
  assert.equal(demoReport.verdict, 'different');

  const replay = await post(url, request);
  assert.equal(replay.status, 200);
  const actual = await replay.json();
  assert.equal(actual.verdict, 'different');
  assert.deepEqual(actual.input, report.input);

  const empty = await post(url, { ...request, capture: '' });
  assert.equal(empty.status, 200);
  const emptyReport = await empty.json();
  assert.equal(emptyReport.input.captureHex, '');
  assert.deepEqual(emptyReport.findings, []);
  if (emptyReport.verdict === 'indeterminate') {
    assert.match(emptyReport.diagnostics.at(-1).message, /engine modules are unavailable/);
    assert.equal(emptyReport.routes.binary.status, 'indeterminate');
    assert.equal(emptyReport.routes.gateway.status, 'indeterminate');
  } else {
    assert.equal(emptyReport.verdict, 'clean');
  }

  const malformed = await post(url, { ...request, capture: 'gA==' });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).diagnostics[0].code, 'TRUNCATED_VARINT');
});

test('replay and demo pass binary data to the same analyzer and return JSON reports', async (t) => {
  const expected = {
    descriptors: request.descriptors.map((item) => Buffer.from(item, 'base64')),
    root: request.root, capture: Buffer.from(request.capture, 'base64'),
  };
  const inputs = [];
  const url = await start(t, {
    demoInput: expected,
    async analyze(input) {
      inputs.push(input);
      return inputs.length === 3 ? { ...report, verdict: 'indeterminate' } : report;
    },
  });
  for (const call of [() => post(url, request, { Origin: url.origin }),
    () => fetch(new URL('/api/demo', url)), () => post(url, { ...request, capture: '' })]) {
    const response = await call();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.deepEqual(await response.json(), inputs.length === 3 ? { ...report, verdict: 'indeterminate' } : report);
  }
  assert.deepEqual(inputs, [expected, expected, { ...expected, capture: Buffer.alloc(0) }]);
});

test('serves only UI assets and checks raw request paths, local authorities and origins', async (t) => {
  const uiRoot = await mkdtemp(join(tmpdir(), 'field-ui-'));
  t.after(() => rm(uiRoot, { recursive: true, force: true }));
  await writeFile(join(uiRoot, 'index.html'), '<title>Field Survival</title>');
  await writeFile(join(uiRoot, 'app.mjs'), 'export {};');
  const url = await start(t, { uiRoot });
  const page = await send(url, '/');
  assert.equal(page.status, 200);
  assert.equal(page.body, '<title>Field Survival</title>');
  const asset = await send(url, '/app.mjs?v=1', { method: 'HEAD' });
  assert.equal(asset.status, 200);
  assert.match(asset.headers['content-type'], /^text\/javascript/);
  assert.equal(asset.body, '');
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/..%5cpackage.json',
    '/%252e%252e/package.json', '/%00index.html', '//index.html', 'http://127.0.0.1/index.html']) {
    assert.equal((await send(url, path)).status, 400, path);
  }
  assert.equal((await send(url, '/missing.mjs')).status, 404);
  assert.equal((await send(url, '/api/unknown')).status, 404);
  for (const headers of [{ Host: 'example.invalid:' + url.port }, { Origin: 'https://example.invalid' }, { Origin: 'null' }]) {
    assert.equal((await send(url, '/', { headers })).status, 403);
  }
  const denied = await send(url, '/api/replay');
  assert.equal(denied.status, 405);
  assert.equal(denied.headers.allow, 'POST');
});

test('rejects malformed shape, UTF-8, JSON, media types and noncanonical base64 before analysis', async (t) => {
  let calls = 0;
  const url = await start(t, { analyze() { calls++; return report; } });
  for (const input of [null, [], { ...request, extra: true }, { ...request, root: 'bad name' },
    { ...request, descriptors: [] }, { ...request, descriptors: ['', 'YQ==', 'YQ=='] },
    { ...request, capture: 'YQ' }, { ...request, capture: 'YR==' }, { ...request, capture: 'YQ==\n' }]) {
    const response = await post(url, input);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).diagnostics[0].code, 'INVALID_REQUEST');
  }
  for (const [type, chunk] of [['application/json', '{'], ['application/json', Buffer.from([255])],
    ['text/plain', JSON.stringify(request)], ['application/json; charset=ascii', JSON.stringify(request)]]) {
    const response = await send(url, '/api/replay', { method: 'POST', headers: { 'Content-Type': type }, chunks: [chunk] });
    assert.equal(response.status, 400);
  }
  assert.equal(calls, 0);
});

test('rejects oversized declared, streamed and decoded inputs with LIMIT_EXCEEDED', async (t) => {
  const url = await start(t);
  const headers = { 'Content-Type': 'application/json' };
  const declared = await send(url, '/api/replay', {
    method: 'POST', headers: { ...headers, 'Content-Length': requestLimits.maxBodyBytes + 1 },
  });
  assert.equal(declared.status, 413);
  assert.equal(JSON.parse(declared.body).diagnostics[0].code, 'LIMIT_EXCEEDED');
  const streamed = await send(url, '/api/replay', {
    method: 'POST', headers, chunks: [Buffer.alloc(requestLimits.maxBodyBytes), 'x'],
  });
  assert.equal(streamed.status, 413);
  assert.equal(JSON.parse(streamed.body).diagnostics[0].code, 'LIMIT_EXCEEDED');
  for (const input of [
    { ...request, capture: Buffer.alloc(requestLimits.maxCaptureBytes + 1).toString('base64') },
    { ...request, descriptors: [Buffer.alloc(requestLimits.maxDescriptorBytes + 1).toString('base64'), ...request.descriptors.slice(1)] },
  ]) {
    const response = await post(url, input);
    assert.equal(response.status, 413);
    assert.equal((await response.json()).diagnostics[0].code, 'LIMIT_EXCEEDED');
  }
});

test('parser diagnostics preserve locations and unexpected exceptions receive a generic 500', async (t) => {
  let calls = 0;
  const url = await start(t, {
    analyze() {
      if (++calls === 1) throw Object.assign(new Error(), { diagnostic: diagnosticExample.diagnostics[0] });
      throw new Error('Private failure\x1b');
    },
  });
  const badInput = await post(url, request);
  assert.equal(badInput.status, 400);
  assert.deepEqual(await badInput.json(), diagnosticExample);
  const failure = await post(url, request);
  assert.equal(failure.status, 500);
  assert.deepEqual(await failure.json(), {
    diagnostics: [{ code: 'INTERNAL_ERROR', stage: 'request', message: 'Request failed' }],
  });
});
