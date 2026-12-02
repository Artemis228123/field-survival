export const stageLabels = {
  capture: 'Capture',
  'relay-decode': 'Relay decode',
  'relay-binary': 'Relay bytes',
  'json-projection': 'JSON projection',
  'json-parse': 'JSON parse',
  'gateway-binary': 'Gateway bytes',
  'reader-decode': 'Reader decode',
};

export function indexReport(report) {
  const events = new Map(report.trace.events.map(event => [event.id, event]));
  const occurrences = new Map(report.trace.occurrences.map(item => [item.id, item]));
  const rows = report.findings.map((finding, index) => {
    const segments = finding.path.map((number, depth) => {
      const name = finding.fieldNames?.[depth] ?? String(number);
      const element = finding.indices?.[depth]
        ?? (depth === finding.path.length - 1 ? finding.element : undefined);
      return element == null ? name : `${name}[${element}]`;
    });
    const stages = {};
    for (const route of ['binary', 'gateway']) {
      stages[route] = new Map();
      for (const id of finding[route].eventIds) {
        const event = events.get(id);
        if (!event) continue;
        const group = stages[route].get(event.stage) ?? [];
        group.push(event);
        stages[route].set(event.stage, group);
      }
    }
    return { index, finding, stages, segments, path: segments.join('.') };
  });
  return { report, rows, occurrences };
}

export function visibleRows(rows, { query = '', losses = false, scope = [] } = {}) {
  const term = query.trim().toLowerCase();
  return rows.filter(({ finding, path, segments }) =>
    scope.every((segment, depth) => segment === segments[depth]) &&
    (!losses || finding.binary.firstLoss || finding.gateway.firstLoss) &&
    (path.toLowerCase().includes(term) || finding.path.join('.').includes(term)));
}

export function recoverSelection(rows, stages, selection) {
  if (!rows.length || !stages.length) return null;
  const row = rows.find(item => item.index === selection?.row) ?? rows[0];
  return { row: row.index, stage: stages.includes(selection?.stage) ? selection.stage : stages[0] };
}

export function moveSelection(rows, stages, selection, key) {
  if (!selection) return null;
  let row = rows.findIndex(item => item.index === selection.row);
  let column = stages.indexOf(selection.stage);
  switch (key) {
    case 'ArrowUp': row--; break;
    case 'ArrowDown': row++; break;
    case 'ArrowLeft': column--; break;
    case 'ArrowRight': column++; break;
    case 'Home': column = 0; break;
    case 'End': column = stages.length - 1; break;
    default: return selection;
  }
  return {
    row: rows[Math.max(0, Math.min(rows.length - 1, row))].index,
    stage: stages[Math.max(0, Math.min(stages.length - 1, column))],
  };
}

export function cellEvidence(model, row, route, stage) {
  const events = row.stages[route].get(stage) ?? [];
  const ids = new Set(events.flatMap(event => event.occurrenceIds));
  if (!ids.size) for (const id of row.finding.occurrenceIds) ids.add(id);
  const original = [...ids].map(id => model.occurrences.get(id)).filter(Boolean).map(item => {
    const slice = ([start, end]) => model.report.input.captureHex.slice(start * 2, end * 2);
    return { ...item, recordHex: slice(item.recordSpan), valueHex: slice(item.valueSpan) };
  });
  return { events, original };
}

const descriptorLimit = 2 * 1024 * 1024;
const captureLimit = 1024 * 1024;

export function validateInput({ descriptors, root, capture, hex }) {
  for (const [index, role] of ['Writer', 'Relay', 'Reader'].entries()) {
    const file = descriptors[index];
    if (!file?.size) return { error: `Add a ${role.toLowerCase()} descriptor set.` };
    if (file.size > descriptorLimit) return { error: `${role} descriptor exceeds 2 MiB.` };
  }
  const name = root.trim();
  if (name.length > 512 || !/^\.?[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name)) {
    return { error: 'Enter the root message name, such as foundation.Shipment.' };
  }
  if (capture) {
    if (capture.size > captureLimit) return { error: 'Capture exceeds 1 MiB.' };
    return { root: name, descriptors, capture };
  }
  if (hex === '') return { error: 'Add a capture file or paste hexadecimal bytes.' };
  const compact = hex.replace(/\s/g, '');
  if (!compact || /[^\da-f]/i.test(compact) || compact.length % 2) {
    return { error: 'Enter complete hex byte pairs. Whitespace is allowed.' };
  }
  if (compact.length > captureLimit * 2) return { error: 'Capture exceeds 1 MiB.' };
  return { root: name, descriptors, hex: compact };
}

async function encodeFile(file) {
  return encodeBytes(new Uint8Array(await file.arrayBuffer()));
}

function encodeBytes(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export async function makeRequest(input) {
  const descriptors = await Promise.all(input.descriptors.map(encodeFile));
  const capture = input.capture
    ? await encodeFile(input.capture)
    : encodeBytes(Uint8Array.from(input.hex.match(/../g), pair => Number.parseInt(pair, 16)));
  return { descriptors, root: input.root, capture };
}

export function latestRequest({ send, publish }) {
  let current;
  return async (input) => {
    current?.abort();
    const controller = new AbortController();
    current = controller;
    if (!input) return;
    try {
      const result = await send(input, controller.signal);
      if (current === controller) publish({ result });
    } catch (error) {
      if (current === controller) publish({ error });
    }
  };
}
