import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cellEvidence, indexReport } from '../../src/ui/model.mjs';
import { checkOutcomes, directory, fixture, roles } from './fixture.mjs';

const cli = fileURLToPath(new URL('../../cli.mjs', import.meta.url));
const file = (name) => fileURLToPath(new URL(name, directory));
const { descriptors, root } = fixture('capture.bin');
const args = roles.flatMap((role) => ['--' + role, file(role + '.pb')]);
const execute = promisify(execFile);

async function runCli(...command) {
  try {
    const result = await execute(process.execPath, [cli, ...command], { timeout: 5000 });
    return { ...result, status: 0 };
  } catch (error) {
    if (typeof error.code !== 'number' || error.signal) throw error;
    return { stdout: error.stdout, stderr: error.stderr, status: error.code };
  }
}

const replayArgs = (capture) => ['replay', ...args, '--root', root, '--capture', capture];

test('file replay returns the rollout verdict and exports the real report', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'field-survival-entry-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const filename = join(temp, 'report.json');
  const command = replayArgs(file('merge.bin'));

  const inline = await runCli(...command);
  assert.equal(inline.status, 1, inline.stderr);
  assert.equal(inline.stderr, '');
  checkOutcomes(JSON.parse(inline.stdout), 'merge.bin');
  assert.deepEqual(await runCli(...command, '--output', filename), { status: 1, stdout: '', stderr: '' });
  assert.equal(await readFile(filename, 'utf8'), inline.stdout);

  const malformed = join(temp, 'malformed.bin');
  await writeFile(malformed, Buffer.of(0x12, 0x03, 0x0a));
  const bad = await runCli(...replayArgs(malformed));
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /^TRUNCATED_LENGTH [^\r\n]+\n$/);
  assert.doesNotMatch(bad.stderr.trimEnd(), /[\p{Cc}\p{Cf}]/u);

  const option = await runCli('replay', '--unexpected\u202e');
  assert.equal(option.status, 2);
  assert.match(option.stderr, /\\u\{202e\}/);
  assert.doesNotMatch(option.stderr, /\u202e/u);
});

test('CLI demo serves the seeded UI and real HTTP replay', { timeout: 30_000 }, async (t) => {
  const start = performance.now();
  const child = spawn(process.execPath, [cli, 'demo', '--no-open'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const url = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(5000) }).then(([line]) => line),
    closed.then(([code]) => { throw new Error('Demo exited with status ' + code + ': ' + stderr); }),
  ]);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const signal = AbortSignal.timeout(20_000);
  const get = (path) => fetch(new URL(path, url), { signal });
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /workbench\.mjs/);
  const demo = await get('/api/demo');
  assert.equal(demo.status, 200);
  const report = await demo.json();
  checkOutcomes(report, 'capture.bin');
  const model = indexReport(report);
  const loss = model.rows.find((row) => row.finding.gateway.firstLoss);
  assert.equal(loss.path, '2.7');
  const { events, original } = cellEvidence(model, loss, 'gateway', loss.finding.gateway.firstLoss);
  assert.equal(events[0].stage, 'json-projection');
  assert.equal(original[0].valueHex, '52422d343832');
  assert.ok(performance.now() - start < 30_000);

  const post = (capture) => fetch(new URL('/api/replay', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ descriptors: descriptors.map((bytes) => bytes.toString('base64')),
      root, capture: capture.toString('base64') }),
    signal,
  });
  const response = await post(fixture('merge.bin').capture);
  assert.equal(response.status, 200);
  checkOutcomes(await response.json(), 'merge.bin');
  for (const malformed of [Buffer.of(0x12, 0x03, 0x0a), Buffer.of(0x12, 0x02, 0x0a, 0x05)]) {
    const error = await post(malformed);
    assert.equal(error.status, 400);
    const { diagnostics } = await error.json();
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].code, 'TRUNCATED_LENGTH');
    assert.equal(diagnostics[0].stage, 'capture');
  }
});
