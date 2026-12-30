# Relay 1.4 runtime

This bundle includes a Java 21 application, the bundled Yjs worker and Compose configuration. It requires Docker Compose, Node 22+ for bootstrap and free loopback ports 18800, 19090 and 13000. Use the root of the unpacked bundle. Run only one relay-v1 project at a time.

1. On a clean host, verify the files with `sha256sum --check SHA256SUMS`. These hashes detect damage. Check the release source separately before running it.
2. Run `node ops/bootstrap.mjs` to create local passwords. Keep the private .env together with the database volume. For an existing installation, use its original credentials.
3. Run `docker compose config --quiet` then `docker compose up -d --wait --wait-timeout 180`. Check `docker compose ps` and both Prometheus targets on port 19090. Use http://127.0.0.1:18800 with alice and the owner password from .env.
4. Save a synthetic note, reopen it in a fresh session and compare History. Invite a viewer in another profile and verify read-only access. Check Grafana on port 13000.
5. If saves stall, check `docker compose logs --tail=40 worker a b`. A worker interruption can prevent new merges. Keep pending drafts in their original tabs. Restore the service and verify the saved revision before clearing any local state.
6. Use `docker compose stop` to pause. Never remove the database volume or overwrite mounted binaries while services are running.

This private evaluation bundle binds to loopback. Keep the worker, metrics, Redis, database and proxy off public networks. The cluster shares one database and one merge worker. Browser sessions are local to each Java process.

## Upgrade safety

Stop incoming writes and take a verified PostgreSQL backup before migrating. V6 retains old snapshots but adds revisions that older releases cannot read. V7 adds reversible Trash and invitation metadata. Upgrade both replicas together. Earlier binaries ignore Trash and could expose archived notes. To recover the old version, restore the pre-upgrade backup to a separate volume with its original configuration, verify logins, access restrictions, content and history, and preserve newer data for reconciliation.
