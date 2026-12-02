export const wireLimits = Object.freeze({
  maxBytes: 8 * 1024 * 1024,
  maxRecords: 100_000,
  maxDepth: 64,
});

export function diagnostic(code, stage, message, location = {}) {
  const safe = (value) => value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, (char) =>
    '\\u{' + char.codePointAt(0).toString(16) + '}');
  const detail = Object.freeze({
    code, stage, message: safe(message),
    ...(location.offset === undefined ? {} : { offset: location.offset }),
    ...(location.descriptorPath === undefined ? {} : { descriptorPath: safe(location.descriptorPath) }),
  });
  return Object.assign(new Error(detail.message), detail, { diagnostic: detail });
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function decodeUtf8(bytes, offset = 0) {
  try {
    return utf8.decode(bytes);
  } catch {
    throw diagnostic('INVALID_UTF8', 'wire', 'Invalid UTF-8 string', { offset });
  }
}

function readVarint(bytes, start, fail) {
  let value = 0n;
  for (let index = 0; index < 10; index++) {
    const position = start + index;
    if (position >= bytes.length) fail('TRUNCATED_VARINT', 'Truncated varint', position);
    const byte = bytes[position];
    if (index === 9 && byte > 1) fail('VARINT_OVERFLOW', 'Varint exceeds 64 bits', position);
    value |= BigInt(byte & 127) << BigInt(7 * index);
    if (byte < 128) return [value, position + 1];
  }
}

export function scanWire(bytes, limits = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
  const { maxBytes, maxRecords, maxDepth, baseOffset = 0, depth = 0 } = { ...wireLimits, ...limits };
  for (const value of [maxBytes, maxRecords, maxDepth, baseOffset, depth, baseOffset + bytes.length]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Invalid wire limit or offset');
  }
  const fail = (code, message, offset) => {
    throw diagnostic(code, 'wire', message, { offset: baseOffset + offset });
  };
  if (bytes.length > maxBytes || depth > maxDepth) fail('LIMIT_EXCEEDED', 'Wire byte or depth limit exceeded', 0);
  const span = (start, end) => [baseOffset + start, baseOffset + end];
  const records = [];
  let cursor = 0;
  while (cursor < bytes.length) {
    const start = cursor;
    if (records.length >= maxRecords) fail('LIMIT_EXCEEDED', 'Wire record limit exceeded', start);
    const [tag, tagEnd] = readVarint(bytes, start, fail);
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (fieldNumber === 0 || fieldNumber > 0x1fffffff || wireType > 5) {
      fail('INVALID_TAG', 'Invalid protobuf field tag', start);
    }
    if (wireType === 3 || wireType === 4) fail('UNSUPPORTED_WIRE_TYPE', 'Groups are unsupported', start);

    cursor = tagEnd;
    let lengthSpan;
    let value;
    let valueStart = cursor;
    if (wireType === 0) {
      [value, cursor] = readVarint(bytes, cursor, fail);
    } else if (wireType === 2) {
      const [length, lengthEnd] = readVarint(bytes, cursor, fail);
      lengthSpan = span(cursor, lengthEnd);
      valueStart = lengthEnd;
      if (length > BigInt(bytes.length - lengthEnd)) fail('TRUNCATED_LENGTH', 'Length exceeds remaining bytes', cursor);
      cursor = lengthEnd + Number(length);
      value = bytes.subarray(valueStart, cursor);
    } else {
      const width = wireType === 1 ? 8 : 4;
      cursor += width;
      if (cursor > bytes.length) fail('TRUNCATED_FIXED', 'Truncated fixed-width field', valueStart);
      const view = new DataView(bytes.buffer, bytes.byteOffset + valueStart, width);
      value = width === 8 ? view.getBigUint64(0, true) : view.getUint32(0, true);
    }
    records.push({
      fieldNumber, wireType, tagSpan: span(start, tagEnd),
      ...(lengthSpan ? { lengthSpan } : {}),
      valueSpan: span(valueStart, cursor), recordSpan: span(start, cursor),
      value, raw: bytes.subarray(start, cursor),
    });
  }
  return records;
}

export const scalarWireTypes = Object.freeze({
  double: 1, float: 5, int64: 0, uint64: 0, int32: 0,
  fixed64: 1, fixed32: 5, bool: 0, string: 2, bytes: 2,
  uint32: 0, sfixed32: 5, sfixed64: 1, sint32: 0, sint64: 0,
});

export function decodePacked(record, kind, { maxElements = wireLimits.maxRecords } = {}) {
  if (!Number.isSafeInteger(maxElements) || maxElements < 0) throw new RangeError('Invalid packed element limit');
  const wireType = scalarWireTypes[kind];
  if (!Object.hasOwn(scalarWireTypes, kind) || wireType === 2) throw new TypeError('Expected a packable scalar kind');
  const base = record.valueSpan[0];
  if (record.wireType !== 2) {
    throw diagnostic('WIRE_TYPE_MISMATCH', 'wire', 'Packed fields require length-delimited records', { offset: base });
  }
  const bytes = record.value;
  const fail = (code, message, offset) => {
    throw diagnostic(code, 'wire', message, { offset: base + offset });
  };
  const elements = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cursor = 0;
  while (cursor < bytes.length) {
    const start = cursor;
    if (elements.length >= maxElements) fail('LIMIT_EXCEEDED', 'Packed element limit exceeded', start);
    let value;
    if (wireType === 0) {
      [value, cursor] = readVarint(bytes, start, fail);
    } else {
      cursor += wireType === 1 ? 8 : 4;
      if (cursor > bytes.length) fail('TRUNCATED_FIXED', 'Truncated packed element', start);
      value = wireType === 1 ? view.getBigUint64(start, true) : view.getUint32(start, true);
    }
    const valueSpan = [base + start, base + cursor];
    elements.push({ value: decodeScalar({ wireType, value, valueSpan }, kind), valueSpan });
  }
  return elements;
}

export function decodeScalar(record, kind) {
  const offset = record.valueSpan[0];
  if (!Object.hasOwn(scalarWireTypes, kind)) throw new TypeError('Unknown scalar kind');
  if (record.wireType !== scalarWireTypes[kind]) {
    throw diagnostic('WIRE_TYPE_MISMATCH', 'wire', 'Wire type does not match scalar', { offset });
  }
  const { value } = record;
  switch (kind) {
    case 'string': return decodeUtf8(value, offset);
    case 'bool': return value !== 0n;
    case 'int32': return Number(BigInt.asIntN(32, value));
    case 'uint32': return Number(BigInt.asUintN(32, value));
    case 'int64':
    case 'sfixed64': return BigInt.asIntN(64, value);
    case 'sfixed32': return value | 0;
    case 'sint32': {
      const bits = BigInt.asUintN(32, value);
      return Number((bits >> 1n) ^ -(bits & 1n));
    }
    case 'sint64': return (value >> 1n) ^ -(value & 1n);
    case 'float':
    case 'double': {
      const width = kind === 'float' ? 4 : 8;
      const view = new DataView(new ArrayBuffer(width));
      let number;
      if (width === 4) {
        view.setUint32(0, value, true);
        number = view.getFloat32(0, true);
      } else {
        view.setBigUint64(0, value, true);
        number = view.getFloat64(0, true);
      }
      if (!Number.isFinite(number)) {
        throw diagnostic('UNSUPPORTED_VALUE', 'wire', 'Non-finite floating-point value', { offset });
      }
      return number;
    }
    default: return value;
  }
}
