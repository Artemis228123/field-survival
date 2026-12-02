# Field Survival contracts v1

The report is the default entry point of [schema.json](schema.json). Use the same schema with fragments `#/$defs/request`, `#/$defs/diagnosticEnvelope`, `#/$defs/event`, `#/$defs/trace` and `#/$defs/stageStream` for those documents. Run `node contracts/examples.mjs` to print a complete HTTP request, its expected report and a diagnostic response. Import `replayExample` from the same module for the stage stream. The example uses real descriptor sets and the reader intentionally uses the writer schema.

## Module signatures

Descriptor field references with a leading dot are absolute. Relative references search outward from the containing message through its enclosing messages and packages. Compound references bind to the nearest visible message or package prefix. Resolved field type names are returned in absolute form.

```ts
type Bytes = Uint8Array;
type Span = [start: number, end: number];
type WireLimits = { maxBytes?: number; maxRecords?: number; maxDepth?: number };
type ScanLimits = WireLimits & { baseOffset?: number; depth?: number };
type WireRecord = {
  fieldNumber: number;
  wireType: 0 | 1 | 2 | 5;
  tagSpan: Span;
  lengthSpan?: Span;
  valueSpan: Span;
  recordSpan: Span;
  value: bigint | number | Bytes;
  raw: Bytes;
};
type Field = {
  name: string; jsonName: string; number: number; kind: string;
  typeName: string | null; wireType: number; repeated: boolean;
  packable: boolean; packed: boolean; oneofIndex: number | null;
  proto3Optional: boolean; presence: 'implicit' | 'explicit' | 'repeated';
};
type Message = {
  kind: 'message'; name: string; fullName: string; file: string;
  fields: readonly Field[];
  byNumber: ReadonlyMap<number, Field>;
  byJsonName: ReadonlyMap<string, Field>;
  oneofs: readonly { name: string; index: number; synthetic: boolean; fields: readonly Field[] }[];
  height: number;
};
type DescriptorFile = {
  name: string; package: string; syntax: string;
  dependencies: readonly string[]; publicDependencies: readonly string[];
  hasEdition: boolean; hasExtensions: boolean;
};
type Schema = {
  root: Message; types: ReadonlyMap<string, Message>;
  files: ReadonlyMap<string, DescriptorFile>; diagnostics: readonly Diagnostic[];
};
type ReplayInput = {
  descriptors: readonly [Bytes, Bytes, Bytes]; root: string; capture: Bytes;
};
type StageStream = Trace & { routes: RouteOutputs };
type Comparison = {
  trace: Trace; routes: RouteOutputs; findings: Finding[];
  verdict: 'clean' | 'different' | 'indeterminate'; diagnostics: Diagnostic[];
};

const wireLimits: Readonly<Required<WireLimits>>;
const scalarWireTypes: Readonly<Record<ScalarKind, 0 | 1 | 2 | 5>>;
loadSchema(bytes: Bytes, root: string, limits?: WireLimits): Schema;
scanWire(bytes: Bytes, limits?: ScanLimits): WireRecord[];
decodeUtf8(bytes: Bytes, offset?: number): string;
decodeScalar(record: WireRecord, kind: ScalarKind): bigint | number | boolean | string | Bytes;
decodePacked(record: WireRecord, kind: ScalarKind, limits?: { maxElements?: number }):
  { value: ReturnType<typeof decodeScalar>; valueSpan: Span }[];
diagnostic(code: Diagnostic['code'], stage: Diagnostic['stage'], message: string,
  location?: { offset?: number; descriptorPath?: string }): Error & Diagnostic & { diagnostic: Diagnostic };

replay(input: ReplayInput): StageStream;
trace(events: StageStream): StageStream;
compare(trace: StageStream): Comparison;
makeReport(input: ReplayInput, comparison: Comparison): Report;
createServer(options: { analyze: (input: ReplayInput) => Report | Promise<Report>;
  demoInput?: ReplayInput }): import('node:http').Server;
```

Schema definitions supply the types `Trace`, `Diagnostic`, `Finding`, `RouteOutputs` and `Report`. `ScalarKind` is the union of scalar names in the schema's value variants and the keys of `scalarWireTypes`. The server returns a Node HTTP server for the caller to bind to loopback. Both endpoints use injected `analyze`. The default demo input is supplied by the seeded rollout.

## Parsers and supported types

- Each descriptor set is a separate namespace. Leading dots are optional on root input and present in indexed names. The index returns reachable messages, plus file metadata for all files. Fields retain declaration order. Look up canonical type references in `types` and treat all returned maps as read-only. JSON lookups accept both the proto field name and the descriptor's `json_name`, or its derived lower-camel form.
- Supported replay syntax is explicit proto3. Acyclic singular and repeated messages, scalar fields, packed and unpacked packable fields, and synthetic proto3 optional oneofs are supported. Ordinary singular messages and proto3 optional fields have explicit presence. Ordinary singular scalars have implicit presence. Proto3 packs repeated packable scalars by default and respects explicit packed options for output. Readers accept either encoding.
- Reachable maps, enums, user oneofs, extensions, groups, recursive references, well-known types, proto2 and editions produce `UNSUPPORTED_DESCRIPTOR` diagnostics with a file or symbol path. Ambiguous JSON aliases also produce this diagnostic. Reachability starts at the selected root and follows field references. Missing reachable references throw `UNRESOLVED_SYMBOL`, including references to absent imports or types outside the file's import visibility. Valid unsupported declarations outside the reachable graph are ignored.
- Scan records in wire order. Spans are absolute half-open byte ranges. For a nested scan, pass the parent value as input with `baseOffset` equal to the parent value span's start and increment `depth`. Raw record and byte values are zero-copy views of input. Default scan and descriptor limits are 8 MiB, 100,000 records and depth 64. Descriptors share one record budget across bootstrap scans. Wire scanning is one level at a time. Replay shares its record and logical occurrence budgets across nested scans and packed decoding at each stage. Packed decoding accepts a caller-supplied remaining element budget.
- Varints and fixed64 records preserve unsigned bits as bigint. Fixed32 records use number. Scalar decoding applies signed, ZigZag, boolean and floating-point interpretations. String decoding uses strict UTF-8, preserving an initial U+FEFF. Floats must be finite. JSON bytes use standard padded base64. All 64-bit scalars use canonical decimal strings in both ProtoJSON and reports, with range checked according to the scalar kind. JSON projection uses descriptor JSON names. The simulated JSON parser accepts the projector's subset of ProtoJSON. Alternate representations such as numeric 64-bit values, non-finite float strings, and null-valued fields produce `UNSUPPORTED_JSON`.
- Parser input failures throw an Error with a plain serializable `.diagnostic`. Unsupported reachable schema diagnostics are returned on `Schema.diagnostics` and make analysis indeterminate. Codes in the schema are stable. Adapters attach the schema role or replay stage when known. Pass diagnostic text to the UI as text content and use the sanitized message on stderr.

## Replay and evidence

Start both routes from the original bytes. The binary route retains unknown raw records through relay serialization. The gateway route projects known relay fields into ProtoJSON, parses it back with the relay schema and serializes reader input. An incompatible known-type interpretation produces `INCOMPATIBLE_TYPE`. For duplicate singular scalars, apply last-value semantics. For singular messages, merge contributors before forwarding. Track explicit default presence independently of value.

Assign stable occurrence IDs before branching. Paths contain field numbers from the root. `element` is the zero-based logical index within a repeated field of its containing message. Parent event IDs reference earlier events on the same route, and occurrence IDs link each event to capture-backed evidence. Packed occurrences share a record span and retain individual element value spans. A report may include nested containers and leaves where their evidence is separately represented. Original raw unknown records have `rawHex` and retain their original capture evidence. `locus.space` identifies capture bytes, stage-local binary bytes or a stage-local JSON pointer. A state-only event, such as an omission, may omit a locus and still links to the last known evidence. A schema-only absence has no field finding.

When a path crosses a repeated message, include `indices` with one entry per field number. Use zero-based indices for repeated segments and null for singular segments. If the terminal field is repeated, `element` equals the final index. For paths with only a terminal repetition, `element` alone is sufficient.

Align reader outcomes by numeric path and repeated indices, comparing presence and values. The outcome's `firstChange` records the earliest change in visibility, presence or value, and `firstLoss` marks a payload omission when one occurs. An unknown field becoming opaque at relay decode and then being omitted at JSON projection can have both. `present: null` represents an indeterminate result. `different` means the supported reader results differ. `clean` means the supported reader results agree for this capture. Unsupported or resource-limited analysis is indeterminate whenever it can produce a report, and partial evidence cannot yield a clean verdict.

## HTTP and CLI

- `POST /api/replay` consumes UTF-8 `application/json` and `#/$defs/request`. The three descriptor entries are ordered writer, relay, reader. Decode base64 strictly by decoding and re-encoding and requiring an exact match. Empty capture is valid. The UTF-8 body limit is 10 MiB, each decoded descriptor is at most 2 MiB, the capture is at most 1 MiB and the root at most 512 characters. Enforce body size while reading and also check decoded sizes. Exported `requestLimits` in the examples mirror these constants. The analysis limits are depth 64, 100,000 scanned records and logical occurrences per stage, and 1,000,000 total events.
- `GET /api/demo` applies the same analysis function to the seeded inputs. Both endpoints return HTTP 200 with the versioned report, including indeterminate reports. Malformed requests or parser failures return 400 with `#/$defs/diagnosticEnvelope`, transport input size violations return 413 with `LIMIT_EXCEEDED` and unexpected server failures return 500 with `INTERNAL_ERROR`. Responses use `application/json`. Bind to loopback and reject nonlocal origins.
- The CLI report uses the same JSON format. Exit codes are 0 for clean, 1 for different, 2 for invalid input or execution failure and 3 for indeterminate. Machine-readable report output goes to stdout or the requested file and diagnostics go to stderr.
