import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('benchmark runs with read-only Node permissions and emits one measurement', { timeout: 30_000 }, async () => {
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(process.execPath,
    ['--permission', '--allow-fs-read=.', 'benchmark.mjs'], { cwd, timeout: 25_000 });
  assert.equal(stderr, '');
  assert.match(stdout, /^\{[^\r\n]+\}\r?\n$/);
  const output = JSON.parse(stdout);
  assert.deepEqual(Object.keys(output).sort(), ['p50Ms', 'p95Ms', 'peakRssBytes', 'tracedFieldsPerSecond']);
  for (const value of Object.values(output)) assert.ok(Number.isFinite(value) && value > 0);
  assert.ok(output.p95Ms >= output.p50Ms);
  assert.ok(output.tracedFieldsPerSecond >= 10_000, stdout);
});
