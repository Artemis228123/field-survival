# Foundation fixture generation

Run from the repository root with Google Protocol Buffers 'protoc' (fixtures generated with libprotoc 3.21.7).

```sh
protoc -Itests/foundation/fixtures --include_imports --descriptor_set_out=tests/foundation/fixtures/writer.pb shipment.proto
protoc -Itests/foundation/fixtures/relay -Itests/foundation/fixtures --include_imports --descriptor_set_out=tests/foundation/fixtures/relay.pb shipment.proto
protoc -Itests/foundation/fixtures --include_imports --descriptor_set_out=tests/foundation/fixtures/transit.pb transit.proto
protoc -Itests/foundation/fixtures --descriptor_set_out=tests/foundation/fixtures/missing-import.pb shipment.proto
```

The writer and relay bytes are also embedded in the self-contained contract example. The reader uses the writer descriptor in this example. The transit set exercises a public re-export, and the missing-import set omits the imported descriptor.
