# When a busy editor looks offline

The first 3,000-writer burst returned 2,000 successful acknowledgements and 1,000 HTTP 503 responses. A separate read found revision 2,001, counting the initial document. The test stopped and preserved the [failed stage](writers-1500-2000-3000-wave-failed.json) together with the preceding successful 1,500- and 2,000-writer stages. Peak overlap was 2,952 during that failed burst.

## Evidence

- [Prometheus](writer-resources.json) sampled 3,000 live sockets across the two Java servers. The client saw zero unexpected socket closures. This established connectivity only.
- [Caddy events](proxy-events.json) show 1,000 requests rejected because no upstream was available. Counts for the old session health check cover the proxy log window including startup. Timeout errors occurred against both servers.
- The old one-second probes used the ordinary session endpoint. Each server could be alive with all its request threads occupied waiting to save. Both could fail a health check at the same time. That explains the routing error. These observations cannot isolate all contributions to the time spent waiting.

## Change and trade-off

[Caddy](../ops/Caddyfile) and the [containers](../compose.yaml) now check Spring Boot liveness through the internal management connector on 9090. Caddy waits for three consecutive failed checks. Process liveness stays independent of Redis because the editor can recover missed notifications over HTTP. Requiring several failures can delay removing an unhealthy server. The proxy also retains passive connection failure detection.

Liveness cannot prove the service can still save. Track successful update latency, unsuccessful responses and the commit rate alongside these probes. A client timeout can happen after a commit. Retrying the same authorized operation ID is safe even if another editor saved in between.

## Second attempt

The [next burst](writers-3000-wave-failed.json) used a fresh document, the same accounts and a fresh client process. No 503s occurred, but 1,006 requests hit the 60-second deadline and 67 connections were refused. There were 1,927 acknowledgements. The first independent read found 2,922 edits. A later database query returned revision 2,932, or 2,931 edits. This is a failure even though many timed-out requests committed.

The test saw 592,390,204 bytes of WebSocket payloads, including joins. It was running on the same laptop as browser regression tests during setup and part of the burst. Repeatedly sending roster and revision frames to thousands of sockets competes with the writers. Establishing thousands of new HTTP connections in a single moment adds a separate source of pressure.

## Next configuration

The dedicated [load stack](../bench/compose.writers.yaml) increases the delay between state refreshes from 40 to 300 ms. A peer can wait longer for a hint. PostgreSQL still records every operation and the browser can still recover missed hints. The normal demo keeps the shorter interval.

With `WRITER_WARM=1`, each authenticated client opens a dedicated HTTP connection and checks its identity before the signal. Setup is limited to 32 simultaneous requests. Only after every client is ready does the driver release all the writes. No change was made to the 60-second deadline, verification of all editors, independent viewer, or history checks. Absolute timing differences across these configurations are descriptive. Isolating any individual effect would require repeated controlled trials.

## Result

The [third measured attempt](writers-3000-wave-warm.json) passed on one laptop. All 3,000 clients reused their HTTP connections and all requests overlapped. There were 1,502 writers on A and 1,498 on B. No POST failed and no socket closed unexpectedly. The p50, p95 and p99 acknowledgements took 26.55, 54.26 and 57.53 seconds respectively.

All sockets saw revision 3,001 by 58.62 seconds. Every client then read the current snapshot because the gap exceeded 64 changes. All 3,000 local Yjs checks finished by 88.94 seconds. Each editor and a fresh reader saw the same text in the same order with one copy of every marker. The retry returned revision two and every author matched the history. WebSocket payloads totaled 154,378,825 bytes including joins.

This demonstrates a synchronized burst against a single document. One successful attempt with preconnected clients establishes neither sustained throughput nor a comfortable interactive experience at that size. The next performance experiment should measure repeated fixed-rate edits and compare one busy document to several independent documents.
