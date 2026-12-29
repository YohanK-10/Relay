# Relay fan-out experiment

Use the local Compose stack, an isolated database and Node 22.9+ with the project's dev dependencies. The benchmark uses the same private `RELAY_OWNER_PASSWORD` environment variable as the stack. It creates a new synthetic document per stage. Leave other load generators and demonstrations stopped.

Run from the Relay root in PowerShell. Start with both application replicas healthy and the proxy listening on loopback port 18800.

```powershell
node --test web/load-protocol.test.mjs
$env:LOAD_MODE='multi'
node --env-file=.env web/load.mjs
if ($LASTEXITCODE) { throw 'Multi-replica run failed' }
docker compose stop b
try {
    Start-Sleep -Seconds 3
    $env:LOAD_MODE='single'
    node --env-file=.env web/load.mjs
    if ($LASTEXITCODE) { throw 'Single-replica run failed' }
} finally {
    docker compose start b
}
node bench/report.mjs
```

Allow the proxy to detect the replica stop before running single mode. Check each command's exit code. The loader itself never stops or starts a service. Set `LOAD_COUNTS=10` and `LOAD_SAMPLES=4` for a quick trial, then unset both before a full run. Each mode writes raw results to `evidence/load-MODE.json`. Trial files have a `-trial` suffix. Failed runs have a `-failed` suffix, return a nonzero exit status and stop ramping. Check timestamps before comparing files.

## What the numbers mean

The [interactive report](../evidence/Results.html) embeds the recorded samples. The generator verifies stage sizes, observed errors, quantiles and equal pacing across configurations. The recorded two-server run took 49.9 seconds and the single-server run took 43.3 seconds. The host was also running development checks during these measurements. Use an otherwise idle machine and repeat in reverse order for a more controlled comparison.

- The writer signs into replica A. A separate observer session joins B for multi mode or A for single mode. All sockets share these **two sessions for one owner**. Every connection obtains its own one-use ticket. At most 24 handshakes run at once. A connection counts only after its initial revision arrives.
- Each stage holds 10, 100 or 1,000 subscriptions on one document. The idle phase waits at least three seconds with no writes. The active phase performs three warm-up writes and 100 measured edits paced with seeded delays of 20–60 ms. Only one write is outstanding at a time. This measures fan-out and convergence under a closed-loop workload. It cannot establish throughput for independent writers.
- A Yjs writer appends a marker to a real paragraph and encodes a snapshot before each versioned PUT. Timings start at the PUT, after fetching CSRF protection. `putMs` ends at the response. `observerHintMs` ends at the first matching WebSocket hint for the designated observer. `peerMs` includes the observer's subsequent authenticated GET, Yjs decoding and content verification. `allHintsMs` waits for every socket to receive that revision. Only the observer fetches content. No browser debounce or paint is included.
- Percentiles use nearest rank. At 100 samples p99 is the second-largest observation. Inspect raw samples and run repeatedly before drawing conclusions. Number of authenticated users, concurrent writers, long-running memory growth and capacity under saturation require separate experiments.
- If Docker CLI access is available, each phase captures one CPU and memory sample per application container. These point samples include JVM overhead and exclude the proxy, databases and driver. They do not measure peak heap. If collection fails the resource field says `unavailable`. This does not invalidate protocol timings.

For a separate authenticated HTTP smoke test with a local k6 installation, run `k6 run bench/http.js` with `RELAY_OWNER_PASSWORD` already set in the environment. Three virtual users each establish a session and check identity and listing 20 times. The request-failure threshold is zero. This check is independent of the fan-out timings. Keep raw credentials out of terminal logs and reports.
