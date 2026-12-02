import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { diagnosticExample, replayExample, report, request, requestLimits, routeStages, traceExample } from '../../contracts/examples.mjs';
import { loadSchema } from '../../src/descriptors.mjs';
import { decodeScalar, scanWire } from '../../src/wire.mjs';

const schema = JSON.parse(readFileSync(new URL('../../contracts/schema.json', import.meta.url)));
const { $defs: definitions } = schema;
const shape = (value, definition) => {
  const { required, properties } = definitions[definition];
  assert.ok(required.every((key) => Object.hasOwn(value, key)), definition + ' required keys');
  assert.ok(Object.keys(value).every((key) => Object.hasOwn(properties, key)), definition + ' allowed keys');
};
const fixture = (name) => readFileSync(new URL('./fixtures/' + name, import.meta.url));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

function scanPath(bytes, path) {
  let baseOffset = 0;
  let record;
  for (const fieldNumber of path) {
    record = scanWire(bytes, { baseOffset }).find((candidate) => candidate.fieldNumber === fieldNumber);
    if (!record) return undefined;
    bytes = record.value;
    baseOffset = record.valueSpan[0];
  }
  return record;
}

test('HTTP example uses strict base64, ordered real descriptor sets and published limits', () => {
  shape(request, 'request');
  const properties = definitions.request.properties;
  assert.equal(request.descriptors.length, properties.descriptors.minItems);
  assert.equal(properties.descriptors.minItems, properties.descriptors.maxItems);
  assert.match(request.root, new RegExp(properties.root.pattern));
  assert.equal(properties.root.maxLength, requestLimits.maxRootLength);
  assert.equal(definitions.descriptor.maxLength, 4 * Math.ceil(requestLimits.maxDescriptorBytes / 3));
  assert.equal(properties.capture.maxLength, 4 * Math.ceil(requestLimits.maxCaptureBytes / 3));
  assert.equal(definitions.trace.properties.occurrences.maxItems, requestLimits.maxRecords);
  assert.equal(definitions.trace.properties.events.maxItems, requestLimits.maxEvents);
  assert.equal(definitions.path.maxItems, requestLimits.maxDepth + 1);
  assert.ok(Buffer.byteLength(JSON.stringify(request)) <= requestLimits.maxBodyBytes);

  const base64 = new RegExp(definitions.base64.pattern);
  const descriptors = request.descriptors.map((entry) => {
    assert.match(entry, base64);
    const bytes = Buffer.from(entry, 'base64');
    assert.equal(bytes.toString('base64'), entry);
    assert.ok(bytes.length <= requestLimits.maxDescriptorBytes);
    assert.deepEqual(loadSchema(bytes, request.root).diagnostics, []);
    return bytes;
  });
  assert.deepEqual(descriptors, [fixture('writer.pb'), fixture('relay.pb'), fixture('writer.pb')]);
  const capture = Buffer.from(request.capture, 'base64');
  assert.match(request.capture, base64);
  assert.equal(capture.toString('base64'), request.capture);
  assert.ok(capture.length <= requestLimits.maxCaptureBytes);
  assert.equal(capture.toString('hex'), report.input.captureHex);
  assert.equal(hash(capture), report.input.captureSha256);
  assert.deepEqual(report.input.descriptorSha256, {
    writer: hash(descriptors[0]), relay: hash(descriptors[1]), reader: hash(descriptors[2]),
  });
});

test('the report example round-trips both outputs with exact decimal-string values', () => {
  shape(report, 'report');
  shape(report.input, 'inputEvidence');
  shape(report.routes, 'outputs');
  assert.equal(schema.$ref, '#/$defs/report');
  assert.equal(report.reportVersion, definitions.report.properties.reportVersion.const);
  assert.equal(report.verdict, 'different');
  assert.deepEqual(report.routeStages, definitions.report.properties.routeStages.const);
  const roundTrip = JSON.parse(JSON.stringify(report));
  assert.deepEqual(roundTrip, report);
  for (const output of Object.values(report.routes)) {
    shape(output, 'output');
    assert.equal(output.status, 'complete');
    assert.match(output.captureHex, new RegExp(definitions.hex.pattern));
    const record = scanPath(Buffer.from(output.captureHex, 'hex'), [1]);
    assert.equal(decodeScalar(record, 'uint64').toString(), '18446744073709551615');
  }
  const binaryCode = scanPath(Buffer.from(report.routes.binary.captureHex, 'hex'), [2, 1, 7]);
  assert.equal(decodeScalar(binaryCode, 'string'), 'ABC');
  assert.equal(scanPath(Buffer.from(report.routes.gateway.captureHex, 'hex'), [2, 1, 7]), undefined);
  assert.equal(roundTrip.routes.gateway.json.shipmentId, '18446744073709551615');
  assert.equal(roundTrip.findings[0].binary.value.data, roundTrip.routes.gateway.json.shipmentId);
  assert.deepEqual(roundTrip.routes.gateway.json.delivery.details, {});
});

test('the report schema enforces the exact protobuf integer bounds for every integer kind', () => {
  for (const [kinds, min, max, json] of [
    [['int32', 'sint32', 'sfixed32'], -(2n ** 31n), 2n ** 31n - 1n, Number],
    [['uint32', 'fixed32'], 0n, 2n ** 32n - 1n, Number],
    [['int64', 'sint64', 'sfixed64'], -(2n ** 63n), 2n ** 63n - 1n, String],
    [['uint64', 'fixed64'], 0n, 2n ** 64n - 1n, String],
  ]) {
    for (const kind of kinds) {
      const branches = definitions.value.oneOf.filter(({ properties }) => properties.kind.enum?.includes(kind));
      assert.equal(branches.length, 1, kind);
      const rule = branches[0].properties.data;
      const accepts = rule.type === 'string'
        ? (data) => typeof data === 'string' && new RegExp(rule.pattern).test(data)
        : (data) => rule.type === 'integer' && Number.isInteger(data) && data >= rule.minimum && data <= rule.maximum;
      for (const value of [min, min + 1n, 0n, max - 1n, max]) {
        assert.ok(accepts(json(value)), kind + ' accepts ' + value);
      }
      for (const value of [min - 1n, max + 1n]) {
        assert.ok(!accepts(json(value)), kind + ' rejects ' + value);
      }
      if (json === String) {
        for (const data of [0, '00', '-0', '+1', '1\n', '1e1', '1.0']) {
          assert.ok(!accepts(data), kind + ' rejects ' + JSON.stringify(data));
        }
      }
    }
  }
});

test('every stage event and outcome links back to exact capture ranges', () => {
  const capture = Buffer.from(request.capture, 'base64');
  shape(traceExample, 'trace');
  shape(replayExample, 'stageStream');
  assert.deepEqual(replayExample.routes, report.routes);
  const occurrences = new Map();
  for (const occurrence of traceExample.occurrences) {
    shape(occurrence, 'occurrence');
    assert.ok(!occurrences.has(occurrence.id));
    occurrences.set(occurrence.id, occurrence);
    const record = scanPath(capture, occurrence.path);
    assert.deepEqual(occurrence.recordSpan, record.recordSpan);
    assert.deepEqual(occurrence.valueSpan, record.valueSpan);
  }
  const events = new Map();
  for (const event of traceExample.events) {
    shape(event, 'event');
    assert.ok(!events.has(event.id));
    assert.ok(routeStages[event.route].includes(event.stage));
    assert.ok(event.occurrenceIds.length);
    assert.ok(event.occurrenceIds.every((id) => occurrences.has(id)));
    assert.equal(event.parentEventIds.length === 0, event.stage === 'capture');
    for (const id of event.parentEventIds) {
      const parent = events.get(id);
      assert.equal(parent.route, event.route);
      assert.ok(routeStages[event.route].indexOf(parent.stage) < routeStages[event.route].indexOf(event.stage));
      assert.ok(parent.occurrenceIds.every((occurrenceId) => event.occurrenceIds.includes(occurrenceId)));
    }
    if (event.rawHex !== undefined) {
      const span = occurrences.get(event.occurrenceIds[0]).recordSpan;
      assert.equal(capture.subarray(...span).toString('hex'), event.rawHex);
    }
    events.set(event.id, event);
  }
  for (const finding of report.findings) {
    shape(finding, 'finding');
    assert.ok(finding.occurrenceIds.length);
    assert.ok(finding.occurrenceIds.every((id) => occurrences.has(id)));
    for (const route of ['binary', 'gateway']) {
      const outcome = finding[route];
      shape(outcome, 'outcome');
      const stages = outcome.eventIds.map((id) => {
        const event = events.get(id);
        assert.equal(event.route, route);
        assert.deepEqual(event.path, finding.path);
        assert.deepEqual(event.occurrenceIds, finding.occurrenceIds);
        return event.stage;
      });
      assert.deepEqual(stages, routeStages[route]);
    }
  }
  assert.equal(report.findings[1].gateway.firstLoss, 'json-projection');
  assert.equal(report.findings[1].gateway.present, false);
  assert.equal(report.findings[1].binary.present, true);
});

test('the error response contains a schema-defined diagnostic and parser offset', () => {
  shape(diagnosticExample, 'diagnosticEnvelope');
  const [entry] = diagnosticExample.diagnostics;
  shape(entry, 'diagnostic');
  assert.ok(definitions.diagnostic.properties.code.enum.includes(entry.code));
  assert.ok(definitions.diagnostic.properties.stage.enum.includes(entry.stage));
  assert.throws(() => scanWire(Buffer.from('0a0261', 'hex')), { code: entry.code, offset: entry.offset });
});
