import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeReplay } from '../../src/server.mjs';
import { checkOutcomes, fixture } from './fixture.mjs';

for (const [name, start, packed] of [
  ['capture.bin', 12, [[22, 23], [23, 24], [24, 26]]],
  ['merge.bin', 18, [[12, 13], [13, 14], [28, 30]]],
]) {
  test(name + ' matches Google reader values, presence and original bytes', async () => {
    const input = fixture(name);
    const report = await analyzeReplay(input);
    checkOutcomes(report, name);
    const { occurrences, events } = report.trace;
    const handoff = report.findings.find((row) => row.path.join('.') === '2.7');
    const [source] = occurrences.filter((item) => item.path.join('.') === '2.7');
    assert.deepEqual(handoff.occurrenceIds, [source.id]);
    assert.deepEqual(source.recordSpan, [start, start + 8]);
    assert.deepEqual(source.valueSpan, [start + 2, start + 8]);
    assert.equal(input.capture.subarray(...source.recordSpan).toString('hex'), '3a0652422d343832');
    assert.equal(input.capture.subarray(...source.valueSpan).toString(), 'RB-482');
    assert.equal(handoff.binary.firstLoss, undefined);
    assert.equal(handoff.gateway.firstChange, 'relay-decode');
    assert.equal(handoff.gateway.firstLoss, 'json-projection');

    const byId = new Map(events.map((event) => [event.id, event]));
    const history = handoff.gateway.eventIds.map((id) => byId.get(id));
    const projection = history.find((event) => event.stage === 'json-projection');
    assert.equal(history.find((event) => event.stage === 'relay-decode').state, 'unknown');
    assert.equal(history.find((event) => event.state === 'absent'), projection);
    assert.deepEqual(projection.occurrenceIds, [source.id]);
    assert.equal(projection.locus, undefined);
    assert.equal(Object.hasOwn(report.routes.gateway.json.delivery, 'handoffCode'), false);
    assert.deepEqual(occurrences.filter(({ element }) => element !== undefined).map(({ valueSpan }) => valueSpan), packed);
    assert.deepEqual(packed.map((span) => input.capture.subarray(...span).toString('hex')), ['01', '7f', '8001']);

    if (name === 'merge.bin') {
      const delivery = report.findings.find((row) => row.path.join('.') === '2');
      assert.deepEqual(delivery.occurrenceIds, occurrences.filter((row) => row.path.join('.') === '2').map((row) => row.id));
      assert.equal(delivery.occurrenceIds.length, 2);
      const unknown = report.findings.find((row) => row.path.join('.') === '20');
      const forwarded = unknown.binary.eventIds.map((id) => byId.get(id)).find((event) => event.stage === 'relay-binary');
      assert.equal(forwarded.rawHex, 'a00109');
      assert.equal(unknown.gateway.firstLoss, 'json-projection');
    }
  });
}
