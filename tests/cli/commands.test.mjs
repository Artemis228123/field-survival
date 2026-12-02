import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../../bin/cli.mjs';
import { report, request } from '../../contracts/examples.mjs';

const fixture = (name) => fileURLToPath(new URL('../foundation/fixtures/' + name, import.meta.url));

test('the CLI replays real files with the default analyzer', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'field-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const capture = join(directory, 'capture.bin');
  await writeFile(capture, Buffer.from(request.capture, 'base64'));
  const args = ['replay', '--writer', fixture('writer.pb'), '--relay', fixture('relay.pb'),
    '--reader', fixture('writer.pb'), '--root', request.root, '--capture', capture];
  const io = captureOutput();
  assert.equal(await runCli(args, io), 1, io.read().stderr);
  const actual = JSON.parse(io.read().stdout);
  assert.equal(actual.verdict, 'different');
  assert.deepEqual(actual.input, report.input);
  assert.equal(io.read().stderr, '');
});

function captureOutput() {
  let stdout = '';
  let stderr = '';
  return {
    stdout: { write: (text) => { stdout += text; } },
    stderr: { write: (text) => { stderr += text; } },
    read: () => ({ stdout, stderr }),
  };
}

test('help advertises the exit codes and invalid arguments go to stderr', async () => {
  const help = captureOutput();
  assert.equal(await runCli(['--help'], help), 0);
  assert.match(help.read().stdout, /0  Clean[\s\S]*1  Changed[\s\S]*2  Invalid[\s\S]*3  Indeterminate/);
  assert.equal(help.read().stderr, '');
  const invalid = captureOutput();
  assert.equal(await runCli(['replay'], invalid), 2);
  assert.deepEqual(invalid.read(), { stdout: '', stderr: 'Missing required option --writer\n' });
});

test('replay reads ordered descriptor files and a binary capture, returns all verdict codes, and exports JSON', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'field-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const capture = join(directory, 'capture with spaces.bin');
  const output = join(directory, 'report.json');
  await writeFile(capture, Buffer.from(request.capture, 'base64'));
  const args = ['replay', '--writer', fixture('writer.pb'), '--relay', fixture('relay.pb'),
    '--reader', fixture('writer.pb'), '--root=' + request.root, '--capture', capture];
  for (const [verdict, expected] of [['clean', 0], ['different', 1], ['indeterminate', 3]]) {
    const io = captureOutput();
    const diagnostics = expected === 3 ? [{ code: 'UNSUPPORTED_VALUE', message: 'Message\x1b\nwith control' }] : [];
    const expectedReport = { ...report, verdict, diagnostics };
    let called = false;
    const exit = await runCli(expected === 1 ? [...args, '--output', output] : args, {
      ...io,
      analyze(input) {
        called = true;
        assert.deepEqual(input, {
          descriptors: request.descriptors.map((item) => Buffer.from(item, 'base64')),
          root: request.root, capture: Buffer.from(request.capture, 'base64'),
        });
        return expectedReport;
      },
    });
    assert.ok(called);
    assert.equal(exit, expected);
    const { stdout, stderr } = io.read();
    if (expected === 1) assert.equal(stdout, '');
    assert.deepEqual(JSON.parse(expected === 1 ? await readFile(output, 'utf8') : stdout), expectedReport);
    assert.equal(stderr, expected === 3 ? 'UNSUPPORTED_VALUE Message\\u{1b}\\u{a}with control\n' : '');
  }
  const io = captureOutput();
  assert.equal(await runCli([...args.slice(0, -1), join(directory, 'missing.bin')], io), 2);
  assert.equal(io.read().stdout, '');
  assert.match(io.read().stderr, /ENOENT/);
});

test('demo prints its bound URL and serves the demo after the browser launcher fails', async (t) => {
  const io = captureOutput();
  const input = { descriptors: request.descriptors.map((entry) => Buffer.from(entry, 'base64')),
    root: request.root, capture: Buffer.from(request.capture, 'base64') };
  let browserUrl;
  assert.equal(await runCli(['demo', '--port', '0'], {
    ...io,
    onListening(server) { t.after(() => { server.close(); return once(server, 'close'); }); },
    launchBrowser(url) {
      browserUrl = url;
      throw new Error('No browser');
    },
    loadDemo: async () => input,
    analyze(actual) {
      assert.equal(actual, input);
      return report;
    },
  }), 0);
  const url = io.read().stdout.trim();
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(url, browserUrl);
  const response = await fetch(url + 'api/demo');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), report);
  assert.match(io.read().stderr, /Browser opening unavailable/);
});

test('serve binds loopback without invoking the browser launcher', async (t) => {
  const io = captureOutput();
  let server;
  let opened = false;
  assert.equal(await runCli(['serve'], {
    ...io,
    onListening(actual) {
      server = actual;
      t.after(() => new Promise((resolve) => server.close(resolve)));
    },
    launchBrowser() { opened = true; },
  }), 0);
  assert.equal(server.address().address, '127.0.0.1');
  assert.equal(io.read().stdout, 'http://127.0.0.1:' + server.address().port + '/\n');
  assert.equal(opened, false);
});
