import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { replay } from './src/replay.mjs';
import { makeReport } from './src/report.mjs';

const directory = new URL('./fixtures/demo/', import.meta.url);
const read = (name) => readFileSync(new URL(name, directory));
const descriptors = ['writer', 'relay', 'reader'].map((role) => read(role + '.pb'));
const root = read('root.txt').toString().trim();
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const corpus = [
  ['capture.bin', 8, '414139726745c23a77748d9f89607705e557d55a10e53f09483e5c6b0316ccc2'],
  ['merge.bin', 10, 'e40d8d195f3c96aba0c608d2a28306c5b74111a759fa2d88ce3600485c120585'],
].map(([name, count, checksum]) => ({ count, checksum, input: { descriptors, root, capture: read(name) } }));

const corpusChecksum = sha256(Buffer.concat([...descriptors, ...corpus.map(({ input }) => input.capture)]));
if (corpusChecksum !== 'aa5a307971abd4268858940dd2e2b419b45553b4560616ae14f7baff20d5bff5') {
  throw new Error('Benchmark corpus checksum mismatch');
}

const warmups = 30;
const samples = 20;
const repetitions = 12;
const batch = Array.from({ length: repetitions }, () => corpus).flat();
const fieldsPerSample = batch.reduce((count, item) => count + item.count, 0);
const batchDurations = [];
const replayDurations = [];

for (let sample = 0; sample < warmups + samples; sample++) {
  const reports = [];
  const start = performance.now();
  for (const { input } of batch) {
    const replayStart = performance.now();
    const stream = replay(input);
    // Report construction validates provenance and compares both routes against the capture.
    const report = makeReport(input, { trace: stream, routes: stream.routes });
    const replayDuration = performance.now() - replayStart;
    if (sample >= warmups) replayDurations.push(replayDuration);
    reports.push(report);
  }
  const duration = performance.now() - start;
  for (const [index, report] of reports.entries()) {
    const { count, checksum } = batch[index];
    if (report.trace.occurrences.length !== count || sha256(JSON.stringify(report)) !== checksum) {
      throw new Error('Benchmark report checksum or occurrence count mismatch');
    }
  }
  if (sample >= warmups) batchDurations.push(duration);
}

const totalMs = batchDurations.reduce((sum, duration) => sum + duration, 0);
replayDurations.sort((a, b) => a - b);
const percentile = (fraction) => replayDurations[Math.ceil(replayDurations.length * fraction) - 1];
console.log(JSON.stringify({
  tracedFieldsPerSecond: fieldsPerSample * samples * 1000 / totalMs,
  p50Ms: percentile(0.5),
  p95Ms: percentile(0.95),
  peakRssBytes: process.resourceUsage().maxRSS * 1024,
}));
