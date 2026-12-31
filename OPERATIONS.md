# Running Relay on a laptop

Use synthetic notes and a private browser profile. These commands assume the Relay directory is the project root. Requirements are Java 21+, Maven, Node 22.9+ with npm, Chrome, Docker Compose v2 or newer and local ports 18800, 19090 and 13000. The first run downloads build dependencies, images and native PostgreSQL test binaries. Run Maven tests as an ordinary user because PostgreSQL refuses to start as root.

## Start the application

```sh
npm ci
npm run build
mvn -B -ntp verify
node ops/bootstrap.mjs
docker compose up -d --wait --wait-timeout 180
```

Open [the workspace](http://127.0.0.1:18800/) as **alice**. The first run creates a private, ignored `.env` with a random `RELAY_OWNER_PASSWORD`. Read it locally. Keep this file with the named database volume. Running bootstrap again preserves existing credentials. Changing the bootstrap password after the first launch does not rotate the stored password. Never use a real password in the synthetic tests.

[Grafana](http://127.0.0.1:13000/d/relay-overview/relay-collaboration-health) permits anonymous viewing on loopback. [Prometheus](http://127.0.0.1:19090/targets) shows both targets. The proxy uses cookie affinity for the app and WebSocket upgrade. Login sessions stay in a single process. After a process loss, sign in again using the same profile to merge pending local edits. No sticky cookie confers membership.

The project name is `relay-v1`. Run only one copy on this machine at a time. Never use production data with these scripts. The application jar is mounted read-only into both replicas. Stop the replicas before rebuilding that jar.

## Offer a public demo

Off by default. Add `RELAY_GUESTS_ENABLED=true` to `.env` and recreate `a` and `b`. The sign-in page then has a **Try the demo** button. It gives each visitor a private workspace with sample documents, for two people who share one browser session. No account or password is created. Accounts, invitations and the permanent workspace work as before.

- A workspace closes after two hours, or when the visitor ends the demo. A cleanup every minute then deletes its documents and history. This also runs with the demo turned off.
- At most 100 workspaces exist at once. Change this with `RELAY_GUESTS_MAX_WORKSPACES`. One address can start 10 in two hours. A workspace holds 20 documents.
- API requests, stored characters and live connections are limited too. The counts are per replica and restart with it. See `GuestLimits`.
- Limits rely on the client address. Keep the proxy in front, because it replaces any address the client claims.
- The demo refuses to start together with `relay.demo.enabled`, whose passwords are public.
- A guest session lives in one process. If that replica stops, the visitor has to start a new demo.

To put the demo on a public server with HTTPS, use `compose.public.yaml` as described in [Putting Relay online](infra/README.md).

## Rehearse the failure and restart

Only run these checks on your own test stack. They create synthetic accounts, documents and revisions. They stop the Yjs worker, then Redis and replica A in turn, then both servers, Redis and the database together. Each uses the existing named PostgreSQL volume. Stop the worker and replicas before replacing the mounted bundles.

```sh
node --env-file=.env web/delta-test.mjs --interrupt-worker
node --env-file=.env web/failover.mjs
docker compose up -d --wait --wait-timeout 180
node ops/metrics/check.mjs http://127.0.0.1:19090 --after-save
node --env-file=.env web/restart.mjs
```

Allow one scrape interval after a save. If both applications have restarted since the last save, make another edit before checking the histogram. For the [fan-out experiment](bench/README.md), use a separate run without active browsers. `node --env-file=.env bench/http.mjs` runs the k6 checks on the private Docker network.

## Diagnose an interruption

- Check `docker compose ps -a`. Inspect the JSON application logs with `docker compose logs --tail=80 a b`. Do not export environment dumps, invitation secrets, request headers or cookies.
- If the live channel drops, clients poll every two seconds until they can subscribe again. A missed notification with a healthy socket is repaired on the next eight-second heartbeat. Network and scheduling delays can extend that interval.
- Redis contains expiring presence and transient notices. Restarting it can temporarily shorten the roster. A Redis outage alone does not roll back a PostgreSQL commit. Review the counts for `relay_bus_failures_total` and `relay_bus_received_total` in Prometheus.
- If the database is unavailable, stop editing if local storage reports an error. Keep the affected tabs open. Restore database connectivity and verify the revision before clearing any draft. The full snapshots are limited to 100,000 encoded characters each.
- Access lost after failover requires a new login. A role removal still prevents reading the document. Revocation cannot recall copies already downloaded.

## Stop, upgrade and roll back

Upgrade the bundled worker and both application replicas together. The grouped write path requires the worker to return titles for every intermediate revision. If an old worker omits these, the new application fails the write. Stop the replicas and worker before rebuilding the mounted files.

**V8 adds temporary demo workspaces.** Existing data is unchanged. The rule for V7 below also applies: never mix older replicas with it.

**V7 adds Trash and invitation details.** Back up PostgreSQL before upgrading. Existing documents remain active and existing invitations have no recorded sender. Never mix older replicas with V7. Older servers would expose trashed documents and accept writes to them. Use the incompatible-schema recovery procedure below for a downgrade.

The [runtime guide](ops/Runbook.md) covers the bundle created by `node ops/package.mjs` after verification. Packaging writes to a new .local/runtime-1.4.0 directory and refuses to replace an existing bundle. The tagged CI job stages only the listed files and a SHA-256 manifest. Delivery ends at a downloadable artifact.

**V6 requires a restore for downgrade.** Prior snapshots remain readable in 1.4. Older builds cannot reconstruct incremental history. Never point 1.0 at the upgraded database.

`docker compose stop` pauses the stack. `docker compose down` removes the containers and keeps PostgreSQL data. Grafana is provisioned from files and the Prometheus history is disposable. Keep the database volume and private credentials out of release archives.

Before upgrading, stop writers with `docker compose stop proxy a b`. While the database is running, create a private dump inside the container with `docker compose exec -T db pg_dump -U relay -Fc -f /tmp/relay-before-upgrade.dump relay`, then use `docker compose cp db:/tmp/relay-before-upgrade.dump .local/relay-before-upgrade.dump` after creating the ignored .local directory. Verify the dump by restoring to a separate disposable database before relying on it.

For a compatible schema, rebuild the known-good release in a separate directory, stop the old stack, keep the same Compose project name and credentials and start the known-good version. For an incompatible schema, restore the pre-upgrade dump to a separate volume first, keep the newer data intact, and validate logins, role restrictions, document content and revision history before switching. Flyway clean is disabled. A destructive rollback would discard edits after the backup. No restore drill or automated downgrade is claimed here.

## Test boundaries

The automated editor regression suite uses a second, disposable database and binds a random loopback port. Run [BrowserSuite](src/test/java/dev/relay/BrowserSuite.java) as a Java main class from test sources after building the frontend. The [CI workflow](.github/workflows/verify.yml) also runs the multi-replica failure scenario. The standalone LocalRelay launcher enables public fixture passwords on loopback for fast practice. Docker Compose keeps fixture switching off.
