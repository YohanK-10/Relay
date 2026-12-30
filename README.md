# Relay · Collaborative field notes

Relay is a collaborative rich-text editor for teams with unreliable connections. If you lose your connection, you can keep writing and even close the tab. Reopen the document in the same browser profile to merge your draft with your teammates' edits.

**[Download the 90-second recovery demo](https://raw.githubusercontent.com/YohanK-10/Relay/main/evidence/Failover.mp4)** (MP4, 1.5 MB) · [Read the recovery drill](evidence/Incident.md) · [Run locally](#run-locally)

![Three people online in Relay. Alice can see the sentence Sam selected in Morning field notes.](evidence/cursors.png)

## Three results from local tests

| Scenario | What happened |
|---|---|
| [Access revoked during a save](src/test/java/dev/relay/MergeIsolationTest.java) | An editor became a viewer while a merge was stalled. Relay rejected the pending edit and left the document and its history unchanged. |
| [Offline recovery](evidence/Incident.md) | After a Redis outage and a server shutdown, three writers and a new reader saw **all four edits exactly once**, including the offline draft. |
| [100 simulated editors](docs/benchmarks.md) | Over 30 seconds, two servers handled **3,000 edits** to one document. A separate client merged **95% within 212 ms** of submission. The test ran on one laptop and excluded browser rendering. |

## How a save works

**Yjs merges concurrent text edits.** Relay's Java backend batches saves, checks permissions and records each accepted revision in PostgreSQL.

```mermaid
flowchart LR
  B[Browser with local drafts] -->|HTTP and WebSocket| C[Caddy]
  C --> A[Spring Boot A]
  C --> D[Spring Boot B]
  A --> Y[Yjs merge worker]
  D --> Y
  A --> P[(PostgreSQL)]
  D --> P
  A <--> R[Redis notifications and presence]
  D <--> R
```

Relay [runs the merge](src/main/java/dev/relay/UpdateLog.java) outside the database transaction so an owner can revoke access while the merge is in progress. Before committing, Relay rechecks the writer's role and the document version. If another writer saved first, Relay retries against the newer version.

**Limits.** Users on a failed server must sign in again. Caddy, the merge worker and PostgreSQL are each single points of failure for writes. Clearing browser storage can erase unsynced drafts.

## Run locally

Install Java 21+, Maven, Node.js 22.9+, Chrome and Docker Compose v2. Run these commands from the project directory as a regular user.

```sh
npm ci
npm run build
mvn -B -ntp verify
node ops/bootstrap.mjs
docker compose up -d --wait --wait-timeout 180
```

Open [Relay](http://127.0.0.1:18800/) as **alice** using `RELAY_OWNER_PASSWORD` from the generated `.env`. Invite an editor from **Team** and open the invitation in a private window. Use sample data. Stop the stack with `docker compose down`.

[Demo without Docker](docs/engineering.md#run-the-disposable-demo-without-docker) · [Engineering guide](docs/engineering.md) · [Benchmarks](docs/benchmarks.md) · [Operations](OPERATIONS.md) · [CI](https://github.com/YohanK-10/Relay/actions/workflows/verify.yml)

