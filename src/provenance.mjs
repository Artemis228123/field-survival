import contract from '../contracts/schema.json' with { type: 'json' };
import { diagnostic } from './wire.mjs';

const definitions = contract.$defs;
export const routeStages = Object.freeze(Object.fromEntries(
  Object.entries(definitions.report.properties.routeStages.const)
    .map(([route, stages]) => [route, Object.freeze(stages)]),
));
const routes = Object.keys(routeStages);
const states = definitions.event.properties.state.enum;
const diagnosticFields = definitions.diagnostic.properties;
const valueRules = new Map(definitions.value.oneOf.flatMap(({ properties }) => {
  const { kind, data } = properties;
  return (kind.enum ?? [kind.const]).map((name) => [name, {
    ...data, pattern: data.pattern && new RegExp(data.pattern, 'u'),
  }]);
}));

const invalid = (message) => { throw diagnostic('INVALID_REQUEST', 'trace', message); };
const index = (value) => Number.isSafeInteger(value) && value >= 0;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = (value) => typeof value === 'string' && value.length > 0 && value.length <= 128;
const isHex = (value) => typeof value === 'string' && value.length % 2 === 0 && !/[^0-9a-f]/u.test(value);
const contains = (outer, inner) => outer[0] <= inner[0] && inner[1] <= outer[1];

function span(value, bound, nonempty = false) {
  if (!Array.isArray(value) || value.length !== 2 || !index(value[0]) || !index(value[1])
      || value[0] > value[1] || value[1] > bound || (nonempty && value[0] === value[1])) {
    invalid('Invalid or out-of-bounds evidence span');
  }
  return [...value];
}

function coordinates({ path, element, indices }) {
  if (!Array.isArray(path) || path.length < 1 || path.length > 65
      || !Array.from(path).every((number) => index(number) && number > 0 && number <= 0x1fffffff)
      || (element !== undefined && !index(element))) invalid('Invalid field coordinates');
  if (indices !== undefined && (!Array.isArray(indices) || indices.length !== path.length
      || !Array.from(indices).every((entry) => entry === null || index(entry))
      || (element !== undefined && indices.at(-1) !== element))) invalid('Invalid repeated field indices');
  return {
    path: [...path],
    ...(element === undefined ? {} : { element }),
    ...(indices === undefined ? {} : { indices: [...indices] }),
  };
}

export function fieldKey({ path, indices, element }) {
  return path.map((number, depth) => {
    const slot = indices?.[depth] ?? (depth === path.length - 1 ? element : undefined);
    return slot === undefined ? String(number) : number + ':' + slot;
  }).join('.');
}

function ids(values, required = false) {
  if (!Array.isArray(values) || (required && values.length === 0)
      || !Array.from(values).every(id) || new Set(values).size !== values.length) invalid('Invalid evidence links');
  return [...values];
}

function scalar(value) {
  if (!object(value) || !valueRules.has(value.kind)) invalid('Invalid event value kind');
  const { kind } = value;
  let { data } = value;
  if (typeof data === 'bigint' && kind.endsWith('64')) data = data.toString();
  if (kind === 'bytes' && data instanceof Uint8Array) data = Buffer.from(data).toString('base64');
  const rule = valueRules.get(kind);
  if (kind === 'bytes') {
    if (typeof data !== 'string' || Buffer.from(data, 'base64').toString('base64') !== data) {
      invalid('Invalid base64 event value');
    }
  } else if (rule.pattern) {
    if (typeof data !== 'string' || !rule.pattern.test(data)) invalid('Invalid decimal event value');
  } else if (rule.type === 'integer') {
    if (!Number.isInteger(data) || data < rule.minimum || data > rule.maximum) invalid('Invalid integer event value');
  } else if (typeof data !== rule.type || (rule.type === 'number' && !Number.isFinite(data))) {
    invalid('Invalid scalar event value');
  }
  return { kind, data: data === 0 ? 0 : data };
}

function jsonValue(value, depth = 0) {
  if (depth > 66) invalid('JSON evidence exceeds the depth limit');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isFinite(value)) return value === 0 ? 0 : value;
  if (Array.isArray(value)) return Array.from(value, (item) => jsonValue(item, depth + 1));
  if (object(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, jsonValue(value[key], depth + 1)]));
  }
  invalid('Invalid JSON projection evidence');
}

function outputs(value) {
  return Object.fromEntries(routes.map((route) => {
    const output = value?.[route];
    if (!object(output) || !['complete', 'indeterminate'].includes(output.status)
        || (output.status === 'complete' && output.captureHex === undefined)
        || (output.captureHex !== undefined && !isHex(output.captureHex))
        || (output.json !== undefined && !object(output.json))) invalid('Invalid route output');
    return [route, {
      status: output.status,
      ...(output.captureHex === undefined ? {} : { captureHex: output.captureHex }),
      ...(output.json === undefined ? {} : { json: jsonValue(output.json) }),
    }];
  }));
}

function sanitize(entry) {
  if (!object(entry) || !diagnosticFields.code.enum.includes(entry.code)
      || !diagnosticFields.stage.enum.includes(entry.stage)
      || typeof entry.message !== 'string' || !entry.message
      || (entry.offset !== undefined && !index(entry.offset))
      || (entry.descriptorPath !== undefined && (typeof entry.descriptorPath !== 'string' || !entry.descriptorPath))
      || (entry.schemaRole !== undefined && !diagnosticFields.schemaRole.enum.includes(entry.schemaRole))) {
    invalid('Invalid analysis diagnostic');
  }
  return {
    ...diagnostic(entry.code, entry.stage, entry.message, entry).diagnostic,
    ...(entry.schemaRole === undefined ? {} : { schemaRole: entry.schemaRole }),
  };
}

// The v1 stream omits capture length. Report construction supplies the actual input.
export function trace(stream, capture) {
  if (!object(stream) || !Array.isArray(stream.occurrences) || !Array.isArray(stream.events)
      || !Array.isArray(stream.diagnostics) || (capture !== undefined && !(capture instanceof Uint8Array))) {
    invalid('Invalid stage stream');
  }
  if (stream.occurrences.length > 100_000 || stream.events.length > 1_000_000) {
    throw diagnostic('LIMIT_EXCEEDED', 'trace', 'Stage stream exceeds the evidence limit');
  }
  const routeOutputs = outputs(stream.routes);
  const diagnostics = Array.from(stream.diagnostics, sanitize);
  const bound = capture?.length ?? Number.MAX_SAFE_INTEGER;
  const captureBytes = capture && Buffer.from(capture.buffer, capture.byteOffset, capture.byteLength);
  const occurrencesById = new Map();
  const occurrences = Array.from(stream.occurrences, (entry) => {
    if (!object(entry) || !id(entry.id) || occurrencesById.has(entry.id)) invalid('Invalid or duplicate occurrence ID');
    const occurrence = {
      id: entry.id, ...coordinates(entry),
      recordSpan: span(entry.recordSpan, bound, true), valueSpan: span(entry.valueSpan, bound),
    };
    if (!contains(occurrence.recordSpan, occurrence.valueSpan)
        || occurrence.recordSpan[0] === occurrence.valueSpan[0]) invalid('Value span lies outside its field record');
    occurrencesById.set(entry.id, occurrence);
    return occurrence;
  });
  if (capture?.length && occurrences.length === 0) {
    const message = 'Nonempty capture has no occurrence evidence';
    if (!diagnostics.some((entry) => entry.stage === 'trace' && entry.message === message)) {
      diagnostics.push(diagnostic('INVALID_REQUEST', 'trace', message).diagnostic);
    }
  }

  const eventsById = new Map();
  const events = Array.from(stream.events, (entry) => {
    if (!object(entry) || !id(entry.id) || eventsById.has(entry.id)) invalid('Invalid or duplicate event ID');
    if (!routes.includes(entry.route) || !routeStages[entry.route].includes(entry.stage)
        || !states.includes(entry.state) || ![undefined, null, true, false].includes(entry.present)) {
      invalid('Invalid route, stage or event state');
    }
    const event = {
      id: entry.id, route: entry.route, stage: entry.stage, ...coordinates(entry),
      parentEventIds: ids(entry.parentEventIds), occurrenceIds: ids(entry.occurrenceIds, true),
      state: entry.state,
    };
    if ((event.stage === 'capture') !== (event.parentEventIds.length === 0)) invalid('Invalid capture ancestry');
    const sources = event.occurrenceIds.map((sourceId) => {
      const source = occurrencesById.get(sourceId);
      if (!source || source.path.join('.') !== event.path.join('.')) invalid('Invalid event occurrence reference');
      return source;
    });
    if (entry.present !== undefined) event.present = entry.present;
    if (entry.value !== undefined) event.value = scalar(entry.value);
    if (entry.locus !== undefined) {
      const { space, pointer } = entry.locus ?? {};
      if (space === 'json' && typeof pointer === 'string' && /^(?:\/(?:[^~/]|~[01])*)*$/u.test(pointer)) {
        event.locus = { space, pointer };
      } else if (space === 'capture' || space === 'binary') {
        const outputHex = routeOutputs[event.route].captureHex;
        const limit = space === 'capture' ? bound : (outputHex?.length ?? 2 * Number.MAX_SAFE_INTEGER) / 2;
        const location = span(entry.locus.span, limit);
        if (space === 'capture' && !sources.some((source) => contains(source.recordSpan, location))) {
          invalid('Capture locus lies outside contributing records');
        }
        event.locus = { space, span: location };
      } else {
        invalid('Invalid event locus');
      }
    }
    if (entry.rawHex !== undefined) {
      if (!isHex(entry.rawHex) || !sources.some(({ recordSpan: [start, end] }) =>
        entry.rawHex.length === 2 * (end - start)
        && (!captureBytes || captureBytes.toString('hex', start, end) === entry.rawHex))) {
        invalid('Raw evidence does not match a contributing capture record');
      }
      event.rawHex = entry.rawHex;
    }
    eventsById.set(event.id, event);
    return event;
  });

  for (const event of events) {
    if (event.parentEventIds.length === 0) continue;
    const stages = routeStages[event.route];
    const stage = stages.indexOf(event.stage);
    const sources = new Set(event.occurrenceIds);
    const inherited = new Set();
    const preceding = new Set();
    // A strictly earlier stage on every edge also rules out cycles.
    for (const parentId of event.parentEventIds) {
      const parent = eventsById.get(parentId);
      if (!parent || parent.route !== event.route || stages.indexOf(parent.stage) >= stage
          || parent.path.join('.') !== event.path.join('.')
          || !parent.occurrenceIds.every((sourceId) => sources.has(sourceId))) {
        invalid('Broken or cyclic event ancestry');
      }
      for (const sourceId of parent.occurrenceIds) {
        inherited.add(sourceId);
        if (parent.stage === stages[stage - 1]) preceding.add(sourceId);
      }
    }
    if (inherited.size !== sources.size) invalid('Event evidence is missing a contributing parent');
    if (preceding.size !== sources.size) invalid('Event ancestry skips a route stage');
  }

  return { occurrences, events, diagnostics, routes: routeOutputs };
}
