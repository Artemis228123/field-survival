import assert from 'node:assert/strict';
import { test } from 'node:test';
import { report, request, requestLimits } from '../../contracts/examples.mjs';
import {
  indexReport, visibleRows, recoverSelection, moveSelection,
  cellEvidence, validateInput, makeRequest, latestRequest,
} from '../../src/ui/model.mjs';

const model = indexReport(report);
const [shipment, handoff] = model.rows;
const stages = report.routeStages.gateway;
const initial = { row: handoff.index, stage: 'json-projection' };

test('selection joins a lost field to its original value and record bytes', () => {
  const { events, original } = cellEvidence(model, handoff, 'gateway', 'json-projection');
  assert.equal(handoff.path, 'delivery.details.handoff_code');
  assert.equal(events[0].state, 'absent');
  assert.deepEqual(original[0].recordSpan, [15, 20]);
  assert.deepEqual(original[0].valueSpan, [17, 20]);
  assert.equal(original[0].recordHex, '3a03414243');
  assert.equal(original[0].valueHex, '414243');

  const restored = cellEvidence(model, handoff, 'binary', 'reader-decode');
  assert.deepEqual(restored.events[0].value, { kind: 'string', data: 'ABC' });
  const projected = cellEvidence(model, shipment, 'gateway', 'json-projection');
  assert.equal(projected.events[0].locus.pointer, '/shipmentId');
  assert.equal(projected.events[0].value.data, '18446744073709551615');
});

test('search, losses and nested zoom compose without crossing segment boundaries', () => {
  const { rows } = model;
  assert.deepEqual(visibleRows(rows, { query: ' HANDOFF ', losses: true, scope: ['delivery', 'details'] }), [handoff]);
  assert.deepEqual(visibleRows(rows, { query: '2.1.7' }), [handoff]);
  assert.deepEqual(visibleRows(rows, { query: 'shipment', losses: true }), []);
  assert.deepEqual(visibleRows(rows, { scope: ['deliver'] }), []);
});

test('keyboard moves within visible cells and focus recovers after filtering or switching routes', () => {
  const { rows } = model;
  assert.deepEqual(moveSelection(rows, stages, initial, 'ArrowUp'), { row: shipment.index, stage: 'json-projection' });
  assert.deepEqual(moveSelection(rows, stages, initial, 'ArrowDown'), initial);
  assert.deepEqual(moveSelection(rows, stages, initial, 'ArrowLeft'), { row: handoff.index, stage: 'relay-decode' });
  assert.deepEqual(moveSelection(rows, stages, initial, 'End'), { row: handoff.index, stage: 'reader-decode' });
  assert.deepEqual(moveSelection(rows, stages, initial, 'Home'), { row: handoff.index, stage: 'capture' });
  assert.deepEqual(recoverSelection([shipment], stages, initial), { row: shipment.index, stage: 'json-projection' });
  assert.deepEqual(recoverSelection(rows, report.routeStages.binary, initial), { row: handoff.index, stage: 'capture' });
  assert.equal(recoverSelection([], stages, initial), null);
});

const descriptors = request.descriptors.map(data => new Blob([Buffer.from(data, 'base64')]));
const root = request.root;
const hex = report.input.captureHex.match(/../g).join(' \n');
const valid = { descriptors, root, hex };

test('validates descriptor roles, root and complete hex byte pairs', async () => {
  assert.match(validateInput({ ...valid, descriptors: descriptors.slice(0, 2) }).error, /reader/);
  const oversized = { size: requestLimits.maxDescriptorBytes + 1 };
  assert.match(validateInput({ ...valid, descriptors: [oversized, ...descriptors.slice(1)] }).error, /2 MiB/);
  assert.match(validateInput({ ...valid, root: 'invalid..Root' }).error, /root message/);
  assert.match(validateInput({ ...valid, hex: '' }).error, /file or paste/);
  for (const badHex of ['00 ff z2', '00 b', '   ']) {
    assert.match(validateInput({ ...valid, hex: badHex }).error, /byte pairs/);
  }
  assert.match(validateInput({ ...valid, capture: { size: requestLimits.maxCaptureBytes + 1 } }).error, /1 MiB/);
  assert.deepEqual(await makeRequest(validateInput({ ...valid, root: ' ' + root + ' ' })), request);
  const capture = new Blob([Buffer.from(request.capture, 'base64')]);
  assert.deepEqual(await makeRequest(validateInput({ ...valid, capture, hex: '' })), request);
  assert.equal((await makeRequest(validateInput({ ...valid, capture: new Blob() }))).capture, '');
});

test('dispatch aborts superseded work and ignores stale success and failure', async () => {
  const pending = new Map();
  const published = [];
  const run = latestRequest({
    send: (input, signal) => new Promise((resolve, reject) => pending.set(input, { signal, resolve, reject })),
    publish: value => published.push(value),
  });
  const first = run('demo');
  const second = run('edited');
  const third = run('latest');
  assert.equal(pending.get('demo').signal.aborted, true);
  assert.equal(pending.get('edited').signal.aborted, true);
  pending.get('latest').resolve(report);
  pending.get('demo').resolve(report);
  pending.get('edited').reject(new Error('old error'));
  await Promise.all([first, second, third]);
  assert.deepEqual(published, [{ result: report }]);

  const invalidated = run('before invalid edit');
  await run(null);
  assert.equal(pending.get('before invalid edit').signal.aborted, true);
  pending.get('before invalid edit').resolve(report);
  await invalidated;
  assert.equal(published.length, 1);
});
