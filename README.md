# Relay

**A shared document editor that keeps your work when the Wi-Fi or a server goes down.**

Write with other people in the same document. If your connection drops, keep typing. When you're back, everyone's edits come together. If one of the two servers crashes, the other carries on with the saved work.

[![Two people edit the same document while one is offline, then their edits merge. A server is stopped, the other takes over, and the saved text is still there after signing in.](evidence/relay-launch.webp)](evidence/Relay-launch.mp4)

**[▶ Watch the 49-second video](evidence/Relay-launch.mp4)** · [Try it](#run-it-on-your-computer) · [Test results](#what-the-tests-showed) · [How it works](#how-it-works)

The app in the video is real, including the server being stopped. The server cards are illustrations, and waiting times are shortened.

**Built with** Java 21 · Spring Boot · PostgreSQL · Redis · Yjs · Tiptap · Docker Compose

## What you can do

- **Write together.** See who is in the document, where their cursor is and what they are typing.
- **Work offline.** Keep editing an open document without a connection, and even close the tab. Your draft waits in that browser until you reconnect.
- **Go back.** Browse earlier versions, compare the text and restore one. Restoring can be undone.
- **Control access.** Invite people as editors or viewers. If you remove someone's access, edits they still have in progress are rejected too.

| Editing together | Restoring an earlier version |
|---|---|
| ![Three people in one document, with a teammate's selection highlighted](evidence/cursors.png) | ![Version history showing an earlier version with the button to restore it](evidence/restore.png) |

## What the tests showed

These are results from local tests on one laptop, not from a live service.

| Test | Result |
|---|---|
| **100 simulated editors, one document** | Two servers handled **3,000 edits in 30 seconds**, and every edit arrived. A second client had merged half of them within 52 ms of sending and **95% within 212 ms**. This leaves out screen drawing and internet delay. [Data](evidence/paced-100-review-final.json) · [Method](docs/benchmarks.md) |
| **Redis and a server go down** | Three people were editing, one of them offline. Afterwards, everyone saw **all four edits exactly once**, including the offline one. [Step by step](evidence/Incident.md) · [Recording](evidence/Failover.mp4) |
| **Access removed in the middle of a save** | The pending edit was **rejected**, and the document and its history stayed unchanged. [Test](src/test/java/dev/relay/MergeIsolationTest.java) |

The tests also show where Relay struggles. With 3,000 editors all saving at the same instant, the slowest 5% waited about 28 seconds or longer in the best run, and other attempts at that size failed. The [benchmark guide](docs/benchmarks.md) includes those runs.

## How it works

```mermaid
flowchart LR
  U[Browsers<br/>drafts kept locally] -->|HTTP and WebSocket| C[Caddy<br/>load balancer]
  C --> A[Spring Boot<br/>server A]
  C --> B[Spring Boot<br/>server B]
  A & B --> P[(PostgreSQL<br/>documents and history)]
  A & B --> Y[Merge worker<br/>Yjs on Node.js]
  A & B <--> R[Redis<br/>live updates, who is online]
```

[Yjs](https://github.com/yjs/yjs) supplies the algorithm that merges edits made at the same time, and [Tiptap](https://tiptap.dev) supplies the text editor. Relay is the system around them: saving, permissions, live updates between servers, offline drafts, version history and recovery.

**What happens when you type**

1. The browser keeps a local draft and sends only what changed, with a unique ID.
2. A server checks that you may edit, then asks the worker to merge your change.
3. The server checks your access and the document version again, then stores the document and its new version together in PostgreSQL. Only then does the editor show **Saved**.
4. The server tells the other server through Redis, and both notify their connected browsers. Those fetch the change and merge it.

**Decisions behind it**

- **PostgreSQL has the final say.** Redis only announces that something changed. If an announcement is lost, a check every eight seconds catches up, so a Redis outage delays updates without losing saved edits.
- **Merging happens outside the database transaction.** A slow merge can't hold up a permission change. If someone else saves first, Relay merges again on top of the newer version. The cost: under heavy load on one document, saves got about 16% slower in [a comparison](evidence/Review-fixes.md).
- **Sending an edit twice is safe.** If the reply gets lost, the browser retries with the same ID and gets the original result instead of adding the text again.
- **History stores changes, with a full copy every 32 versions.** That saves space and limits how much must be replayed to open an old version.
- **Queues have limits.** When too many saves are waiting, Relay refuses new ones and the browser keeps the draft, so one busy document can't take over a server.

The [engineering guide](docs/engineering.md) goes deeper into each of these.

## When something fails

| What fails | What happens |
|---|---|
| Your connection | You keep typing in the open document. Edits merge when you reconnect. |
| One of the two app servers | The other keeps working. People on the stopped server have to sign in again. |
| Redis | Saving still works. Updates from the other server arrive more slowly. |
| The merge worker | Nothing new is saved until it returns. Browsers keep the unsaved edits. |
| PostgreSQL or Caddy | The app is unavailable. Browsers keep the unsaved edits. |

**Known limits.** There is one merge worker, one database and one load balancer, so each of those can still stop saving. Clearing your browser data deletes edits that haven't been sent. Relay has no password reset or email verification, and it hasn't been run as a public service.

## Run it on your computer

You need Java 21+, Maven, Node.js 22.9+, Chrome and Docker Compose v2. Run this from the project folder as a regular user:

```sh
npm ci
npm run build
mvn -B -ntp verify
node ops/bootstrap.mjs
docker compose up -d --wait --wait-timeout 180
```

1. Open [http://127.0.0.1:18800](http://127.0.0.1:18800/) and sign in as **alice**. The password is `RELAY_OWNER_PASSWORD` in the `.env` file that was just created.
2. Choose **Team**, invite an editor and open the link in a private window. You now have two people in one workspace.
3. To see a server fail, run `docker compose stop a`. Sign in again if asked, and your saved text is still there. `docker compose start a` brings it back.

Stop everything with `docker compose down`. Your documents stay in the database volume.

**Without Docker:** a [single-server demo](docs/engineering.md#run-the-disposable-demo-without-docker) runs with Java, Maven, Node.js and Chrome.

## Tests

```sh
mvn -B -ntp test
node --test worker/merge.test.mjs web/load-protocol.test.mjs web/writers-protocol.test.mjs bench/pace-summary.test.mjs
```

The Java tests use a real PostgreSQL database. [GitHub Actions](.github/workflows/verify.yml) also drives the editor in Chrome, starts both servers, and stops the worker, Redis and a server while simulated users are editing.

## Find your way around

| Folder | Contents |
|---|---|
| [`src/main/java`](src/main/java/dev/relay) | Saving, permissions, accounts and live updates |
| [`web`](web) | The editor, offline drafts and browser tests |
| [`worker`](worker) | The service that merges edits |
| [`bench`](bench) · [`evidence`](evidence) | Load tests and their raw results |
| [`ops`](ops) | Load balancer, monitoring and packaging |

More to read: [Engineering guide](docs/engineering.md) · [Benchmarks](docs/benchmarks.md) · [Running and upgrading](OPERATIONS.md) · [Fixes from a code review](evidence/Review-fixes.md)
