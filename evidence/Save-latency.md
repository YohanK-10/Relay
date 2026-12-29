# Relay · Save latency

Each client inserts one four-character marker at the same position in its own copy of the document. All clients submit against the same revision. Each request carries a separate authenticated identity and operation ID. The driver requires all writers and a new reader to agree on the content, the order and exactly one occurrence of every marker. It also checks the author of every revision and retries the oldest request.

## Acknowledgement time in milliseconds

| Writers | Rounds | Peak overlapping requests before / after | Prior p95 | Batched p95 | p95 reduction | Batched p50 | Batched p99 |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 | 3 | 10 / 10 | 936.45 | 803.67 | 14.2% | 84.11 | 803.69 |
| 100 | 3 | 100 / 100 | 1580.58 | 308.25 | 80.5% | 192.66 | 310.1 |
| 500 | 3 | 500 / 500 | 8839.46 | 2136.66 | 75.8% | 1100.25 | 2317.92 |
| 1000 | 3 | 1000 / 1000 | 27026.69 | 11402.09 | 57.8% | 4399.27 | 12198.83 |
| 3000 | 1 | 3000 / 3000 | 54262.61 | 27958.39 | 48.5% | 11231.51 | 30344.27 |

The timer starts when the driver begins a POST and ends when it parses the acknowledgement. It includes client scheduling, network, contention and commit. Per-stage percentiles use nearest rank over all individual requests across all rounds. Large bursts share a queue, so individual timings are correlated.

The first four rows compare [a fresh run of the previous code](writers-before-10-100-500-1000-warm.json) and [the new code](writers-after-10-100-500-1000-warm.json). Each runs three rounds per level with preconnected clients, a 300 ms live refresh interval, the same dedicated database and a fresh document at each level. The 3,000 row compares the [earlier successful 1.4 run](writers-3000-wave-warm.json) with [one new burst](writers-batched-3000-wave-warm.json) under the same stress settings. Earlier [failed attempts](Writer-incident.md) remain available. The measurements share one laptop and background load varied. These are observed samples, with no production capacity or statistical significance claim.

The [first batched attempt at 3,000](writers-batched-3000-wave-warm-failed.json) with the separate demo replicas also active failed. Only 1,448 requests were acknowledged. There were 1,261 timeouts, 183 HTTP 502s, 107 HTTP 503s and one HTTP 403. The independent read saw 2,152 commits. A later database read saw 2,611. Free host memory fell below 100 MiB. The exact causes of the individual errors were not isolated. A timeout does not establish that the database rejected the operation.

The comparison uses successful isolated runs with the other demo replicas paused. All 3,000 writers were acknowledged by 30847.45 ms. All live sockets had reached the final revision by 31172.33 ms. The driver finished checking each editor's local Yjs state at 73610.45 ms, including the read batches of 16. The cold reader and history audit follow separately. Neither timing measures browser paint.

For the 1,000-writer stage, grouping the 3,000 new revision rows by their PostgreSQL transaction identifier (xmin) showed 3,000 transactions before and 104 after. The largest group contained 32 edits.

## A paced reader check

The [paced sample](paced.json) schedules 20 HTTP writers at one edit per second each, staggered 50 ms apart for 30 seconds. Each writer fetches the latest changes after each save. One additional viewer watches a WebSocket and reads the changes over HTTP. Its timer ends when the marker appears in its local Yjs text. The check verifies all 600 markers and identical final text across the 20 writers and reader.

- Scheduling lag p95 was 13.55 ms.
- POST to acknowledgement p95 was 44 ms.
- POST to the observer seeing the text p95 was 319.34 ms.

This sample uses the stress stack's 300 ms refresh. The ordinary demo uses 40 ms. Continuous typing by thousands of people, rendering, browser debounce and internet latency remain unmeasured.

## Reproduction

Use the [writer setup](../bench/writers.md) with Node v26.15.1 on the same laptop for comparable runs. The measured host was AMD Ryzen 7 5800H with Radeon Graphics with 13.86 GiB RAM. Keep the 60-second timeout, fresh documents and separate database. Use the same current driver for both builds, switching only the worker bundle and server jar between runs. The original implementation is the local v1.4.0 snapshot. Unset the preparation flag before measuring. Identities, operation IDs, server assignment and Yjs client IDs are generated at runtime. Marker text and release order are deterministic.

In PowerShell from the project root, choose the trial label for each build. Use a separate output directory or back up historical results before rerunning.

```powershell
$env:WRITER_PORT='18801'
$env:WRITER_WARM='1'
$env:WRITERS='10,100,500,1000'
$env:WRITER_ROUNDS='3'
$env:WRITER_TRIAL='after'  # use 'before' with the original build
node --max-old-space-size=2800 --env-file=.env web/writers.mjs
$env:WRITERS='3000'
$env:WRITER_ROUNDS='1'
$env:WRITER_TRIAL='batched'
node --max-old-space-size=2800 --env-file=.env web/writers.mjs
node --env-file=.env web/paced.mjs
node bench/save-latency.mjs
```
