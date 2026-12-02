import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadSchema } from '../../src/descriptors.mjs';
import { decodePacked, decodeScalar, diagnostic, scanWire } from '../../src/wire.mjs';

const fixture = (name) => readFileSync(new URL('./fixtures/' + name, import.meta.url));
const bytes = (hex) => Buffer.from(hex, 'hex');

test('protoc descriptor sets link imports and nested types with version-local optional presence', () => {
  const writer = loadSchema(fixture('writer.pb'), 'foundation.Shipment');
  const relay = loadSchema(fixture('relay.pb'), '.foundation.Shipment');
  assert.deepEqual(writer.diagnostics, []);
  assert.deepEqual(relay.diagnostics, []);
  assert.deepEqual(writer.files.get('shipment.proto').dependencies, ['delivery.proto']);
  const delivery = writer.types.get(writer.root.byNumber.get(2).typeName);
  const details = writer.types.get(delivery.byNumber.get(1).typeName);
  assert.equal(details.fullName, '.foundation.Delivery.Details');
  assert.equal(delivery.byNumber.get(1).presence, 'explicit');
  const field = details.byNumber.get(7);
  assert.equal(field.jsonName, 'handoffCodeOverride');
  assert.equal(details.byJsonName.get('handoffCodeOverride'), field);
  assert.equal(details.byJsonName.get('handoff_code'), field);
  assert.equal(field.proto3Optional, true);
  assert.equal(field.presence, 'explicit');
  assert.equal(details.oneofs[field.oneofIndex].synthetic, true);
  assert.equal(relay.types.get(details.fullName).byNumber.has(7), false);
  assert.equal(writer.root.byNumber.get(1).presence, 'implicit');
  assert.equal(writer.root.byNumber.get(3).packed, true);
  assert.equal(writer.root.byNumber.get(4).packed, false);
  assert.equal(writer.types.has('.foundation.Unreachable'), false);
  assert.deepEqual(loadSchema(fixture('transit.pb'), '.foundation.Transit').diagnostics, []);
});

test('missing reachable types fail and unsupported reachable constructs carry descriptor paths', () => {
  assert.throws(() => loadSchema(fixture('missing-import.pb'), '.foundation.Shipment'), {
    code: 'UNRESOLVED_SYMBOL', descriptorPath: '.foundation.Shipment.delivery',
  });
  assert.throws(() => loadSchema(fixture('writer.pb'), '.foundation.Absent'), { code: 'UNRESOLVED_SYMBOL' });
  const map = loadSchema(fixture('writer.pb'), '.foundation.Unreachable');
  assert.match(map.diagnostics[0].descriptorPath, /^\.foundation\.Unreachable\./);
  assert.match(map.diagnostics[0].message, /Map/);
  for (const [root, paths] of [
    ['Recursive', ['.foundation.Recursive.next']],
    ['Alternatives', ['.foundation.Alternatives.state', '.foundation.Alternatives.choice']],
  ]) {
    const schema = loadSchema(fixture('transit.pb'), '.foundation.' + root);
    assert.deepEqual(schema.diagnostics.map((entry) => entry.descriptorPath), paths);
    assert.ok(schema.diagnostics.every((entry) => entry.code === 'UNSUPPORTED_DESCRIPTOR'));
  }
});

// Encode descriptor messages directly because protoc emits absolute type_name values.
function descriptorEntry(tag, ...parts) {
  const payload = Buffer.concat(parts.map((part) => Buffer.from(part)));
  assert.ok(payload.length < 128);
  return Buffer.concat([Buffer.of(tag, payload.length), payload]);
}

const message = (tag, name, ...members) => descriptorEntry(tag, descriptorEntry(10, name), ...members);
const typeField = (number, name) => message(18, 'field_' + number,
  [24, number, 32, 1, 40, 11], descriptorEntry(50, name));
const descriptorFile = (name, ...members) => descriptorEntry(10, descriptorEntry(10, name),
  descriptorEntry(98, 'proto3'), ...members);

test('relative type names bind in the containing scope before the global scope', () => {
  const local = descriptorFile('p.proto', descriptorEntry(18, 'p'),
    message(34, 'Outer', typeField(1, 'Item'), message(26, 'Item')));
  const global = descriptorFile('global.proto', message(34, 'Item'));
  const withGlobal = Buffer.concat([global, descriptorFile('p.proto',
    descriptorEntry(18, 'p'), descriptorEntry(26, 'global.proto'),
    message(34, 'Outer', typeField(1, 'Item'), typeField(2, '.Item'), message(26, 'Item')))]);
  assert.equal(loadSchema(local, '.p.Outer').root.byNumber.get(1).typeName, '.p.Outer.Item');
  const { root } = loadSchema(withGlobal, '.p.Outer');
  assert.equal(root.byNumber.get(1).typeName, '.p.Outer.Item');
  assert.equal(root.byNumber.get(2).typeName, '.Item');
});

test('relative compound names bind to the nearest visible prefix', () => {
  const item = message(34, 'Item', message(26, 'Detail'));
  for (const [nested, expected] of [
    [[], '.p.Item.Detail'],
    [[message(26, 'Item', message(26, 'Detail'))], '.p.Outer.Item.Detail'],
    [[message(26, 'Item')], undefined],
  ]) {
    const input = descriptorFile('p.proto', descriptorEntry(18, 'p'), item,
      message(34, 'Outer', typeField(1, 'Item.Detail'), ...nested));
    if (expected) {
      assert.equal(loadSchema(input, '.p.Outer').root.byNumber.get(1).typeName, expected);
    } else {
      assert.throws(() => loadSchema(input, '.p.Outer'), {
        code: 'UNRESOLVED_SYMBOL', descriptorPath: '.p.Outer.field_1',
      });
    }
  }
});

test('a package prefix participates in relative lookup only when visible', () => {
  const outer = message(34, 'Outer', typeField(1, 'other.Item'));
  const global = descriptorFile('global.proto', descriptorEntry(18, 'other'), message(34, 'Item'));
  const hidden = descriptorFile('hidden.proto', descriptorEntry(18, 'p.other'));
  const input = (imports) => Buffer.concat([global, hidden, descriptorFile('p.proto',
    descriptorEntry(18, 'p'), ...imports.map((name) => descriptorEntry(26, name)), outer)]);
  assert.equal(loadSchema(input(['global.proto']), '.p.Outer').root.fields[0].typeName, '.other.Item');
  assert.throws(() => loadSchema(input(['global.proto', 'hidden.proto']), '.p.Outer'), {
    code: 'UNRESOLVED_SYMBOL', descriptorPath: '.p.Outer.field_1',
  });
});

test('structural descriptor errors and shared budgets carry descriptor stage and location', () => {
  assert.throws(() => loadSchema(bytes('0a030a01ff'), '.Shipment'), {
    code: 'INVALID_UTF8', stage: 'descriptors', offset: 4, descriptorPath: 'FileDescriptorSet.file',
  });
  assert.throws(() => loadSchema(fixture('writer.pb'), '.foundation.Shipment', { maxRecords: 2 }), {
    code: 'LIMIT_EXCEEDED', stage: 'descriptors',
  });
  assert.throws(() => loadSchema(fixture('writer.pb'), '.foundation.Shipment', { maxDepth: 2 }), {
    code: 'LIMIT_EXCEEDED', stage: 'descriptors',
  });
});

test('wire records preserve exact values, raw views and nested absolute spans', () => {
  const input = bytes('08ffffffffffffffffff0111ffffffffffffffff1a0220012d01000080');
  const [varint, fixed64, nested, fixed32] = scanWire(input);
  assert.deepEqual([varint, fixed64, nested, fixed32].map((record) => record.wireType), [0, 1, 2, 5]);
  assert.equal(decodeScalar(varint, 'uint64'), 18446744073709551615n);
  assert.equal(decodeScalar(varint, 'int64'), -1n);
  assert.equal(decodeScalar(fixed64, 'fixed64'), 18446744073709551615n);
  assert.equal(decodeScalar(fixed64, 'sfixed64'), -1n);
  assert.equal(decodeScalar(fixed32, 'sfixed32'), -2147483647);
  assert.deepEqual(nested.tagSpan, [20, 21]);
  assert.deepEqual(nested.lengthSpan, [21, 22]);
  assert.deepEqual(nested.valueSpan, [22, 24]);
  const [child] = scanWire(nested.value, { baseOffset: nested.valueSpan[0], depth: 1 });
  assert.deepEqual(child.tagSpan, [22, 23]);
  assert.deepEqual(child.valueSpan, [23, 24]);
  assert.equal(child.raw.buffer, input.buffer);
  assert.equal(decodeScalar(child, 'sint32'), -1);
  assert.equal(decodeScalar(child, 'sint64'), -1n);
});

test('packed elements have distinct spans and bounded decoding', () => {
  const [record] = scanWire(bytes('1a0401008001'), { baseOffset: 10 });
  assert.deepEqual(decodePacked(record, 'sint32'), [
    { value: -1, valueSpan: [12, 13] },
    { value: 0, valueSpan: [13, 14] },
    { value: 64, valueSpan: [14, 16] },
  ]);
  assert.throws(() => decodePacked(record, 'sint32', { maxElements: 2 }), { code: 'LIMIT_EXCEEDED', offset: 14 });
  assert.throws(() => decodePacked(record, 'fixed64'), { code: 'TRUNCATED_FIXED', offset: 12 });
  assert.deepEqual(decodePacked(scanWire(bytes('1a00'))[0], 'uint64'), []);
});

test('malformed wire records are rejected at absolute offsets', () => {
  for (const [hex, code, offset] of [
    ['00', 'INVALID_TAG', 0],
    ['0e', 'INVALID_TAG', 0],
    ['0f', 'INVALID_TAG', 0],
    ['8080808010', 'INVALID_TAG', 0],
    ['0b', 'UNSUPPORTED_WIRE_TYPE', 0],
    ['0c', 'UNSUPPORTED_WIRE_TYPE', 0],
    ['0880', 'TRUNCATED_VARINT', 2],
    ['08ffffffffffffffffff02', 'VARINT_OVERFLOW', 10],
    ['08ffffffffffffffffffff00', 'VARINT_OVERFLOW', 10],
    ['0a0261', 'TRUNCATED_LENGTH', 1],
    ['0affffffffffffffffff01', 'TRUNCATED_LENGTH', 1],
    ['0a80', 'TRUNCATED_VARINT', 2],
    ['0900', 'TRUNCATED_FIXED', 1],
    ['0d00', 'TRUNCATED_FIXED', 1],
  ]) {
    assert.throws(() => scanWire(bytes(hex), { baseOffset: 20 }), { code, offset: offset + 20 });
  }
  assert.deepEqual(scanWire(bytes('')), []);
  assert.throws(() => scanWire(bytes('0801'), { maxBytes: 1 }), { code: 'LIMIT_EXCEEDED' });
  assert.throws(() => scanWire(bytes('08010802'), { maxRecords: 1 }), { code: 'LIMIT_EXCEEDED', offset: 2 });
  assert.throws(() => scanWire(bytes(''), { depth: 2, maxDepth: 1 }), { code: 'LIMIT_EXCEEDED' });
});

test('scalar decoding rejects invalid UTF-8 only on string fields and flags non-finite numbers', () => {
  const [record] = scanWire(bytes('0a02c0af'));
  assert.throws(() => decodeScalar(record, 'string'), { code: 'INVALID_UTF8', offset: 2 });
  assert.equal(decodeScalar(record, 'bytes').toString('hex'), 'c0af');
  assert.throws(() => decodeScalar(record, 'int32'), { code: 'WIRE_TYPE_MISMATCH', offset: 2 });
  assert.equal(decodeScalar(scanWire(bytes('0a03efbbbf'))[0], 'string'), '\ufeff');
  assert.equal(decodeScalar(scanWire(bytes('0d0000c03f'))[0], 'float'), 1.5);
  assert.throws(() => decodeScalar(scanWire(bytes('0d0000807f'))[0], 'float'), { code: 'UNSUPPORTED_VALUE' });
});

test('diagnostics escape terminal control characters and Unicode format controls', () => {
  const error = diagnostic('INVALID_DESCRIPTOR', 'descriptors', 'Bad\u001b\r\n', { descriptorPath: 'bad\u202e' });
  assert.equal(error.message, 'Bad\\u{1b}\\u{d}\\u{a}');
  assert.equal(error.diagnostic.descriptorPath, 'bad\\u{202e}');
});
