# Relay benchmarks

[Overview](../README.md) · [Engineering guide](engineering.md) · [Writer setup](../bench/writers.md) · [Review fixes and retests](../evidence/Review-fixes.md)

## How quickly did a second client see the edits?

In the [30-second local trial](../evidence/paced-100-review-final.json), 100 simulated editors each submitted one edit per second to the same document. Half used each Spring Boot server. A separate client received WebSocket notifications, fetched the changes over HTTP and merged all 3,000 edits with Yjs.

| Time from the start of the write request | Median | 95th percentile | 99th percentile |
|---|---:|---:|---:|
| Writer received confirmation | 26.32 ms | 177.16 ms | 474.05 ms |
| Second client merged the edit | 52.22 ms | 211.68 ms | 538.11 ms |

Both servers and the test clients ran on one laptop. The timer excludes typing, browser rendering and internet latency. The historical burst tests below used a different workload.

## Related experiments

The [sustained test](../evidence/Paced.html) compares 50 and 100 staggered writers with a live reader at two refresh intervals. See [the methods and raw data](../evidence/Paced.md) for all twelve trials, including slow starts and missed targets.

The [interactive comparison](../evidence/Save-latency.html) shows how long writers wait to save. The [experiment and raw samples](../evidence/Save-latency.md) compare the first batched save implementation with v1.4.0 and time a reader receiving 600 paced edits. The [later concurrency changes](../evidence/Review-fixes.md) moved merging outside the database transaction.

## Concurrent writers on one document · v1.4.0

The [later batched write experiment](../evidence/Save-latency.md) recorded 27.96 s p95 for one isolated 3,000-writer burst. An earlier batched attempt with another stack running failed. These stress tests do not establish a sustained user count.

The [experiment](../bench/writers.md) releases independent authenticated editors against one revision. Each needs its own live connection. Every writer and a fresh reader must agree on every edit exactly once. The test checks the author and sequence of every revision and retries the earliest edit after the others commit.

| Writers | Synchronized rounds | Peak overlapping requests | Save acknowledgement p95 |
|---:|---:|---:|---:|
| 10 | 3 | 10 | 272 ms |
| 50 | 3 | 50 | 672 ms |
| 100 | 3 | 100 | 1.32 s |
| 250 | 3 | 250 | 2.10 s |
| 500 | 3 | 500 | 4.79 s |
| 1,000 | 3 | 1,000 | 17.30 s |
| 1,500 | 1 | 1,476 | 11.76 s |
| 2,000 | 1 | 1,956 | 27.76 s |
| [3,000](../evidence/writers-3000-wave-warm.json) | 1 | 3,000 | 54.26 s |

In v1.4.0, 3,000 writers completed one synchronized burst after preconnecting the HTTP clients and coalescing state broadcasts at 300 ms on the stress stack. All 3,000 requests overlapped, every socket reached revision 3,001 by 58.62 seconds and the driver finished checking all editors at 88.94 seconds. The fresh reader and history audit also passed. With a 60-second request deadline, this leaves little margin.

These are local bursts of four-character markers. The [first six stages](../evidence/writers-10-50-100-250-500-1000.json) used three bursts on a growing document. The [larger stages](../evidence/writers-1500-2000-3000-wave-failed.json) used fresh documents and one burst because the document has a size limit. Timings include client and queue delays before acknowledgement. Different document sizes, machine load and configuration prevent direct scaling claims. The [interactive report](../evidence/Writers.html) separates acknowledgement, notification and verification time.

Two earlier v1.4.0 attempts with 3,000 writers failed. The [incident report](../evidence/Writer-incident.md) traces the first to proxy health checks and the second to timeouts and refused connections. [Resource samples](../evidence/writer-resources.json) cover only the Java replicas. This laptop test does not measure continuous typing, browser responsiveness, internet performance or a supported user limit.

In the 1,000-writer stage the incremental payloads totaled 93,000 encoded characters. The same clients' full local snapshots would have totaled 66,960,752. That comparison excludes headers, reads, notifications and the internal transfer of full state to the merge worker. PostgreSQL held 3,000 updates and 94 checkpoints for the 3,001 revisions. Retaining full checkpoints every 32 revisions trades space for bounded replay.

## Earlier experiment · v1.0 single writer

Each row covers 100 timed edits after three warm-ups. Values are milliseconds from the start of a versioned PUT until a designated observer receives a live signal, fetches the document, decodes Yjs and verifies content.

| Sockets | One server p50 / p95 / p99 | Two servers p50 / p95 / p99 |
|---:|---:|---:|
| 10 | 34.63 / 51.99 / 54.57 | 43.46 / 59.43 / 62.86 |
| 100 | 33.13 / 51.02 / 53.06 | 40.60 / 56.66 / 57.98 |
| 1,000 | 65.55 / 103.46 / 118.40 | 59.55 / 86.31 / 93.48 |

All 600 timed edits completed without measured errors. The two-server run had a higher p95 at smaller loads and a lower p95 at 1,000 sockets. A single run per configuration cannot establish a general scaling advantage. The two sessions share one account and only one writer issues edits. Other sockets receive notifications. Browser debounce, rendering and internet latency are excluded. [Method](../bench/README.md) · [Single replica](../evidence/load-single.json) · [Two replicas](../evidence/load-multi.json) · [k6 HTTP checks](../evidence/k6.txt)

## Measured change-to-display latency · v0.2 demo accounts

Two Chrome contexts ran on the same laptop with one writer and one reader. Each mode had one warm-up and ten changes with the same seeded pauses. The timer starts on the writer's input event and ends when the reader's editor DOM changes, including the save delay but excluding screen paint. These small sequential samples describe a local demo. They do not measure throughput or production latency.

| Save policy | Median with two-second polling | Median with WebSocket | Slowest live update |
|---|---:|---:|---:|
| [600 ms, read before every write](../evidence/initial-comparison.json) | 1324.8 ms | 1083.2 ms | 1102.5 ms |
| [180 ms, read on conflict or newer revision](../evidence/comparison.json) | 1077.2 ms | 549.4 ms | 565.9 ms |

During the second WebSocket sample the reader made ten document GETs and the writer made zero. Ticket and CSRF requests are separate. Input and data collection are in [compare.mjs](../web/compare.mjs). Run `node web/report.mjs` to regenerate the self-contained chart after measuring. The earlier capture predates the save change.
