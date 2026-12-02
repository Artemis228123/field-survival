import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replayExample, report as example, request, routeStages } from '../../contracts/examples.mjs';
import { compare } from '../../src/compare.mjs';
import { trace } from '../../src/provenance.mjs';
import { makeReport } from '../../src/report.mjs';

const input = {
  root: request.root,
  capture: Buffer.from(request.capture, 'base64'),
  descriptors: request.descriptors.map((bytes) => Buffer.from(bytes, 'base64')),
};

test('exports the v1 rollout evidence with actual descriptor and capture hashes', () => {
  const stream = structuredClone(replayExample);
  stream.events.find(({ value }) => value?.kind === 'uint64').value.data = 18446744073709551615n;
  const comparison = compare(stream);
  const report = makeReport(input, comparison);
  assert.equal(report.reportVersion, 1);
  assert.equal(report.root, input.root);
  assert.deepEqual(report.input, example.input);
  assert.deepEqual(report.routeStages, routeStages);
  assert.deepEqual(report.routes, example.routes);
  assert.deepEqual(report.findings, example.findings.map(({ fieldNames, ...finding }) => finding));
  assert.equal(report.verdict, 'different');
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
  assert.equal(JSON.stringify(makeReport(input, comparison)), JSON.stringify(report));

  const occurrences = new Map(report.trace.occurrences.map((entry) => [entry.id, entry]));
  const events = new Map(report.trace.events.map((entry) => [entry.id, entry]));
  for (const finding of report.findings) {
    for (const route of Object.keys(routeStages)) {
      for (const id of finding[route].eventIds) {
        const event = events.get(id);
        assert.equal(event.route, route);
        assert.ok(routeStages[route].includes(event.stage));
        for (const source of event.occurrenceIds) {
          assert.ok(finding.occurrenceIds.includes(source));
          const { recordSpan } = occurrences.get(source);
          assert.ok(input.capture.subarray(...recordSpan).length > 0);
        }
      }
    }
  }
});

test('rejects dangling links, cycles, cross-route parents and out-of-bounds spans', () => {
  for (const edit of [
    ({ events }) => { events[1].parentEventIds = ['missing']; },
    ({ events }) => { events[1].parentEventIds = [events[2].id]; },
    ({ events }) => { events[1].parentEventIds = ['e9']; },
    ({ events }) => { events[1].occurrenceIds = ['missing']; },
    ({ events }) => { events[2].locus.span = [0, 100]; },
    ({ occurrences }) => { occurrences[0].valueSpan = [0, 100]; },
    ({ occurrences }) => { occurrences[0].recordSpan = [0, 100]; },
    ({ events }) => { events.find((event) => event.rawHex).rawHex = '0000000000'; },
  ]) {
    const stream = structuredClone(replayExample);
    edit(stream);
    assert.throws(() => trace(stream, input.capture), { code: 'INVALID_REQUEST', stage: 'trace' });
  }
  assert.throws(() => makeReport({ ...input, capture: input.capture.subarray(0, 16) }, compare(replayExample)),
    { code: 'INVALID_REQUEST', stage: 'trace' });
});

function fixture() {
  // Packed duplicate sint32 values, two fragments of a singular message and an unrelated scalar.
  const capture = Buffer.from('1a020202120012000801', 'hex');
  const occurrences = [
    { id: 'a', path: [3], element: 0, recordSpan: [0, 4], valueSpan: [2, 3] },
    { id: 'b', path: [3], element: 1, recordSpan: [0, 4], valueSpan: [3, 4] },
    { id: 'c', path: [2], recordSpan: [4, 6], valueSpan: [6, 6] },
    { id: 'd', path: [2], recordSpan: [6, 8], valueSpan: [8, 8] },
    { id: 'e', path: [1], recordSpan: [8, 10], valueSpan: [9, 10] },
  ];
  const stream = {
    occurrences, events: [], diagnostics: [],
    routes: {
      binary: { status: 'complete', captureHex: '080112001a020202' },
      gateway: { status: 'complete', captureHex: '1802180212000801', json: { checkpoints: [1, 1] } },
    },
  };
  const outputSpans = {
    binary: { a: [6, 7], b: [7, 8], c: [4, 4], e: [1, 2] },
    gateway: { a: [1, 2], b: [3, 4], c: [6, 6], e: [7, 8] },
  };
  for (const [route, stages] of Object.entries(routeStages)) {
    const captures = new Map();
    for (const { id, path, element, valueSpan } of occurrences) {
      const event = {
        id: route + '-' + id, path, ...(element === undefined ? {} : { element }),
        route, stage: 'capture', state: 'known', occurrenceIds: [id], parentEventIds: [],
        locus: { space: 'capture', span: valueSpan },
        ...(id === 'a' || id === 'b' ? { value: { kind: 'sint32', data: 1 } } : {}),
        ...(id === 'e' ? { value: { kind: 'uint64', data: '1' } } : {}),
      };
      captures.set(id, event);
      stream.events.push(event);
    }
    for (const [id, origin] of captures) {
      if (id === 'd') continue;
      let parents = id === 'c' ? [origin, captures.get('d')] : [origin];
      const occurrenceIds = parents.flatMap((event) => event.occurrenceIds);
      for (const stage of stages.slice(1)) {
        const { locus, ...original } = origin;
        const event = {
          ...original, id: origin.id + '-' + stage, stage, occurrenceIds,
          parentEventIds: parents.map((parent) => parent.id),
          ...(stage.endsWith('binary') || stage === 'reader-decode'
            ? { locus: { space: 'binary', span: outputSpans[route][id] } } : {}),
        };
        stream.events.push(event);
        parents = [event];
      }
    }
  }
  return { capture, stream };
}

test('repacking and unrelated field reordering retain packed duplicates and nested merge spans', () => {
  const { stream, capture } = fixture();
  const result = compare(stream, capture);
  assert.equal(result.verdict, 'clean');
  assert.notEqual(result.routes.binary.captureHex, result.routes.gateway.captureHex);
  const [scalar, merged, first, second] = result.findings;
  assert.equal(scalar.binary.firstChange, null);
  assert.deepEqual(merged.occurrenceIds, ['c', 'd']);
  assert.ok(merged.gateway.eventIds.includes('gateway-c'));
  assert.ok(merged.gateway.eventIds.includes('gateway-d'));
  assert.deepEqual([first.element, second.element], [0, 1]);
  assert.deepEqual([first.occurrenceIds, second.occurrenceIds], [['a'], ['b']]);
  assert.equal(first.gateway.firstChange, null);
  assert.equal(second.gateway.firstChange, null);
});

test('reports value and presence changes at their first stages', () => {
  for (const field of ['value', 'present']) {
    const { stream } = fixture();
    const reader = stream.events.find(({ id }) => id === 'gateway-a-reader-decode');
    if (field === 'value') reader.value = { kind: 'sint32', data: 2 };
    else reader.present = false;
    const { findings, verdict } = compare(stream);
    const finding = findings.find(({ element }) => element === 0);
    assert.equal(verdict, 'different');
    assert.equal(finding.gateway.firstChange, 'reader-decode');
    assert.equal(finding.gateway.firstLoss, field === 'present' ? 'reader-decode' : undefined);
  }
});

test('aligns nested repeated fields by ancestor index when reader events arrive out of order', () => {
  const { stream, capture } = fixture();
  const repeated = new Map([['a', 0], ['b', 1]]);
  for (const occurrence of stream.occurrences) {
    if (!repeated.has(occurrence.id)) continue;
    occurrence.path = [5, 3];
    occurrence.indices = [repeated.get(occurrence.id), null];
    delete occurrence.element;
  }
  for (const event of stream.events) {
    const [source] = event.occurrenceIds;
    if (!repeated.has(source)) continue;
    event.path = [5, 3];
    event.indices = [repeated.get(source), null];
    delete event.element;
  }
  stream.events.reverse();
  const { findings, verdict } = compare(stream, capture);
  assert.equal(verdict, 'clean');
  const nested = findings.filter(({ path }) => path[0] === 5);
  assert.deepEqual(nested.map(({ indices, occurrenceIds }) => [indices, occurrenceIds]),
    [[[0, null], ['a']], [[1, null], ['b']]]);
});

test('unsupported and truncated streams cannot export a clean verdict', () => {
  const { stream, capture } = fixture();
  stream.routes.gateway = { status: 'indeterminate' };
  stream.events = stream.events.filter(({ route, stage }) => route !== 'gateway' || stage === 'capture');
  stream.diagnostics.push({
    code: 'UNSUPPORTED_DESCRIPTOR', stage: 'descriptors', schemaRole: 'relay',
    message: 'Unsupported\u001b\n', descriptorPath: 'example\u202e',
  });
  const comparison = compare(stream);
  assert.equal(comparison.verdict, 'indeterminate');
  assert.equal(comparison.findings[0].gateway.present, null);
  assert.equal(comparison.findings[0].gateway.eventIds[0], 'gateway-e');
  assert.equal(comparison.diagnostics[0].message, 'Unsupported\\u{1b}\\u{a}');
  assert.equal(comparison.diagnostics[0].descriptorPath, 'example\\u{202e}');
  assert.equal(makeReport({ ...input, capture }, { ...comparison, verdict: 'clean' }).verdict, 'indeterminate');

  stream.routes.gateway = { status: 'complete', captureHex: '' };
  stream.diagnostics = [];
  assert.equal(compare(stream).verdict, 'indeterminate');
});

test('complete output claims require occurrence evidence for a nonempty capture', () => {
  const stream = { ...replayExample, occurrences: [], events: [] };
  const report = makeReport(input, compare(stream));
  assert.equal(report.verdict, 'indeterminate');
  assert.deepEqual(report.findings, []);
  assert.ok(report.diagnostics.some(({ stage }) => stage === 'trace'));

  const empty = makeReport({ ...input, capture: Buffer.alloc(0) }, compare({
    ...stream,
    routes: {
      binary: { status: 'complete', captureHex: '' },
      gateway: { status: 'complete', captureHex: '', json: {} },
    },
  }));
  assert.equal(empty.verdict, 'clean');
  assert.deepEqual(empty.findings, []);
  assert.deepEqual(empty.diagnostics, []);
});

test('matching reader endpoints cannot skip forwarding stages', () => {
  const stream = structuredClone(replayExample);
  stream.events = stream.events.filter(({ stage }) => ['capture', 'reader-decode'].includes(stage));
  for (const event of stream.events.filter(({ stage }) => stage === 'reader-decode')) {
    const anchor = stream.events.find((candidate) =>
      candidate.stage === 'capture' && candidate.route === event.route
      && candidate.occurrenceIds[0] === event.occurrenceIds[0]);
    event.parentEventIds = [anchor.id];
    event.state = anchor.state;
    event.value = anchor.value;
  }
  assert.throws(() => compare(stream), { code: 'INVALID_REQUEST', stage: 'trace' });
});

test('every merged contributor needs evidence at each forwarding stage', () => {
  const { stream } = fixture();
  const relay = stream.events.find(({ id }) => id === 'gateway-c-relay-decode');
  const projection = stream.events.find(({ id }) => id === 'gateway-c-json-projection');
  relay.parentEventIds = ['gateway-c'];
  relay.occurrenceIds = ['c'];
  projection.parentEventIds.push('gateway-d');
  assert.throws(() => compare(stream), { code: 'INVALID_REQUEST', stage: 'trace' });
});

test('one-sided findings preserve the reader value and link the missing route to capture evidence', () => {
  const stream = structuredClone(replayExample);
  stream.events = stream.events.filter(({ route, occurrenceIds }) =>
    route !== 'gateway' || !occurrenceIds.includes('o2'));
  const comparison = compare(stream);
  const report = makeReport(input, comparison);
  assert.equal(report.verdict, 'indeterminate');
  assert.equal(report.findings.length, 2);
  const finding = report.findings.find(({ path }) => path.at(-1) === 7);
  assert.deepEqual(finding.binary.value, { kind: 'string', data: 'ABC' });
  assert.equal(finding.gateway.present, null);
  const [anchorId] = finding.gateway.eventIds;
  const anchor = report.trace.events.find(({ id }) => id === anchorId);
  assert.equal(anchor.route, 'gateway');
  assert.equal(anchor.stage, 'capture');
  assert.equal(anchor.state, 'indeterminate');
  assert.deepEqual(anchor.occurrenceIds, finding.occurrenceIds);
  assert.deepEqual(anchor.locus, { space: 'capture', span: [17, 20] });
  assert.equal(input.capture.subarray(...anchor.locus.span).toString(), 'ABC');
  assert.deepEqual(report, JSON.parse(JSON.stringify(makeReport(input, comparison))));
});
