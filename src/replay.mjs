import { loadSchema } from './descriptors.mjs';
import { decodePacked, decodeScalar, diagnostic, scanWire, wireLimits } from './wire.mjs';

const maxEvents = 1_000_000;
const hex = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
const pointerPart = (name) => name.replaceAll('~', '~0').replaceAll('/', '~1');
const jsonScalar = (value) => typeof value === 'bigint' ? String(value)
  : value instanceof Uint8Array ? Buffer.from(value).toString('base64') : value;

function coordinates(path, indices) {
  const element = indices.at(-1);
  return {
    path,
    ...(element === null ? {} : { element }),
    ...(indices.slice(0, -1).some((index) => index !== null) ? { indices } : {}),
  };
}

function isDefault(value) {
  return Object.is(value, 0) || value === 0n || value === false || value === ''
    || (value instanceof Uint8Array && value.length === 0);
}

function varint(value) {
  let bits = BigInt.asUintN(64, BigInt(value));
  const bytes = [];
  while (bits > 127n) {
    bytes.push(Number(bits & 127n) | 128);
    bits >>= 7n;
  }
  bytes.push(Number(bits));
  return Buffer.from(bytes);
}

function scalarBytes(field, value) {
  const { kind, wireType } = field;
  if (wireType === 2) return Buffer.from(value);
  if (wireType === 0) {
    if (kind === 'sint32' || kind === 'sint64') {
      const signed = BigInt(value);
      return varint((signed << 1n) ^ (signed >> 63n));
    }
    return varint(value);
  }
  const bytes = Buffer.allocUnsafe(wireType === 1 ? 8 : 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (kind === 'float') view.setFloat32(0, value, true);
  else if (kind === 'double') view.setFloat64(0, value, true);
  else if (wireType === 1) view.setBigUint64(0, value, true);
  else view.setUint32(0, value, true);
  return bytes;
}

function parseScalar(field, value, fail) {
  const { kind } = field;
  if (kind === 'bytes') {
    if (typeof value !== 'string') fail();
    const bytes = Buffer.from(value, 'base64');
    if (jsonScalar(bytes) !== value) fail();
    return bytes;
  }
  if (kind === 'bool' || kind === 'string') {
    if (typeof value !== (kind === 'bool' ? 'boolean' : 'string')) fail();
    return value;
  }
  if (kind === 'float' || kind === 'double') {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail();
    const number = kind === 'float' ? Math.fround(value) : value;
    if (!Number.isFinite(number)) fail();
    return number;
  }
  const width = kind.endsWith('64') ? 64 : 32;
  if (width === 64) {
    if (typeof value !== 'string' || !/^(?:0|-?[1-9][0-9]{0,19})(?![\s\S])/.test(value)) fail();
  } else if (!Number.isInteger(value)) fail();
  const bits = BigInt(value);
  const unsigned = kind.startsWith('u') || kind.startsWith('fixed');
  if ((unsigned ? BigInt.asUintN(width, bits) : BigInt.asIntN(width, bits)) !== bits) fail();
  return width === 64 ? bits : Number(bits);
}

const message = (type) => ({ type, fields: new Map(), unknown: [] });
const wireKey = (record, valueSpan) => record.recordSpan[0] + ':' + valueSpan[0];

// A singular slot accumulates every contributor. Its scalar value and locus come
// from the last record, while its message tree is shared by all incoming fragments.
function store(tree, entry) {
  const { field } = entry;
  if (!field) {
    tree.unknown.push(entry);
    return;
  }
  const entries = tree.fields.get(field.number);
  if (!entries) tree.fields.set(field.number, [entry]);
  else if (field.repeated) entries.push(entry);
  else {
    const slot = entries[0];
    slot.parents.push(...entry.parents);
    slot.value = entry.value;
    slot.record = entry.record;
    slot.valueSpan = entry.valueSpan;
  }
}

function decode(bytes, schema, anchors, visit, stage) {
  let recordsLeft = wireLimits.maxRecords;
  let occurrencesLeft = wireLimits.maxRecords;
  const root = message(schema.root);

  function read(data, tree, path, indices, baseOffset, inherited, captureOffset) {
    const records = scanWire(data, { baseOffset, depth: path.length, maxRecords: recordsLeft });
    recordsLeft -= records.length;
    for (const record of records) {
      const field = tree.type.byNumber.get(record.fieldNumber);
      const nextPath = [...path, record.fieldNumber];
      const packed = field?.repeated && field.packable && record.wireType === 2;
      if (field && !packed && field.wireType !== record.wireType) {
        throw diagnostic('INCOMPATIBLE_TYPE', stage, 'Wire type conflicts with the field declaration', {
          offset: record.tagSpan[0], descriptorPath: tree.type.fullName + '.' + field.name,
        });
      }
      // The record payload starts at the first element's anchor, even for packed fields.
      const recordSource = anchors?.find(record, record.valueSpan, captureOffset, field);
      const upstream = recordSource?.field;
      if (field && upstream && (field.kind !== upstream.kind || field.repeated !== upstream.repeated)) {
        throw diagnostic('INCOMPATIBLE_TYPE', stage, 'Field kind or cardinality changed between interpretations', {
          offset: record.tagSpan[0], descriptorPath: tree.type.fullName + '.' + field.name,
        });
      }
      const elements = packed ? decodePacked(record, field.kind, { maxElements: occurrencesLeft })
        : [{ valueSpan: record.valueSpan }];
      if (packed && elements.length === 0) {
        if (occurrencesLeft-- <= 0) {
          throw diagnostic('LIMIT_EXCEEDED', stage, 'Logical occurrence limit exceeded', { offset: record.valueSpan[0] });
        }
        visit({
          field, record, valueSpan: record.valueSpan, emptyPacked: true,
          position: coordinates(nextPath, [...indices, null]), parents: recordSource?.parents ?? inherited,
        });
        continue;
      }
      for (const element of elements) {
        if (occurrencesLeft-- <= 0) {
          throw diagnostic('LIMIT_EXCEEDED', stage, 'Logical occurrence limit exceeded', { offset: element.valueSpan[0] });
        }
        const index = field?.repeated ? (tree.fields.get(field.number)?.length ?? 0) : null;
        const nextIndices = [...indices, index];
        const source = element.valueSpan[0] === record.valueSpan[0] ? recordSource
          : anchors?.find(record, element.valueSpan, captureOffset, field);
        const parents = source?.parents ?? inherited;
        const child = field?.kind === 'message'
          ? (!field.repeated && tree.fields.get(field.number)?.[0].value)
            || message(schema.types.get(field.typeName))
          : undefined;
        const value = field && (child ?? (packed ? element.value : decodeScalar(record, field.kind)));
        const entry = {
          field, upstream: field ?? source?.field, value, record, valueSpan: element.valueSpan,
          position: coordinates(nextPath, nextIndices), parents,
          captureOffset: source?.captureOffset ?? captureOffset,
        };
        const contributors = visit(entry);
        store(tree, { ...entry, parents: [...contributors] });
        if (child) read(record.value, child, nextPath, nextIndices, record.valueSpan[0], contributors, entry.captureOffset);
      }
    }
  }

  read(bytes, root, [], [], 0, [], anchors ? undefined : 0);
  return root;
}

function project(tree, pointer, visit) {
  const json = {};
  for (const entries of tree.fields.values()) {
    const { field } = entries[0];
    const base = pointer + '/' + pointerPart(field.jsonName);
    const values = [];
    for (const [index, entry] of entries.entries()) {
      if (field.presence === 'implicit' && isDefault(entry.value)) continue;
      const location = field.repeated ? base + '/' + index : base;
      entry.parents = [visit(entry, location)];
      values.push(field.kind === 'message'
        ? project(entry.value, location, visit) : jsonScalar(entry.value));
    }
    if (values.length) Object.defineProperty(json, field.jsonName, {
      value: field.repeated ? values : values[0], enumerable: true,
    });
  }
  return json;
}

// The template carries only provenance and the descriptor context for each
// projected value. The new message's values come from the parsed JSON.
function parseJson(json, template, pointer, visit) {
  const fail = () => { throw diagnostic('UNSUPPORTED_JSON', 'json-parse', 'Value is outside the supported ProtoJSON subset'); };
  if (!json || typeof json !== 'object' || Array.isArray(json)) fail();
  const tree = message(template.type);
  for (const [name, value] of Object.entries(json)) {
    const field = tree.type.byJsonName.get(name);
    if (!field || tree.fields.has(field.number)) fail();
    const entries = template.fields.get(field.number);
    const values = field.repeated ? value : [value];
    if (!Array.isArray(values) || !entries || values.length !== entries.length) fail();
    const base = pointer + '/' + pointerPart(name);
    for (const [index, item] of values.entries()) {
      const entry = { ...entries[index] };
      const location = field.repeated ? base + '/' + index : base;
      entry.value = field.kind === 'message'
        ? parseJson(item, entry.value, location, visit) : parseScalar(field, item, fail);
      entry.parents = [visit(entry, location)];
      store(tree, entry);
    }
  }
  return tree;
}

function encode(tree, visit, stage) {
  const anchors = new Map();
  const opaqueOffsets = new Map();

  // Each piece knows its size before its absolute output location is assigned.
  function fieldPiece(number, wireType, children, entries = []) {
    const length = children.reduce((sum, child) => sum + child.length, 0);
    const tag = varint(number * 8 + wireType);
    const prefix = wireType === 2 ? Buffer.concat([tag, varint(length)]) : tag;
    return {
      length: prefix.length + length,
      write(output, start) {
        prefix.copy(output, start);
        let cursor = start + prefix.length;
        for (const [index, child] of children.entries()) {
          const entry = entries[index];
          if (entry) remember(entry, start, [cursor, cursor + child.length]);
          child.write(output, cursor);
          cursor += child.length;
        }
      },
    };
  }

  const leaf = (bytes) => ({ length: bytes.length, write: (output, start) => output.set(bytes, start) });
  function remember(entry, start, span, captureOffset) {
    const event = visit(entry, span);
    anchors.set(start + ':' + span[0], { field: entry.upstream, parents: [event], captureOffset });
  }

  function pieces(current) {
    const result = [];
    for (const entries of current.fields.values()) {
      const { field } = entries[0];
      if (field.presence === 'implicit' && isDefault(entries[0].value)) continue;
      if (field.packed) {
        result.push(fieldPiece(field.number, 2, entries.map((entry) => leaf(scalarBytes(field, entry.value))), entries));
        continue;
      }
      for (const entry of entries) {
        const child = field.kind === 'message'
          ? sequence(pieces(entry.value)) : leaf(scalarBytes(field, entry.value));
        result.push(fieldPiece(field.number, field.wireType, [child], [entry]));
      }
    }
    for (const entry of current.unknown) {
      const { record } = entry;
      result.push({
        length: record.raw.length,
        write(output, start) {
          const span = [start + record.valueSpan[0] - record.recordSpan[0], start + record.raw.length];
          const shift = record.recordSpan[0] - start;
          opaqueOffsets.set(start, shift);
          remember(entry, start, span, shift);
          output.set(record.raw, start);
        },
      });
    }
    return result;
  }

  function sequence(children) {
    return {
      length: children.reduce((sum, child) => sum + child.length, 0),
      write(output, start) {
        for (const child of children) {
          child.write(output, start);
          start += child.length;
        }
      },
    };
  }

  const output = sequence(pieces(tree));
  if (output.length > wireLimits.maxBytes) {
    throw diagnostic('LIMIT_EXCEEDED', stage, 'Forwarded message exceeds the wire byte limit');
  }
  const bytes = Buffer.allocUnsafe(output.length);
  output.write(bytes, 0);
  return { bytes, anchors, opaqueOffsets };
}

export function replay(input) {
  const result = {
    occurrences: [], events: [], diagnostics: [],
    routes: { binary: { status: 'indeterminate' }, gateway: { status: 'indeterminate' } },
  };
  const roles = ['writer', 'relay', 'reader'];
  const captureAnchors = new Map();
  const captureRecords = new Map();
  const diagnosticAt = (detail, stage, schemaRole) => ({ ...detail, stage, schemaRole });
  let stage;
  let schemaRole;

  function execute(operation) {
    try {
      return operation();
    } catch (error) {
      if (!error.diagnostic) throw error;
      const detail = diagnosticAt(error.diagnostic, stage, schemaRole);
      if (!['LIMIT_EXCEEDED', 'UNSUPPORTED_VALUE', 'UNSUPPORTED_WIRE_TYPE',
        'INCOMPATIBLE_TYPE', 'UNSUPPORTED_JSON'].includes(error.code)) {
        throw Object.assign(error, detail, { diagnostic: detail });
      }
      if (!result.diagnostics.some((entry) => JSON.stringify(entry) === JSON.stringify(detail))) {
        result.diagnostics.push(detail);
      }
      return undefined;
    }
  }

  const schemas = roles.map((role, index) => {
    stage = 'descriptors';
    schemaRole = role;
    const schema = execute(() => loadSchema(input.descriptors[index], input.root));
    for (const detail of schema?.diagnostics ?? []) result.diagnostics.push(diagnosticAt(detail, stage, role));
    return schema;
  });
  if (result.diagnostics.length) return result;

  stage = 'capture';
  schemaRole = 'writer';
  const captured = execute(() => decode(input.capture, schemas[0], null, (entry) => {
    const { position, record, valueSpan } = entry;
    const id = 'o' + (result.occurrences.length + 1);
    result.occurrences.push({ id, ...position, recordSpan: record.recordSpan, valueSpan });
    const source = { entry, id };
    captureAnchors.set(wireKey(record, valueSpan), source);
    const records = captureRecords.get(record.recordSpan[0]);
    if (records) records.push(source);
    else captureRecords.set(record.recordSpan[0], [source]);
    return [source];
  }, stage));
  if (!captured) return result;

  for (const route of ['binary', 'gateway']) {
    const bySource = new Map();
    let previous = [];
    let current = [];
    let consumed = new Set();
    let opaquePaths = new Set();

    function event(position, parents, properties, occurrenceIds = [...new Set(parents.flatMap((parent) => parent.occurrenceIds))]) {
      if (result.events.length >= maxEvents) throw diagnostic('LIMIT_EXCEEDED', stage, 'Stage event limit exceeded');
      const item = {
        id: 'e' + (result.events.length + 1), route, stage, ...position,
        parentEventIds: [...new Set(parents.map((parent) => parent.id))], occurrenceIds, ...properties,
      };
      if (item.state === 'unknown') opaquePaths.add(position.path.join('.'));
      for (const parent of parents) consumed.add(parent.id);
      current.push(item);
      result.events.push(item);
      return item;
    }

    function show(entry, locus, occurrenceIds) {
      const { field, record, value, parents } = entry;
      const properties = entry.emptyPacked ? { state: 'absent', present: false, locus } : field
        ? {
            state: 'known', present: field.presence !== 'implicit' || !isDefault(value), locus,
            ...(field.kind === 'message' ? {} : { value: { kind: field.kind, data: jsonScalar(value) } }),
          }
        : {
            state: 'unknown', locus,
            ...(stage !== 'reader-decode' || entry.captureOffset !== undefined ? { rawHex: hex(record.raw) } : {}),
          };
      return event(entry.position, stage === 'capture' ? [] : parents, properties, occurrenceIds);
    }
    function wireLocus(entry, space) {
      return { space, span: entry.field ? entry.valueSpan : entry.record.recordSpan };
    }

    function advance(next, role, carry = 'absent') {
      if (stage !== 'capture') {
        for (const parent of previous) {
          if (consumed.has(parent.id)) continue;
          const { path, indices, element } = parent;
          const position = { path, ...(indices && { indices }), ...(element !== undefined && { element }) };
          let opaque = false;
          if (opaquePaths.size) {
            for (let depth = 1; depth <= path.length; depth++) {
              if (opaquePaths.has(path.slice(0, depth).join('.'))) {
                opaque = true;
                break;
              }
            }
          }
          const state = parent.state !== 'absent' && (opaque || (parent.state === 'unknown' && carry === 'unknown'))
            ? 'unknown' : 'absent';
          event(position, [parent], { state, ...(state === 'absent' && { present: false }) });
        }
      }
      previous = current;
      bySource.clear();
      for (const item of previous) {
        for (const id of item.occurrenceIds) bySource.set(id, item);
      }
      current = [];
      consumed = new Set();
      opaquePaths = new Set();
      stage = next;
      schemaRole = role;
    }

    execute(() => {
      stage = 'capture';
      schemaRole = 'writer';
      for (const { entry, id } of captureAnchors.values()) {
        show(entry, wireLocus(entry, 'capture'), [id]);
      }
      advance('relay-decode', 'relay');
      const fromCapture = (record, span, shift = 0, field) => {
        const start = record.recordSpan[0] + shift;
        const candidates = captureRecords.get(start);
        const source = field
          ? captureAnchors.get(start + ':' + (span[0] + shift))
            ?? (candidates?.[0].entry.field === undefined ? candidates?.[0] : undefined)
          : candidates?.[0];
        if (!source) return undefined;
        const parent = bySource.get(source.id);
        return parent && { field: source.entry.field, parents: [parent], captureOffset: shift };
      };
      const relay = decode(input.capture, schemas[1], { find: fromCapture },
        (entry) => [show(entry, wireLocus(entry, 'capture'))], stage);

      // Writer-visible descendants of an opaque record remain capture-backed
      // even when the relay cannot enumerate them.
      for (const { entry, id } of captureAnchors.values()) {
        const parent = bySource.get(id);
        if (consumed.has(parent.id)) continue;
        event(entry.position, [parent], { state: 'unknown', locus: wireLocus(entry, 'capture') });
      }

      let forwarded = relay;
      let json;
      if (route === 'gateway') {
        advance('json-projection', 'relay');
        json = project(relay, '', (entry, pointer) => show(entry, { space: 'json', pointer }));
        advance('json-parse', 'relay');
        const serialized = JSON.stringify(json, (_, value) => Object.is(value, -0) ? JSON.rawJSON('-0') : value);
        forwarded = parseJson(JSON.parse(serialized), relay, '',
          (entry, pointer) => show(entry, { space: 'json', pointer }));
      }
      advance(route === 'binary' ? 'relay-binary' : 'gateway-binary', 'relay');
      const { bytes, anchors, opaqueOffsets } = encode(forwarded, (entry, span) => {
        const locus = entry.field ? span : [span[1] - entry.record.raw.length, span[1]];
        return show(entry, { space: 'binary', span: locus });
      }, stage);
      advance('reader-decode', 'reader', route === 'binary' ? 'unknown' : 'absent');
      const reader = decode(bytes, schemas[2], {
        find(record, span, shift, field) {
          shift ??= opaqueOffsets.get(record.recordSpan[0]);
          return anchors.get(wireKey(record, span))
            ?? (shift === undefined ? undefined : fromCapture(record, span, shift, field));
        },
      }, (entry) => entry.parents, stage);
      function showReader(tree) {
        for (const entries of tree.fields.values()) {
          for (const entry of entries) {
            show(entry, wireLocus(entry, 'binary'));
            if (entry.field.kind === 'message') showReader(entry.value);
          }
        }
        for (const entry of tree.unknown) show(entry, wireLocus(entry, 'binary'));
      }
      showReader(reader);
      advance('reader-decode', 'reader');
      result.routes[route] = { status: 'complete', captureHex: hex(bytes), ...(json && { json }) };
    });
  }
  return result;
}
