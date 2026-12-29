# Relay monitoring

Prometheus scrapes both application management ports every five seconds. The dashboard **Relay · Collaboration health** is provisioned in the Relay folder with UID `relay-overview`. Use a loopback-only Grafana port. Keep the two management ports internal.

Run `node ops/metrics/check.mjs` from the Relay root to check the dashboard's custom metric names against the code. With both replicas running, wait for a successful scrape. Edit the body of an existing document, wait for **Saved** and allow one more scrape. Run the following to validate all panel expressions and the save histogram.

```sh
node ops/metrics/check.mjs http://127.0.0.1:19090 --after-save
```

## Reading the panels

- Inspect **Scrape health** first. A stopped replica should fall to zero. A missing target or a scrape failure interrupts the other series for that replica.
- A committed revision counts once on the writing replica after PostgreSQL commits. A 409 signals a stale base version. An edit that merges successfully after a conflict contributes to both panels.
- The save p95 uses server-side successful document PUT and update POST durations over the last minute. Delivery to other browsers and the editor debounce are measured separately in the [latency experiment](../../evidence/Latency.html). Sparse traffic can leave empty panels. A rate needs at least two samples.
- Active sockets count connections, including separate tabs. A recent rejoin means a new connection for the same account and document on the same replica within 60 seconds. This includes opening a second tab. A failover can send a reconnect to a different replica. The estimate tracks at most 2,048 recent pairs per process and clears on restart. None of the custom series carry usernames, document IDs or session identifiers.
- Compare slow socket drops and JVM heap usage during a load run. A flat chart at a five-second sampling interval cannot rule out shorter allocation spikes.
