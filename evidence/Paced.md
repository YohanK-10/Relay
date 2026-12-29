# Relay · Sustained writes and peer visibility

Three 30-second trials per configuration. Each HTTP writer submits one edit per second on a fixed staggered schedule. The reader watches a WebSocket on one replica, fetches changes over HTTP and merges them into a local Yjs document. All 27,000 measured edits passed the final content checks. This is a local protocol test. It excludes browser debounce, rendering and external network latency.

## Results in milliseconds

The goal is p95 below 500 ms from POST start to the reader seeing the edit. The scheduling check requires p95 below 500 ms from the intended start as well. A trial must satisfy both. Every trial must pass to call a configuration consistent. The pooled columns combine raw edit samples, so a good pooled p95 can coexist with a missed trial.

| Refresh | Writers | Edits | Save p95 | Peer p50 | Peer p95 | Peer p99 | Scheduled to peer p95 | Peer ≥500 ms | Trials passed |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 40 | 50 | 4500 | 38.53 | 41.65 | 68.4 | 106.7 | 72.39 | 5 | 3/3 |
| 40 | 100 | 9000 | 119.8 | 66.75 | 152.44 | 193.97 | 157.75 | 0 | 3/3 |
| 300 | 50 | 4500 | 343.99 | 230.99 | 525.85 | 1118.59 | 640.23 | 260 | 2/3 |
| 300 | 100 | 9000 | 707.39 | 346.68 | 978.85 | 1307.99 | 1750.44 | 2604 | 1/3 |

## Individual trials and raw measurements

Each trial number links to its samples. The 40 ms refresh is the ordinary demo setting. The 300 ms interval reduces frequent broadcasts during very large bursts. Each series starts after the application servers start. Run order was 50, 100, 100, 50, 50, 100. No warm-up edits were discarded. The 300 ms series ran first. JIT compilation, driver scheduling, machine load and document growth can affect the measurements. The experiment cannot isolate their individual contributions.

| Refresh | Writers | Trial | Writers A/B | Reader | Elapsed | Start lag p95 | Save p95 | Peer p95 | Scheduled p95 | Heap MiB | CPU sum | Goal |
|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---|
| 40 | 50 | [1](paced-50-demo-r1.json) | 20/30 | b | 30047.58 | 8.13 | 60.48 | 91.24 | 93.8 | 105 | 1.454 | Pass |
| 40 | 50 | [2](paced-50-demo-r2.json) | 22/28 | a | 30036.15 | 9.32 | 22.55 | 58.36 | 63.16 | 119 | 0.945 | Pass |
| 40 | 50 | [3](paced-50-demo-r3.json) | 25/25 | a | 30037.49 | 10.9 | 21.46 | 55.52 | 61.12 | 120 | 0.708 | Pass |
| 40 | 100 | [1](paced-100-demo-r1.json) | 48/52 | a | 30102.71 | 7.74 | 113.88 | 146.05 | 150.52 | 114 | 1.789 | Pass |
| 40 | 100 | [2](paced-100-demo-r2.json) | 46/54 | b | 30055.07 | 8.42 | 135.3 | 168.38 | 173.53 | 116 | 1.625 | Pass |
| 40 | 100 | [3](paced-100-demo-r3.json) | 53/47 | b | 30091.17 | 7.22 | 95.59 | 127.04 | 129.63 | 111 | 1.2 | Pass |
| 300 | 50 | [1](paced-50-r1.json) | 30/20 | a | 30258.8 | 490.38 | 583.33 | 817.19 | 1478.47 | 110 | 1.778 | Miss |
| 300 | 50 | [2](paced-50-r2.json) | 25/25 | a | 30188.39 | 9.85 | 79.73 | 321.09 | 324.76 | 135 | 1.43 | Pass |
| 300 | 50 | [3](paced-50-r3.json) | 24/26 | b | 30210.4 | 10.26 | 84.88 | 326.53 | 331.34 | 137 | 0.763 | Pass |
| 300 | 100 | [1](paced-100-r1.json) | 49/51 | a | 30497.04 | 115.85 | 545.71 | 778.19 | 852.37 | 117 | 1.992 | Miss |
| 300 | 100 | [2](paced-100-r2.json) | 51/49 | b | 30316.52 | 20.36 | 210.15 | 430.25 | 443.6 | 125 | 1.815 | Pass |
| 300 | 100 | [3](paced-100-r3.json) | 50/50 | b | 31066.07 | 1264.13 | 893.43 | 1172.45 | 2234.06 | 119 | 1.648 | Miss |

[Prometheus samples](paced-resources.json) use five-second steps. The heap and CPU columns show maxima of the two Java processes' combined heap and combined process CPU ratios for samples with both replicas up. These exclude the worker, database, proxy and driver. Hardware was AMD Ryzen 7 5800H with Radeon Graphics, 13.86 GiB RAM and Node v26.15.1.

## Correctness and scope

The [driver](../web/paced.mjs) allocates separate signed-in writer accounts, sessions and Yjs documents. Each writer updates the same paragraph, waits for its own receipt and reads back the new changes before its next scheduled edit. If the driver is late, start lag records the delay. Marker numbers and schedules are deterministic. Account IDs, operation IDs, Yjs IDs and replica routing can vary.

Every trial requires all contiguous revision receipts, every expected marker exactly once and identical text and version on the live reader, all writers and a fresh viewer. There is one live observer, so this measures that reader's experience. Writers use HTTP for their own reads. It does not measure every pair of peers, a browser session per user or an extended soak test.

See the [reproduction commands](../bench/writers.md) and [interactive chart](Paced.html).
