# Shipment rollout fixture

The v2 writer sends `rollout.Shipment`, the v1 relay forwards it, and the v3 reader decodes the result. Each version has its own source and compiler-produced `FileDescriptorSet`. The writer and reader declare `delivery.handoff_code` at field 7. The relay reserves 7. The reader also declares `delivery.receiving_dock` at field 8, which is absent from both captures.

- `capture.bin` ships with the demo. The handoff record is at bytes `[12, 20)`, and its value `RB-482` is at `[14, 20)`.
- `merge.bin` splits delivery and packed checkpoints across multiple records and appends root field 20, which is unknown to all three versions.
- Both captures encode shipment ID 150, station `DEN`, explicitly present `signed_for = false` and packed checkpoints 1, 127 and 128.

Regenerate from the repository root in a Python 3.12 environment.

```sh
python -m pip install protobuf==6.33.0 grpcio-tools==1.76.0
python fixtures/demo/generate.py
```

The compiler wrapper ships Google's libprotoc 31.1. The recipe writes the fixed wire examples, compiles each schema in its own include directory, and loads each descriptor set into a separate pool in Google's Python Protobuf runtime 6.33.0. It parses and serializes the binary relay output, converts a relay message to ProtoJSON and back for the gateway, then snapshots final reader values and explicit presence. `oracle.json` holds the resulting payloads, hashes and snapshots. The integration tests consume those files offline and assert stage and capture offsets directly against the wire examples. Python and the compiler are needed only when regenerating the fixture.
