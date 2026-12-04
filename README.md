# Field Survival

The relay could decode the message. The downstream reader still lost field 7.

During a rolling Protocol Buffers deployment, a `v2` writer starts sending a new nested field before an intermediate `v1` relay has updated its descriptor. In the bundled capture (`fixtures/demo/capture.bin`, 26 bytes), standard proto3 binary forwarding in the modeled `v1` relay preserves the unknown wire record so a downstream `v3` reader (which knows field `2.7`) recovers `"RB-482"`. Serializing the relay's decoded message through a ProtoJSON gateway omits unknown fields—the `v3` reader receives nothing and no error is thrown.

*(Production behavior depends on how a real relay forwards or rebuilds messages; a relay that reconstructs a message from known fields alone can drop unknown fields on a binary route too.)*

| Stage | Binary Route (`v2 -> v1 -> v3`) | ProtoJSON Gateway (`v2 -> v1 -> JSON -> v3`) |
| --- | --- | --- |
| **Capture** (`v2` writer) | Known · `"RB-482"` (wire record `[12, 20)`, value `[14, 20)`) | Known · `"RB-482"` (wire record `[12, 20)`, value `[14, 20)`) |
| **Relay decode** (`v1` relay) | Opaque (unknown record preserved) | Opaque (unknown record preserved) |
| **JSON projection** | — | **First loss** (unknown field dropped) |
| **Reader decode** (`v3` reader) | **Known · `"RB-482"`** | **Absent** |

**Field Survival** replays a serialized wire capture through three compiled `FileDescriptorSet` binaries (writer, relay, reader), compares both forwarding routes stage by stage, and reports the source wire span for each drop it can trace.

![Field 2.7 survives the binary relay and disappears at JSON projection, pointing to wire record bytes 12 to 20](docs/images/demo.gif)

*Switch to ProtoJSON and field `2.7` disappears at projection. Wire bytes `[12, 20)` (`3a 06 52 42 2d 34 38 32`) are the tag/length prefix (`3a 06`) plus the six-byte ASCII value `"RB-482"` at `[14, 20)`.*

## Run the Replay Locally

```sh
# Requires Node.js 24+ (zero npm install needed for precompiled fixtures).
# Open the interactive stage-matrix workbench shown above:
node cli.mjs demo

# Replay the bundled rollout.Shipment capture via CLI (exit 1 is expected: reader outcomes differ):
node cli.mjs replay \
  --writer fixtures/demo/writer.pb \
  --relay fixtures/demo/relay.pb \
  --reader fixtures/demo/reader.pb \
  --root rollout.Shipment \
  --capture fixtures/demo/capture.bin
```

If installed globally (`npm install -g`), invoke `field-survival` directly. Exit codes: `0` matching reader outcomes, `1` differing reader outcomes, `2` invalid input or error, `3` indeterminate replay (hit an unsupported proto3 feature).

### Testing Your Own Schemas

Precompiled fixtures need only Node.js. To compile your own schema versions into `FileDescriptorSet` files, run `protoc` against each schema tree (example paths):

```sh
protoc -I schemas/v2 --include_imports --descriptor_set_out=writer.pb schemas/v2/shipment.proto
protoc -I schemas/v1 --include_imports --descriptor_set_out=relay.pb  schemas/v1/shipment.proto
protoc -I schemas/v3 --include_imports --descriptor_set_out=reader.pb schemas/v3/shipment.proto
```

Then pass `writer.pb`, `relay.pb`, `reader.pb`, the root message name, and one raw serialized capture to `cli.mjs replay` (or drop the `.pb` files and capture/hex into the browser workbench).

**Supported proto3 subset:** Handles scalar fields, strings/bytes, nested messages, repeated/packed fields, `proto3 optional`, and unknown wire preservation. Any reachable `map`, `enum`, non-synthetic `oneof` (`proto3 optional` is supported), or recursive message reference returns an `indeterminate` verdict (`exit 3`) instead of approximating.

## Where It Fits Next to Other Protobuf Tools

| Tool | Input | Question It Answers |
| --- | --- | --- |
| [`buf breaking`](https://buf.build/docs/breaking/usage/) | Current `.proto` + baseline | Did a schema edit violate configured compatibility rules? |
| [`protoscope`](https://github.com/protocolbuffers/protoscope) | Raw wire bytes | What wire tags and bytes sit inside this single payload? |
| **Field Survival** | 3 `FileDescriptorSet`s + 1 capture | Do binary and ProtoJSON forwarding deliver the same decoded fields to the reader, and which bytes dropped? |

## Source Checkout Verification & Limits

```sh
npm test            # 57 tests across wire parser, descriptors, replay, provenance, UI, and Google oracle checks
npm run benchmark   # Read-only benchmark alternating the 26-byte and 33-byte captures (480 timed replays)
```

On Node.js v24.19.0 (Windows x64, 20 measured batches × 24 replays across the 26-byte 8-field `capture.bin` and 33-byte `merge.bin`), full two-route replay + report construction measured `p50: 0.56 ms` / `p95: 1.11 ms` per replay (~13,645 traced field occurrences/s across 216 occurrences per batch; see [`docs/verification.md`](docs/verification.md)).

- Models standard ProtoJSON projection; custom Envoy/API-gateway transforms are outside its scope.
- Exported JSON reports include the raw capture bytes—treat them as sensitive when testing production payloads.

## License

[MIT](LICENSE)
