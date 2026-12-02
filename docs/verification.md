# Rollout verification

The binary reader receives `delivery.handoff_code = "RB-482"`. The gateway reader sees the field absent. The first visibility change occurs at relay decode, when the v1 schema treats the record as opaque. The first loss occurs at JSON projection, when the record is omitted from the output. In the demo the evidence points to record bytes `[12, 20)` and value bytes `[14, 20)`. The reader-only dock declaration has no capture occurrence. The alternate capture exercises nested merge, mixed one- and two-byte packed elements across records, explicit false presence and an unknown record retained by binary forwarding. Both captures match the [Google runtime oracle](../fixtures/demo/oracle.json).

```sh
npm test
node --test tests/integration/rollout.test.mjs tests/integration/entrypoints.test.mjs tests/integration/benchmark.test.mjs
```

All 57 tests pass across the CLI, wire parser, descriptor loader, replay engine, provenance checks, HTTP workbench, and benchmark integration suites. Direct CLI checks verify exit `1` and JSON export for the merge capture, exit `2` for truncated lengths, and escaped output for options containing bidi control characters (`U+202E`). HTTP `POST` returns the same merge report as CLI export and HTTP `400` (`TRUNCATED_LENGTH`) for outer and nested malformed lengths.

## Benchmark

```sh
node --permission --allow-fs-read=. benchmark.mjs
```

Windows x64 build 10.0.26200, Intel Core i7-13700KF, Node v24.19.0. Corpus SHA-256 `aa5a307971abd4268858940dd2e2b419b45553b4560616ae14f7baff20d5bff5` covers writer, relay and reader descriptor bytes followed by `capture.bin` and `merge.bin`, in order. The root is `rollout.Shipment`.

Each batch alternates the two captures 12 times for 24 reports and 216 original occurrences. The benchmark runs 30 warmup batches and 20 measured batches. Throughput divides the measured occurrence count by the sum of the measured batch wall times. The p50 and p95 use nearest-rank percentiles across 480 individually timed replays. Each replay includes both routes and report construction, which validates provenance and compares reader outcomes against the original capture. File reads, occurrence-count validation and report checksums run outside the measured intervals. Peak RSS is the process high-water mark, including warmup and checksum work.

Three direct runs produced the following JSON lines. The first run supplies the README table.

```jsonl
{"tracedFieldsPerSecond":13644.598634024076,"p50Ms":0.5638999999999896,"p95Ms":1.108199999999897,"peakRssBytes":257204224}
{"tracedFieldsPerSecond":14298.665358603574,"p50Ms":0.514699999999948,"p95Ms":1.0463000000000875,"peakRssBytes":257732608}
{"tracedFieldsPerSecond":14100.9839353235,"p50Ms":0.5237999999999374,"p95Ms":1.0890999999999167,"peakRssBytes":256557056}
```

## Workbench audit

Run `node cli.mjs demo --no-open`, then run `node docs/floorp-audit.mjs <printed-url>` against the configured Floorp BiDi session. The [raw Floorp measurements](floorp-audit.json) cover four viewport and theme combinations. Navigation timing starts with the server already listening and ends when the first loss is selected.

| Viewport | Theme | Selected loss | Text contrast minimum | Focused loss cell fully visible |
| --- | --- | ---: | ---: | --- |
| 1440 × 900 | Light | 130 ms | 5.63:1 | Yes |
| 1440 × 900 | Dark | 80 ms | 7.37:1 | Yes |
| 390 × 844 | Light | 79 ms | 5.63:1 | No |
| 390 × 844 | Dark | 67 ms | 7.37:1 | No |

Tab reached the selected loss in all four runs. Left Arrow showed the opaque relay stage, and Right Arrow then Enter restored the loss and its original bytes in the inspector. Page width matched the viewport with no SVG text outside the drawing or panel overflow. The desktop matrix fit its panel. The mobile drawing was 753 px wide inside a 365 px scrolling panel. The focused loss cell was clipped inside that panel after keyboard navigation in both mobile themes.

Sampled text and status colors met the WCAG AA 4.5:1 threshold. The sampled focus strokes met 3:1 against the surface and loss fill. Form controls using the shared line color as their boundary measured 1.55:1 in light mode and 2.16:1 in dark mode against the surface, below the 3:1 threshold where a border is needed to identify the control. [WCAG text contrast](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html), [WCAG non-text contrast](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html).

Live desktop (`1440 × 860`), mobile (`390 × 844`), and interactive demo captures are checked in under [`docs/images/`](images/) (`desktop.png`, `mobile.png`, `demo.gif`) with zero horizontal page overflow at both viewports.
