import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const requestLimits = Object.freeze({
  maxBodyBytes: 10 * 1024 * 1024,
  maxDescriptorBytes: 2 * 1024 * 1024,
  maxCaptureBytes: 1024 * 1024,
  maxRootLength: 512,
  maxRecords: 100_000,
  maxDepth: 64,
  maxEvents: 1_000_000,
});

export const routeStages = Object.freeze({
  binary: Object.freeze(['capture', 'relay-decode', 'relay-binary', 'reader-decode']),
  gateway: Object.freeze(['capture', 'relay-decode', 'json-projection', 'json-parse', 'gateway-binary', 'reader-decode']),
});

const writer = 'CrUBCg5kZWxpdmVyeS5wcm90bxIKZm91bmRhdGlvbiKOAQoIRGVsaXZlcnkSNgoHZGV0YWlscxgBIAEoCzIcLmZvdW5kYXRpb24uRGVsaXZlcnkuRGV0YWlsc1IHZGV0YWlscxpKCgdEZXRhaWxzEi4KDGhhbmRvZmZfY29kZRgHIAEoCUgAUhNoYW5kb2ZmQ29kZU92ZXJyaWRliAEBQg8KDV9oYW5kb2ZmX2NvZGViBnByb3RvMwryAgoOc2hpcG1lbnQucHJvdG8SCmZvdW5kYXRpb24aDmRlbGl2ZXJ5LnByb3RvIp8BCghTaGlwbWVudBIfCgtzaGlwbWVudF9pZBgBIAEoBFIKc2hpcG1lbnRJZBIwCghkZWxpdmVyeRgCIAEoCzIULmZvdW5kYXRpb24uRGVsaXZlcnlSCGRlbGl2ZXJ5EiAKC2NoZWNrcG9pbnRzGAMgAygRUgtjaGVja3BvaW50cxIeCgh1bnBhY2tlZBgEIAMoBkICEABSCHVucGFja2VkIpkBCgtVbnJlYWNoYWJsZRJKCgt1bnN1cHBvcnRlZBgBIAMoCzIoLmZvdW5kYXRpb24uVW5yZWFjaGFibGUuVW5zdXBwb3J0ZWRFbnRyeVILdW5zdXBwb3J0ZWQaPgoQVW5zdXBwb3J0ZWRFbnRyeRIQCgNrZXkYASABKAlSA2tleRIUCgV2YWx1ZRgCIAEoBVIFdmFsdWU6AjgBYgZwcm90bzM=';
const relay = 'CnMKDmRlbGl2ZXJ5LnByb3RvEgpmb3VuZGF0aW9uIk0KCERlbGl2ZXJ5EjYKB2RldGFpbHMYASABKAsyHC5mb3VuZGF0aW9uLkRlbGl2ZXJ5LkRldGFpbHNSB2RldGFpbHMaCQoHRGV0YWlsc2IGcHJvdG8zCvICCg5zaGlwbWVudC5wcm90bxIKZm91bmRhdGlvbhoOZGVsaXZlcnkucHJvdG8inwEKCFNoaXBtZW50Eh8KC3NoaXBtZW50X2lkGAEgASgEUgpzaGlwbWVudElkEjAKCGRlbGl2ZXJ5GAIgASgLMhQuZm91bmRhdGlvbi5EZWxpdmVyeVIIZGVsaXZlcnkSIAoLY2hlY2twb2ludHMYAyADKBFSC2NoZWNrcG9pbnRzEh4KCHVucGFja2VkGAQgAygGQgIQAFIIdW5wYWNrZWQimQEKC1VucmVhY2hhYmxlEkoKC3Vuc3VwcG9ydGVkGAEgAygLMiguZm91bmRhdGlvbi5VbnJlYWNoYWJsZS5VbnN1cHBvcnRlZEVudHJ5Ugt1bnN1cHBvcnRlZBo+ChBVbnN1cHBvcnRlZEVudHJ5EhAKA2tleRgBIAEoCVIDa2V5EhQKBXZhbHVlGAIgASgFUgV2YWx1ZToCOAFiBnByb3RvMw==';
const captureHex = '08ffffffffffffffffff0112070a053a03414243';
const gatewayHex = '08ffffffffffffffffff0112020a00';
const root = '.foundation.Shipment';
const quantity = { kind: 'uint64', data: '18446744073709551615' };
const code = { kind: 'string', data: 'ABC' };

export const request = {
  descriptors: [writer, relay, writer],
  root,
  capture: Buffer.from(captureHex, 'hex').toString('base64'),
};

export const diagnosticExample = {
  diagnostics: [{ code: 'TRUNCATED_LENGTH', stage: 'capture', message: 'Length exceeds remaining bytes', offset: 1 }],
};

const occurrences = [
  { id: 'o1', path: [1], recordSpan: [0, 11], valueSpan: [1, 11] },
  { id: 'o2', path: [2, 1, 7], recordSpan: [15, 20], valueSpan: [17, 20] },
];

const events = [];
const location = (space, span) => ({ space, span });
function chain(route, occurrence, steps) {
  const ids = [];
  for (const [stage, state, properties] of steps) {
    const id = 'e' + (events.length + 1);
    events.push({
      id, route, stage, path: occurrence.path, state,
      parentEventIds: ids.length ? [ids.at(-1)] : [],
      occurrenceIds: [occurrence.id],
      ...properties,
    });
    ids.push(id);
  }
  return ids;
}

const captureQuantity = { locus: location('capture', [1, 11]), value: quantity };
const captureCode = { locus: location('capture', [17, 20]), value: code };
const retainedCode = { locus: location('capture', [15, 20]), rawHex: '3a03414243' };
const binaryQuantity = { locus: location('binary', [1, 11]), value: quantity };
const jsonQuantity = { locus: { space: 'json', pointer: '/shipmentId' }, value: quantity };
const binaryQuantityIds = chain('binary', occurrences[0], [
  ['capture', 'known', captureQuantity],
  ['relay-decode', 'known', captureQuantity],
  ['relay-binary', 'known', binaryQuantity],
  ['reader-decode', 'known', binaryQuantity],
]);
const binaryCodeIds = chain('binary', occurrences[1], [
  ['capture', 'known', captureCode],
  ['relay-decode', 'unknown', retainedCode],
  ['relay-binary', 'unknown', { ...retainedCode, locus: location('binary', [15, 20]) }],
  ['reader-decode', 'known', { ...captureCode, locus: location('binary', [17, 20]) }],
]);
const gatewayQuantityIds = chain('gateway', occurrences[0], [
  ['capture', 'known', captureQuantity],
  ['relay-decode', 'known', captureQuantity],
  ['json-projection', 'known', jsonQuantity],
  ['json-parse', 'known', jsonQuantity],
  ['gateway-binary', 'known', binaryQuantity],
  ['reader-decode', 'known', binaryQuantity],
]);
const gatewayCodeIds = chain('gateway', occurrences[1], [
  ['capture', 'known', captureCode],
  ['relay-decode', 'unknown', retainedCode],
  ['json-projection', 'absent'],
  ['json-parse', 'absent'],
  ['gateway-binary', 'absent'],
  ['reader-decode', 'absent'],
]);

export const traceExample = { occurrences, events, diagnostics: [] };

const hash = (base64) => createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex');

export const report = {
  reportVersion: 1, root, verdict: 'different',
  input: {
    captureHex,
    captureSha256: hash(request.capture),
    descriptorSha256: { writer: hash(writer), relay: hash(relay), reader: hash(writer) },
  },
  routeStages,
  routes: {
    binary: { status: 'complete', captureHex },
    gateway: {
      status: 'complete', captureHex: gatewayHex,
      json: { shipmentId: quantity.data, delivery: { details: {} } },
    },
  },
  trace: traceExample,
  findings: [
    {
      path: [1], fieldNames: ['shipment_id'], occurrenceIds: ['o1'],
      binary: { present: true, value: quantity, eventIds: binaryQuantityIds, firstChange: null },
      gateway: { present: true, value: quantity, eventIds: gatewayQuantityIds, firstChange: null },
    },
    {
      path: [2, 1, 7], fieldNames: ['delivery', 'details', 'handoff_code'], occurrenceIds: ['o2'],
      binary: { present: true, value: code, eventIds: binaryCodeIds, firstChange: 'relay-decode' },
      gateway: { present: false, eventIds: gatewayCodeIds, firstChange: 'relay-decode', firstLoss: 'json-projection' },
    },
  ],
  diagnostics: [],
};

export const replayExample = { ...traceExample, routes: report.routes };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(JSON.stringify({ request, report, diagnostic: diagnosticExample }, null, 2) + '\n');
}
