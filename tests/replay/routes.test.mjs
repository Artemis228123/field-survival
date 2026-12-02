import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request, routeStages } from '../../contracts/examples.mjs';
import { replay } from '../../src/replay.mjs';

function varint(value) {
  const bytes = [];
  let bits = BigInt.asUintN(64, BigInt(value));
  do {
    bytes.push(Number(bits & 127n) | (bits > 127n ? 128 : 0));
    bits >>= 7n;
  } while (bits);
  return Buffer.from(bytes);
}

const concat = (...parts) => Buffer.concat(parts);
const integer = (field, value) => concat(varint(field * 8), varint(value));
const delimited = (field, data) => {
  const bytes = Buffer.from(data);
  return concat(varint(field * 8 + 2), varint(bytes.length), bytes);
};
function fixed(field, method, value, width) {
  const bytes = Buffer.alloc(width);
  bytes[method](value);
  return concat(varint(field * 8 + (width === 4 ? 5 : 1)), bytes);
}

function field(number, kind, { repeated, packed, optional, json, type } = {}) {
  return delimited(2, concat(delimited(1, 'field_' + number), integer(3, number),
    integer(4, repeated ? 3 : 1), integer(5, kind),
    ...(json === undefined ? [] : [delimited(10, json)]),
    ...(type ? [delimited(6, type)] : []),
    ...(packed === undefined ? [] : [delimited(8, integer(2, Number(packed)))]),
    ...(optional ? [integer(9, 0), integer(17, 1)] : [])));
}
const msg = (name, ...parts) => concat(delimited(1, name), ...parts);
const descriptor = (...messages) => delimited(1,
  concat(delimited(1, 'example.proto'), ...messages.map((entry) => delimited(4, entry)), delimited(12, 'proto3')));
const input = (capture, writer, relay = writer, reader = writer) => ({
  root: '.Root', capture, descriptors: [writer, relay, reader],
});
const at = (stream, route, stage, path) => stream.events.filter((event) =>
  event.route === route && event.stage === stage && event.path.join('.') === path.join('.'));

function verifyEvidence(stream) {
  const occurrences = new Map(stream.occurrences.map((item) => [item.id, item]));
  const events = new Map();
  const lastStage = new Map();
  for (const event of stream.events) {
    const stage = routeStages[event.route].indexOf(event.stage);
    assert.ok(stage >= (lastStage.get(event.route) ?? 0));
    lastStage.set(event.route, stage);
    assert.ok(event.occurrenceIds.length);
    assert.equal(event.parentEventIds.length === 0, stage === 0);
    for (const id of event.occurrenceIds) assert.ok(occurrences.has(id));
    for (const id of event.parentEventIds) {
      const parent = events.get(id);
      assert.equal(parent.route, event.route);
      assert.ok(routeStages[event.route].indexOf(parent.stage) < stage);
      assert.ok(parent.occurrenceIds.every((id) => event.occurrenceIds.includes(id)));
    }
    events.set(event.id, event);
  }
}

test('real descriptor sets preserve nested unknown bytes and identify the first gateway loss', () => {
  const payload = {
    ...request, capture: Buffer.from(request.capture, 'base64'),
    descriptors: request.descriptors.map((value) => Buffer.from(value, 'base64')),
  };
  const stream = replay(payload);
  assert.deepEqual(replay(payload), stream);
  assert.deepEqual(stream.diagnostics, []);
  assert.equal(stream.routes.binary.captureHex, payload.capture.toString('hex'));
  assert.deepEqual(stream.routes.gateway.json, {
    shipmentId: '18446744073709551615', delivery: { details: {} },
  });
  const path = [2, 1, 7];
  const [source] = stream.occurrences.filter((item) => item.path.join() === path.join());
  const [retained] = at(stream, 'binary', 'relay-binary', path);
  assert.equal(retained.rawHex, payload.capture.subarray(...source.recordSpan).toString('hex'));
  assert.deepEqual(at(stream, 'binary', 'reader-decode', path)[0].value, { kind: 'string', data: 'ABC' });
  const [omitted] = at(stream, 'gateway', 'json-projection', path);
  assert.equal(omitted.state, 'absent');
  assert.deepEqual(omitted.occurrenceIds, [source.id]);
  assert.equal(at(stream, 'gateway', 'reader-decode', path)[0].present, false);
  verifyEvidence(stream);
});

test('packed and unpacked inputs, duplicate scalars, presence and singular message merging', () => {
  const schema = descriptor(msg('Root', field(1, 17, { repeated: true }),
    field(2, 7, { repeated: true, packed: false }), field(3, 5),
    field(4, 5, { optional: true }), field(5, 11, { type: '.Child' }),
    field(6, 11, { type: '.Child', repeated: true }),
    delimited(8, delimited(1, '_optional'))),
  msg('Child', field(1, 5), field(2, 5), field(3, 17, { repeated: true })));
  const capture = concat(integer(1, 1), delimited(1, [0, 2]), delimited(1, []),
    delimited(2, [255, 255, 255, 255]), fixed(2, 'writeUInt32LE', 8, 4),
    integer(3, 9), integer(3, 0), integer(4, 0),
    delimited(5, concat(integer(1, 1), integer(3, 3))),
    delimited(5, concat(integer(2, 2), integer(3, 4))),
    delimited(6, integer(1, 7)), delimited(6, integer(1, 8)));
  const stream = replay(input(capture, schema));
  assert.deepEqual(stream.diagnostics, []);
  assert.deepEqual(stream.routes.gateway.json, {
    field1: [-1, 0, 1], field2: [4294967295, 8], field4: 0,
    field5: { field1: 1, field2: 2, field3: [-2, 2] },
    field6: [{ field1: 7 }, { field1: 8 }],
  });
  assert.equal(stream.routes.binary.captureHex, stream.routes.gateway.captureHex);
  assert.equal(at(stream, 'binary', 'reader-decode', [4])[0].present, true);
  assert.ok(at(stream, 'gateway', 'reader-decode', [3]).every((event) => event.present === false));
  assert.equal(at(stream, 'binary', 'reader-decode', [5])[0].occurrenceIds.length, 2);
  assert.deepEqual(at(stream, 'gateway', 'reader-decode', [6, 1]).map((event) => event.indices), [[0, null], [1, null]]);
  const packed = stream.occurrences.filter((item) => item.path[0] === 1 && item.element !== undefined);
  assert.deepEqual(packed.map((item) => item.element), [0, 1, 2]);
  assert.deepEqual(packed[1].recordSpan, packed[2].recordSpan);
  assert.equal(packed[1].valueSpan[1], packed[2].valueSpan[0]);
  verifyEvidence(stream);
});

test('integer boundaries, finite floats, bytes, escaped strings and descriptor JSON names', () => {
  const escaped = 'quote" slash\\ tab\t newline\n snowman \u2603';
  const min64 = -(2n ** 63n);
  const max64 = 2n ** 63n - 1n;
  const maxUnsigned = 2n ** 64n - 1n;
  const schema = descriptor(msg('Root',
    field(1, 5), field(2, 13), field(3, 3), field(4, 4), field(5, 18, { repeated: true }),
    field(6, 16), field(7, 6), field(8, 2), field(9, 1), field(10, 12),
    field(11, 9, { json: 'custom/~name' }), field(12, 8, { json: '__proto__' }), field(13, 15)));
  const capture = concat(integer(1, -(2 ** 31)), integer(2, 2 ** 32 - 1),
    integer(3, max64), integer(4, maxUnsigned), integer(5, maxUnsigned), integer(5, maxUnsigned - 1n),
    fixed(6, 'writeBigInt64LE', min64, 8), fixed(7, 'writeBigUInt64LE', maxUnsigned, 8),
    fixed(8, 'writeFloatLE', -0, 4), fixed(9, 'writeDoubleLE', Number.MIN_VALUE, 8),
    delimited(10, [0, 255]), delimited(11, escaped), integer(12, 2), fixed(13, 'writeInt32LE', -2147483648, 4));
  const stream = replay(input(capture, schema));
  assert.deepEqual(stream.diagnostics, []);
  assert.deepEqual(stream.routes.gateway.json, {
    field1: -2147483648, field2: 4294967295, field3: String(max64), field4: String(maxUnsigned),
    field5: [String(min64), String(max64)], field6: String(min64), field7: String(maxUnsigned),
    field8: -0, field9: Number.MIN_VALUE, field10: 'AP8=', 'custom/~name': escaped,
    ['__proto__']: true, field13: -2147483648,
  });
  assert.equal(stream.routes.binary.captureHex, stream.routes.gateway.captureHex);
  assert.equal(at(stream, 'gateway', 'json-parse', [11])[0].locus.pointer, '/custom~1~0name');
  verifyEvidence(stream);
});

test('opaque messages and packed fields keep source evidence when the reader recognizes them', () => {
  const writer = descriptor(msg('Root', field(1, 11, { type: '.Child' }), field(2, 17, { repeated: true })),
    msg('Child', field(1, 5)));
  const relay = descriptor(msg('Root'));
  const capture = concat(delimited(1, integer(1, 10)), delimited(2, [1, 2, 3]));
  const stream = replay(input(capture, writer, relay));
  assert.deepEqual(stream.diagnostics, []);
  assert.equal(stream.routes.binary.captureHex, capture.toString('hex'));
  assert.equal(stream.routes.gateway.captureHex, '');
  assert.equal(at(stream, 'binary', 'reader-decode', [1, 1])[0].value.data, 10);
  const restored = at(stream, 'binary', 'reader-decode', [2]);
  assert.deepEqual(restored.map((item) => item.value.data), [-1, 1, -2]);
  assert.deepEqual(restored.map((item) => item.occurrenceIds), stream.occurrences
    .filter((item) => item.path[0] === 2).map((item) => [item.id]));
  verifyEvidence(stream);
});

test('fields opaque to the writer can become packed fields at the relay', () => {
  const writer = descriptor(msg('Root'));
  const relay = descriptor(msg('Root', field(1, 17, { repeated: true })));
  const stream = replay(input(delimited(1, [1, 2, 3]), writer, relay, relay));
  assert.deepEqual(stream.routes.gateway.json, { field1: [-1, 1, -2] });
  assert.deepEqual(stream.occurrences.map(({ id }) => id), ['o1']);
  verifyEvidence(stream);
});

test('schema conflicts, unsupported values and malformed input identify the failing stage', () => {
  const ints = descriptor(msg('Root', field(1, 5)));
  const zigzag = descriptor(msg('Root', field(1, 17)));
  const text = descriptor(msg('Root', field(1, 9)));
  const floats = descriptor(msg('Root', field(1, 2)));
  const conflict = replay(input(integer(1, 3), ints, zigzag));
  assert.deepEqual(conflict.diagnostics.map(({ code, stage, schemaRole }) => [code, stage, schemaRole]),
    [['INCOMPATIBLE_TYPE', 'relay-decode', 'relay']]);
  assert.equal(conflict.routes.gateway.status, 'indeterminate');
  assert.equal(replay(input(integer(1, 3), ints, ints, text)).diagnostics[0].stage, 'reader-decode');
  assert.equal(replay(input(fixed(1, 'writeFloatLE', Infinity, 4), floats)).diagnostics[0].code, 'UNSUPPORTED_VALUE');
  assert.throws(() => replay(input(Buffer.of(8, 128), ints)), { code: 'TRUNCATED_VARINT', stage: 'capture' });
  assert.deepEqual(replay(input(Buffer.alloc(0), ints)).occurrences, []);
});

test('rejects known incompatible packed interpretations before decoding their payloads', () => {
  const writer = descriptor(msg('Root', field(1, 12)));
  const relay = descriptor(msg('Root', field(1, 5, { repeated: true })));
  for (const captureHex of ['0a00', '0a0180']) {
    const stream = replay(input(Buffer.from(captureHex, 'hex'), writer, relay));
    assert.deepEqual(stream.diagnostics.map(({ code, stage, schemaRole, offset }) =>
      [code, stage, schemaRole, offset]), [['INCOMPATIBLE_TYPE', 'relay-decode', 'relay', 0]], captureHex);
    assert.equal(stream.routes.binary.status, 'indeterminate');
    assert.equal(stream.routes.gateway.status, 'indeterminate');
    assert.ok(stream.events.every(({ stage }) => stage === 'capture'));
  }
});

test('the reader merges restored singular values and reports the final default with both sources', () => {
  const writer = descriptor(msg('Root', field(1, 5), field(2, 5)));
  const relay = descriptor(msg('Root', field(2, 5)));
  const capture = concat(integer(1, 9), integer(2, 3), Buffer.of(8, 128, 0));
  const stream = replay(input(capture, writer, relay));
  assert.deepEqual(stream.diagnostics, []);
  assert.equal(stream.routes.binary.captureHex, '10030809088000');
  const [final] = at(stream, 'binary', 'reader-decode', [1]);
  assert.equal(at(stream, 'binary', 'reader-decode', [1]).length, 1);
  assert.deepEqual(final.value, { kind: 'int32', data: 0 });
  assert.deepEqual(final.locus.span, [5, 7]);
  assert.equal(final.present, false);
  assert.deepEqual(final.occurrenceIds, ['o1', 'o3']);
  verifyEvidence(stream);
});

test('a reachable unsupported descriptor yields an indeterminate result with its role', () => {
  const writer = descriptor(msg('Root', field(1, 5)));
  const recursive = descriptor(msg('Root', field(2, 11, { type: '.Root' })));
  const stream = replay(input(integer(1, 1), writer, writer, recursive));
  assert.deepEqual(stream.diagnostics.map(({ code, schemaRole }) => [code, schemaRole]),
    [['UNSUPPORTED_DESCRIPTOR', 'reader']]);
  assert.deepEqual(Object.values(stream.routes).map(({ status }) => status), ['indeterminate', 'indeterminate']);
});

test('an empty packed record still supplies evidence when it is forwarded as opaque bytes', () => {
  const writer = descriptor(msg('Root', field(1, 17, { repeated: true })));
  const relay = descriptor(msg('Root'));
  const stream = replay(input(delimited(1, []), writer, relay));
  assert.equal(stream.routes.binary.captureHex, '0a00');
  assert.equal(stream.routes.gateway.captureHex, '');
  assert.deepEqual(at(stream, 'gateway', 'json-projection', [1])[0].occurrenceIds, ['o1']);
  verifyEvidence(stream);
});
