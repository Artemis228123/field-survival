# CLI and local HTTP service

```sh
node cli.mjs demo
node cli.mjs serve --port 8080
node cli.mjs replay --writer writer.pb --relay relay.pb --reader reader.pb --root example.Shipment --capture capture.bin --output report.json
```

Omit `--output` or use `--output -` to write the report to stdout. Diagnostics go to stderr. The descriptor files are binary Protobuf FileDescriptorSets and the capture is the raw serialized message. An empty capture is valid.

| Replay exit code | Meaning |
| --- | --- |
| 0 | Clean. Both reader outcomes agree for this capture. |
| 1 | Changed. The JSON report verdict is `different`. |
| 2 | Invalid input or execution failure. |
| 3 | Indeterminate. The report describes the analysis limits or unsupported semantics. |

Both server commands bind to IPv4 loopback. Port 0 is the default and selects an available port. The commands print the listening URL. Demo also tries to open the browser. Use `demo --no-open` to print the URL without launching a browser.

The server serves `src/ui/index.html` at the printed URL. `GET /api/demo` loads `fixtures/demo/writer.pb`, `relay.pb`, `reader.pb`, and `capture.bin`. The file `fixtures/demo/root.txt` contains the fully qualified message name on one line. `POST /api/replay` accepts an ordered `descriptors` array, `root`, and `capture` as described in the [transport contract](../../contracts/README.md#http-and-cli).

An isolated checkout without the workbench serves a page linking to the demo report. If the seeded fixture is absent, the demo uses the published contract example. With the replay engine modules absent, replay serves the published report for the exact example input. Other inputs receive descriptor and top-level wire validation and return an indeterminate report with an engine availability diagnostic if validation succeeds.

```sh
node --test tests/cli/commands.test.mjs tests/cli/server.test.mjs
```
