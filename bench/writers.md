# Concurrent writer experiment

Every participating editor uses a separate invited account, Spring session, CSRF token, WebSocket and Yjs document. A session is sticky to A or B through Caddy. At least one writer must be on each server. A new viewer session verifies the result of each burst independently. These are Node protocol clients on one laptop. The experiment does not simulate browser rendering, human typing, wide-area latency or sustained independent traffic.

## Reproduce

Use an isolated Relay Compose stack. This creates many real memberships and revisions in the test database. Leave unrelated users and workloads off this stack. The driver accepts only loopback port 18800 or 18801. Run from the project root after installing dependencies and configuring the private owner password. Set the port to match the proxy. The commands below use PowerShell.

```powershell
node --test web/writers-protocol.test.mjs
docker compose -p relay-writers -f compose.yaml -f bench/compose.writers.yaml up -d --wait --wait-timeout 180 proxy prometheus
$env:WRITER_PORT='18801'
$env:WRITERS='10,50,100,250,500,1000'
$env:WRITER_ROUNDS='3'
node --max-old-space-size=2800 --env-file=.env web/writers.mjs
$env:WRITERS='1500,2000'
$env:WRITER_ROUNDS='1'
node --max-old-space-size=2800 --env-file=.env web/writers.mjs
$env:WRITERS='3000'
$env:WRITER_WARM='1'
node --max-old-space-size=2800 --env-file=.env web/writers.mjs
node bench/resource-samples.mjs evidence/writers-10-50-100-250-500-1000.json evidence/writers-1500-2000-wave.json evidence/writers-3000-wave-warm.json
node bench/writer-report.mjs evidence/writers-10-50-100-250-500-1000.json evidence/writers-1500-2000-wave.json evidence/writers-3000-wave-warm.json
docker compose -p relay-writers -f compose.yaml -f bench/compose.writers.yaml stop
```

Build the jar and worker and bootstrap secrets as in [Operations](../OPERATIONS.md) before starting. Use Compose with support for `!override`. The [stress configuration](compose.writers.yaml) raises each server's live peer limit from 1,100 to 2,100 and configures 6,500 Tomcat connections with a 3,500 accept queue. This is separate from the default demo. Stop the ramp on failure. Use a single wave above 1,000 because each serialized document is capped at 100,000 characters. Run the tests from a fresh shell to avoid accidentally inheriting test variables.

The optional `WRITER_PREPARE=1` mode skips measurements, obtains invitations, redeems them with random passwords and reuses existing memberships. Clear that variable before the measured run. In either mode, preparation uses at most twelve concurrent tasks. The private cache at `.local/writers-PORT.json` contains disposable passwords and must stay out of version control. Preserve this file with the test database for repeat runs. Authentication and registration take place outside the measured stages.

The original trials through 2,000 used a 40 ms state refresh interval and the old proxy checks. The current stress configuration coalesces updates at 300 ms and uses separate liveness checks. The 3,000-writer command also uses `WRITER_WARM=1`, which verifies each writer over a dedicated keep-alive HTTP connection before the burst. The recorded `reusedConnections` value counts actual reuse. Single-wave reports with this option include `-wave-warm`. The [incident report](../evidence/Writer-incident.md) documents the two earlier failures, including the first ramp's 3,000-writer stage. Rerunning the current configuration measures a new sample. Preserve earlier evidence before reusing a filename.

Results go to `evidence/writers-COUNTS.json`. Single-wave files include `-wave`. A failed stage stops the ramp, appends `-failed` to the filename and returns a nonzero exit code. Check dates before comparing previous runs. Preparation failures exit before creating a report.

## What actually happens

1. The owner creates a new document for each writer count. Each client reads it, joins its own socket with a one-use ticket and waits for revision one. Setup allows 24 concurrent joins.
2. Every editor inserts a unique four-character marker at the same end of a shared paragraph against the same base revision. Only after **all** deltas are ready does the driver issue the version-independent update POSTs in one burst. Each carries its own operation ID. The POSTs are not batched or serialized by the driver.
3. Each response must assign a unique contiguous revision. All sockets must announce the final revision. Intermediate notices may be combined. The driver counts the peak overlap between HTTP requests being flushed to the client transport and their response headers arriving. The PostgreSQL row lock serializes commits on a single document. Client-side overlap does not imply simultaneous database execution.
4. Every editor independently fetches the changes since its original base and applies them to its local Yjs state. For a large gap the API may return a checkpoint instead of individual updates. Each client checks that all expected words appear exactly once and in the same order across clients. Catch-up runs with 16 clients at a time to bound memory and give the driver time to process incoming sockets. Documents are released immediately after each client's last verification.
5. After newer writes, the oldest operation is retried using the original author and ID. It must return revision two without advancing the head. One client receives the first catch-up response twice after a newer wave, or twice at the same revision in single-wave mode. The driver checks that the version and text do not regress. This duplicate and delay are deliberate client-side injections. The separate browser tests cover actual interrupted responses.
6. A fresh viewer verifies the complete document after every wave. The final history check paginates through every revision and compares each author with the original authenticated writer's acknowledgement. A successful result includes all these checks.

## Reading the evidence

For the newer save queue, see [latency measurements](../evidence/Save-latency.md). The optional `WRITER_TRIAL` label adds a prefix to the output filename to keep different builds separate. The original measurements below use the original v1.4.0 server.

To regenerate the included report from the historical runs, use the following command. The chart builder checks the stage metadata, recomputes percentiles from raw acknowledgements and lists failed attempts separately.

```sh
node bench/writer-report.mjs evidence/writers-10-50-100-250-500-1000.json evidence/writers-1500-2000-3000-wave-failed.json evidence/writers-3000-wave-failed.json evidence/writers-3000-wave-warm.json
```

- `ackMs` uses nearest-rank p50, p95 and p99 over successful client POSTs from request creation to parsed acknowledgement. Durations include contention and client event-loop waits. The client timeout is 60 seconds per request.
- `maxRequestsInFlight` captures the observed peak of flushed HTTP requests awaiting headers. The writer count describes independent clients released at the barrier. A run can have fewer requests in flight than participating clients.
- `waveAckMs` starts at barrier release. `waveNotifiedMs` includes the response barrier and waiting for all sockets. The final socket wait is bounded to 20 seconds after the last POST. `allVerifiedMs` also includes the driver's batched reads, Yjs merges and exact checks on every client. It excludes the separate retry, cold-viewer and history checks. This is a conservative test completion time and cannot measure individual browser paint latency.
- `deltaBytes` counts outbound ASCII base64 Yjs content. `fullSnapshotBytes` measures what encoding each writer's whole local document at the same moment would cost. These figures exclude HTTP envelopes and retries. The latter is a calculated comparison. `websocketBytes` sums observed WS payload sizes including membership changes. `snapshotReads` and `deltaReads` describe the actual catch-up response choices.
- Failed POSTs appear separately from committed revisions. `committed` and `failedAtRead` reflect an immediate independent server read after a failure. A request timing out could still commit later. Null indicates the server read itself was unavailable. Never interpret a partial stage as a successful concurrency claim.

## Sustained peer visibility

The [paced experiment](../evidence/Paced.md) uses different traffic from the synchronized burst. Every second each writer submits one edit and catches up over HTTP. One additional live reader records the first time each marker is present after a WebSocket notification, authorized read and local merge. A second viewer opens the final version separately.

Use the same account cache and stack requirements as above. Run from a fresh PowerShell session after building the application and worker. Back up previous measurements before reusing trial names. Start with the dedicated stack stopped. The ordinary demo need not be interrupted. The refresh environment variable in the driver labels the evidence only. Check it against both running replicas.

```powershell
node --test bench/pace-summary.test.mjs web/writers-protocol.test.mjs
$env:WRITER_PORT='18801'
$files=@()
foreach ($interval in 300,40) {
    $argsCompose=@('compose','-p','relay-writers','-f','compose.yaml','-f','bench/compose.writers.yaml')
    $prefix=''
    if ($interval -eq 40) {
        $argsCompose+=@('-f','bench/compose.paced.yaml')
        $prefix='demo-'
    }
    docker @argsCompose up -d --wait --wait-timeout 180 proxy prometheus
    if ($LASTEXITCODE) {throw 'Stack startup failed'}
    foreach ($service in 'a','b') {
        $actual=docker @argsCompose exec -T $service printenv RELAY_LIVE_REFRESH_MS
        if ($actual -ne "$interval") {throw 'Unexpected refresh setting'}
    }
    $env:PACED_REFRESH_MS="$interval"
    foreach ($case in '50-r1','100-r1','100-r2','50-r2','50-r3','100-r3') {
        $count,$trial=$case.Split('-')
        node --env-file=.env web/paced.mjs $count "$prefix$trial"
        if ($LASTEXITCODE) {throw "Incomplete trial $case"}
        $files+="evidence/paced-$count-$prefix$trial.json"
    }
}
node bench/resource-samples.mjs @files
node bench/pace-report.mjs
docker @argsCompose stop
```

Zero exit from the driver confirms correctness. Use the report for the latency decision. Each trial must have both p95 times below 500 ms. The summary test exercises the strict threshold, artificial start lag, duplicate and missing receipts and inaccurate percentile metadata.
