import { decodePacked, decodeScalar, diagnostic, scalarWireTypes, scanWire, wireLimits } from './wire.mjs';

const kinds = [
  null, 'double', 'float', 'int64', 'uint64', 'int32', 'fixed64', 'fixed32',
  'bool', 'string', 'group', 'message', 'bytes', 'uint32', 'enum', 'sfixed32',
  'sfixed64', 'sint32', 'sint64',
];
const identifier = /^[A-Za-z_][A-Za-z_0-9]*$/;
const qualified = /^\.?[A-Za-z_][A-Za-z_0-9]*(?:\.[A-Za-z_][A-Za-z_0-9]*)*$/;
const builtins = new Set([
  'Any', 'Api', 'BoolValue', 'BytesValue', 'DoubleValue', 'Duration', 'Empty',
  'Enum', 'EnumValue', 'Field', 'FieldMask', 'FloatValue', 'Int32Value', 'Int64Value',
  'ListValue', 'Method', 'Mixin', 'Option', 'SourceContext', 'StringValue', 'Struct',
  'Timestamp', 'Type', 'UInt32Value', 'UInt64Value', 'Value',
].map((name) => '.google.protobuf.' + name));
const canonical = (name) => name.startsWith('.') ? name : '.' + name;
const jsonAlias = (name) => {
  let upper = false;
  let result = '';
  for (const char of name) {
    if (char === '_') upper = true;
    else {
      result += upper ? char.toUpperCase() : char;
      upper = false;
    }
  }
  return result;
};

export function loadSchema(bytes, root, limits = {}) {
  if (typeof root !== 'string' || !qualified.test(root)) {
    throw diagnostic('INVALID_DESCRIPTOR', 'descriptors', 'Expected a fully qualified root message name', { descriptorPath: 'root' });
  }
  const options = { ...wireLimits, ...limits };
  let remaining = options.maxRecords;
  const symbols = new Map();
  const files = new Map();
  const diagnostics = [];
  const fail = (code, path, message) => {
    throw diagnostic(code, 'descriptors', message, { descriptorPath: path });
  };
  const unsupported = (path, message) => {
    diagnostics.push(diagnostic('UNSUPPORTED_DESCRIPTOR', 'descriptors', message, { descriptorPath: path }).diagnostic);
  };

  function read(data, path, baseOffset, depth) {
    try {
      const records = scanWire(data, { ...options, baseOffset, depth, maxRecords: remaining });
      remaining -= records.length;
      return records;
    } catch (error) {
      if (!error.diagnostic) throw error;
      throw diagnostic(error.code, 'descriptors', error.message, { descriptorPath: path, offset: error.offset });
    }
  }

  function entries(records, number, wireType, path) {
    return records.filter((record) => {
      if (record.fieldNumber !== number) return false;
      if (record.wireType !== wireType) fail('INVALID_DESCRIPTOR', path, 'Unexpected descriptor wire type');
      return true;
    });
  }

  function strings(records, number, path) {
    return entries(records, number, 2, path).map((record) => {
      try {
        return decodeScalar(record, 'string');
      } catch (error) {
        throw diagnostic(error.code, 'descriptors', error.message, { descriptorPath: path, offset: error.offset });
      }
    });
  }

  const str = (records, number, path, fallback) => strings(records, number, path).at(-1) ?? fallback;
  const int = (records, number, path, fallback) => {
    const value = entries(records, number, 0, path).at(-1)?.value;
    if (value === undefined) return fallback;
    if (value > 0x7fffffffn) fail('INVALID_DESCRIPTOR', path, 'Descriptor integer out of range');
    return Number(value);
  };
  const children = (records, number, path, depth) => entries(records, number, 2, path)
    .map((record) => read(record.value, path, record.valueSpan[0], depth));
  const isPresent = (records, number) => records.some((record) => record.fieldNumber === number);

  function addSymbol(records, prefix, file, depth, kind) {
    const name = str(records, 1, prefix);
    if (!name || !identifier.test(name)) fail('INVALID_DESCRIPTOR', prefix, 'Invalid symbol name');
    const fullName = prefix + '.' + name;
    if (symbols.has(fullName)) fail('INVALID_DESCRIPTOR', fullName, 'Duplicate symbol');
    const symbol = { kind, name, fullName, file, records, depth };
    symbols.set(fullName, symbol);
    if (kind === 'message') {
      for (const nested of children(records, 3, fullName, depth + 1)) addSymbol(nested, fullName, file, depth + 1, 'message');
      for (const nested of children(records, 4, fullName, depth + 1)) addSymbol(nested, fullName, file, depth + 1, 'enum');
    }
  }

  const set = read(bytes, 'FileDescriptorSet', 0, 0);
  for (const records of children(set, 1, 'FileDescriptorSet.file', 1)) {
    const name = str(records, 1, 'FileDescriptorSet.file');
    if (!name || files.has(name)) fail('INVALID_DESCRIPTOR', name || 'FileDescriptorSet.file', 'Missing or duplicate file name');
    const packageName = str(records, 2, name, '');
    if (packageName && (!qualified.test(packageName) || packageName.startsWith('.'))) {
      fail('INVALID_DESCRIPTOR', name, 'Invalid package name');
    }
    const file = {
      name, package: packageName, syntax: str(records, 12, name, 'proto2'),
      dependencies: strings(records, 3, name), publicDependencies: [],
      hasEdition: isPresent(records, 14), hasExtensions: isPresent(records, 7),
    };
    for (const record of records) {
      if (record.fieldNumber !== 10) continue;
      let indices;
      if (record.wireType === 0) indices = [record.value];
      else if (record.wireType === 2) {
        try {
          const elements = decodePacked(record, 'uint64', { maxElements: remaining });
          remaining -= elements.length;
          indices = elements.map(({ value }) => value);
        } catch (error) {
          if (!error.diagnostic) throw error;
          throw diagnostic(error.code, 'descriptors', error.message, { descriptorPath: name, offset: error.offset });
        }
      } else fail('INVALID_DESCRIPTOR', name, 'Unexpected public import index wire type');
      for (const index of indices) {
        if (index >= BigInt(file.dependencies.length)) fail('INVALID_DESCRIPTOR', name, 'Invalid public import index');
        file.publicDependencies.push(file.dependencies[Number(index)]);
      }
    }
    files.set(name, file);
    const prefix = packageName ? '.' + packageName : '';
    for (const message of children(records, 4, name, 2)) addSymbol(message, prefix, file, 2, 'message');
    for (const item of children(records, 5, name, 2)) addSymbol(item, prefix, file, 2, 'enum');
  }

  const rootType = canonical(root);
  if (symbols.get(rootType)?.kind !== 'message') fail('UNRESOLVED_SYMBOL', rootType, 'Root message not found');
  const types = new Map();
  const active = new Set();
  const inspectedFiles = new Set();
  const visibilityCache = new Map();

  let importSteps = options.maxRecords;
  function visibleFiles(file, path) {
    if (visibilityCache.has(file.name)) return visibilityCache.get(file.name);
    const visible = new Set([file.name]);
    const pending = [...file.dependencies];
    while (pending.length) {
      if (importSteps-- === 0) fail('LIMIT_EXCEEDED', path, 'Import lookup budget exceeded');
      const name = pending.pop();
      if (visible.has(name)) continue;
      const dependency = files.get(name);
      if (!dependency) continue;
      visible.add(name);
      pending.push(...dependency.publicDependencies);
    }
    visibilityCache.set(file.name, visible);
    return visible;
  }

  function resolveType(name, symbol, path) {
    const { fullName, file } = symbol;
    const visibleSymbol = (qualifiedName) => {
      const target = symbols.get(qualifiedName);
      return target && (target.file === file || visibleFiles(file, path).has(target.file.name))
        ? target : undefined;
    };
    if (name.startsWith('.')) return visibleSymbol(name);

    const first = name.split('.', 1)[0];
    let scope = fullName;
    while (scope) {
      const prefix = scope + '.' + first;
      const target = visibleSymbol(prefix);
      if (first === name && target) return target;
      // A compound name binds to the nearest visible message or package prefix.
      if (first !== name && (target?.kind === 'message' || visiblePackage(prefix))) {
        return visibleSymbol(scope + '.' + name);
      }
      scope = scope.slice(0, scope.lastIndexOf('.'));
    }
    return visibleSymbol('.' + name);

    function visiblePackage(prefix) {
      const packageName = prefix.slice(1);
      for (const fileName of visibleFiles(file, path)) {
        if (importSteps-- === 0) fail('LIMIT_EXCEEDED', path, 'Import lookup budget exceeded');
        const candidate = files.get(fileName).package;
        if (candidate === packageName || candidate.startsWith(packageName + '.')) return true;
      }
      return false;
    }
  }

  function reach(symbol, path, depth) {
    if (depth > options.maxDepth) fail('LIMIT_EXCEEDED', path, 'Type graph depth limit exceeded');
    const { fullName, file, records } = symbol;
    if (active.has(fullName)) {
      unsupported(path, 'Recursive message reference');
      return;
    }
    const cached = types.get(fullName);
    if (cached) {
      if (depth + cached.height > options.maxDepth) fail('LIMIT_EXCEEDED', path, 'Type graph depth limit exceeded');
      return cached;
    }
    if (!inspectedFiles.has(file.name)) {
      inspectedFiles.add(file.name);
      if (file.syntax !== 'proto3' || file.hasEdition) unsupported(file.name, 'Only explicit proto3 syntax is supported');
    }
    if (builtins.has(fullName)) unsupported(fullName, 'Google protobuf well-known types are unsupported');
    for (const option of children(records, 7, fullName, symbol.depth + 1)) {
      if (int(option, 7, fullName, 0)) unsupported(fullName, 'Map entry messages are unsupported');
      if (int(option, 1, fullName, 0)) unsupported(fullName, 'MessageSet is unsupported');
    }
    if ([5, 6].some((number) => isPresent(records, number))) unsupported(fullName, 'Message declares extensions or extension ranges');

    const oneofs = children(records, 8, fullName, symbol.depth + 1).map((oneof, index) => {
      const name = str(oneof, 1, fullName);
      if (!name || !identifier.test(name)) fail('INVALID_DESCRIPTOR', fullName, 'Invalid oneof declaration');
      return { name, index, synthetic: false, fields: [] };
    });
    const byNumber = new Map();
    const byJsonName = new Map();
    const type = { kind: 'message', name: symbol.name, fullName, file: file.name, fields: [], byNumber, byJsonName, oneofs, height: 0 };
    types.set(fullName, type);
    active.add(fullName);

    for (const field of children(records, 2, fullName, symbol.depth + 1)) {
      const name = str(field, 1, fullName);
      if (!name || !identifier.test(name)) fail('INVALID_DESCRIPTOR', fullName, 'Invalid field name');
      const fieldPath = fullName + '.' + name;
      const number = int(field, 3, fieldPath, 0);
      if (!number || number > 0x1fffffff || (number >= 19000 && number <= 19999) || byNumber.has(number)) {
        fail('INVALID_DESCRIPTOR', fieldPath, 'Invalid or duplicate field number');
      }
      const label = int(field, 4, fieldPath, 1);
      if (label < 1 || label > 3) fail('INVALID_DESCRIPTOR', fieldPath, 'Invalid field label');
      if (label === 2) unsupported(fieldPath, 'Required fields are unsupported');
      const kind = kinds[int(field, 5, fieldPath, 0)];
      if (!kind) fail('INVALID_DESCRIPTOR', fieldPath, 'Invalid field type');
      const repeated = label === 3;
      const proto3Optional = Boolean(int(field, 17, fieldPath, 0));
      const oneofIndex = int(field, 9, fieldPath, null);
      if ((oneofIndex !== null && (!oneofs[oneofIndex] || label !== 1)) || (proto3Optional && oneofIndex === null)) {
        fail('INVALID_DESCRIPTOR', fieldPath, 'Invalid oneof membership');
      }
      const jsonName = str(field, 10, fieldPath, jsonAlias(name));
      if (!jsonName || jsonName.includes('\0')) fail('INVALID_DESCRIPTOR', fieldPath, 'Invalid JSON field name');
      const typeName = str(field, 6, fieldPath, null);
      const wireType = ({ group: 3, message: 2, enum: 0 })[kind] ?? scalarWireTypes[kind];
      const packable = wireType === 0 || wireType === 1 || wireType === 5;
      const fieldOptions = children(field, 8, fieldPath, symbol.depth + 2);
      let packed = repeated && packable && file.syntax === 'proto3';
      for (const option of fieldOptions) {
        const explicit = int(option, 2, fieldPath, null);
        if (explicit !== null) {
          if (!repeated || !packable) fail('INVALID_DESCRIPTOR', fieldPath, 'Packed option on a non-packable field');
          packed = Boolean(explicit);
        }
      }
      const item = {
        name, jsonName, number, kind, typeName: null, wireType, repeated, packable, packed, oneofIndex,
        proto3Optional, presence: repeated ? 'repeated' : kind === 'message' || oneofIndex !== null ? 'explicit' : 'implicit',
      };
      if (isPresent(field, 7)) unsupported(fieldPath, 'Explicit descriptor defaults are unsupported');
      if (kind === 'message' || kind === 'enum' || kind === 'group') {
        if (!typeName || !qualified.test(typeName)) fail('UNRESOLVED_SYMBOL', fieldPath, 'Missing or invalid referenced type name');
        const target = resolveType(typeName, symbol, fieldPath);
        if (!target || target.kind !== (kind === 'enum' ? 'enum' : 'message')) {
          fail('UNRESOLVED_SYMBOL', fieldPath, 'Cannot resolve referenced type ' + typeName);
        }
        item.typeName = target.fullName;
        if (kind === 'message' || kind === 'group') {
          const resolved = reach(target, fieldPath, depth + 1);
          if (resolved) type.height = Math.max(type.height, resolved.height + 1);
        }
        if (kind !== 'message') unsupported(fieldPath, 'Unsupported field type ' + kind);
      }
      for (const alias of new Set([name, jsonName])) {
        if (byJsonName.has(alias)) unsupported(fieldPath, 'Ambiguous JSON field name ' + alias);
        else byJsonName.set(alias, item);
      }
      if (oneofIndex !== null) oneofs[oneofIndex].fields.push(item);
      byNumber.set(number, item);
      type.fields.push(item);
      Object.freeze(item);
    }

    for (const oneof of oneofs) {
      oneof.synthetic = oneof.fields.length === 1 && oneof.fields[0].proto3Optional;
      if (!oneof.synthetic && oneof.fields.some((field) => field.proto3Optional)) {
        fail('INVALID_DESCRIPTOR', fullName + '.' + oneof.name, 'Invalid synthetic optional oneof');
      }
      if (!oneof.synthetic) unsupported(fullName + '.' + oneof.name, 'User oneofs are unsupported');
      Object.freeze(oneof.fields);
      Object.freeze(oneof);
    }
    active.delete(fullName);
    Object.freeze(type.fields);
    Object.freeze(oneofs);
    return Object.freeze(type);
  }

  const rootMessage = reach(symbols.get(rootType), rootType, 0);
  for (const file of files.values()) {
    Object.freeze(file.dependencies);
    Object.freeze(file.publicDependencies);
    Object.freeze(file);
  }
  return Object.freeze({ root: rootMessage, types, files, diagnostics: Object.freeze(diagnostics) });
}
