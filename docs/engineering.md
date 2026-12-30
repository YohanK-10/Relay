# Relay engineering guide

[Overview](../README.md) · [Benchmarks](benchmarks.md) · [Operations and rollback](../OPERATIONS.md) · [Automated checks](../.github/workflows/verify.yml)

Run commands from the **repository root**. Use Docker Compose to reproduce the two-server recovery drill and incremental saves. The disposable demo runs one server, enables sample accounts and saves full snapshots.

## Run two local replicas

With Docker Compose, Java 21+, Maven, Node 22.9+ and Chrome installed, run the following from the repository root.

```sh
npm ci
npm run build
mvn -B -ntp verify
node ops/bootstrap.mjs
docker compose up -d --wait --wait-timeout 180
```

Open [Relay](http://127.0.0.1:18800/) as **alice** using `RELAY_OWNER_PASSWORD` from your local, ignored `.env`. Invite a teammate from **Team** and open the link in a private window. Use synthetic data. The [operations guide](../OPERATIONS.md) covers stopping the stack, preserving credentials and rerunning the demo.

## Run the disposable demo without Docker

Use Java 21+, Maven, Node.js 22.9+ and Chrome for browser tests. First launch downloads packages and native PostgreSQL binaries. Docker and external service accounts are unnecessary.

1. From the repository root run `npm ci`, `npm run build` and `mvn test`.
2. Open the Maven project in IntelliJ and run [LocalRelay](../src/test/java/dev/relay/LocalRelay.java) from the test sources. Alternatively, on Windows use `./RUN-DEMO.ps1` from PowerShell to build, test and launch in one step.
3. Visit [Relay on loopback](http://127.0.0.1:18743/). Allow time for database initialization. The first owner visit creates four example documents.
4. Choose **Share → Open as Sam**. In Alice's tab click the initials in the top bar, select **Test offline** and add a sentence. In Sam's tab add a different sentence and wait for **Saved**. Choose **Reconnect** in Alice's offline banner and compare both tabs. Open **Demo account** in the sidebar and choose **Eve** to inspect the read-only result.
5. Stop the launcher to discard the database. Start again for a clean workspace. Reopen the root URL instead of an old document link.

Click the initials next to **Saved** to see who is connected to this document. The same account counts once across tabs. **Checking for updates** means Relay is checking over HTTP while the live connection recovers. **Saved locally** means a draft has yet to reach PostgreSQL. Only an already open document can be edited offline.

**Local demonstration only.** Use synthetic data. LocalRelay explicitly enables disposable fixture logins. Anyone with access to the demo can switch personas. Keep the server on loopback. Hosting would require persistent infrastructure, HTTPS, request limits and isolation from the demo.

## Invite a teammate

1. In the demo, choose **Sign in** and use the local owner credentials shown on the page. Signed-in tabs share a session within each browser profile.
2. Select **Share → Invite someone** or **Team**, enter a new username, choose **Viewer** or **Editor** and create a link. Copy the link into a private window on the same machine. Whoever redeems it first gets the account. Relay has no email verification or password reset.
3. Check the username, role and inviter before choosing a disposable password. Invitations issued before migration V7 have no recorded sender. A viewer can read history. An editor can save a new document. **Share → Copy link** gives existing members the document URL. All documents are workspace-wide.
4. Sign out in the private window. The owner stays connected. Try the invitation again to see the rejection.

The [owner's invitation](../src/main/java/dev/relay/Accounts.java) lasts 24 hours. Owners can cancel pending links or copy one again while the issuing page still has it in memory. After a reload, **Replace link** generates a new link and invalidates the old one. The browser clears the URL fragment and sends the secret in a CSRF-protected POST to preview the grant. PostgreSQL stores a digest. Accepting the grant deletes the matching unexpired row, creates the account with a BCrypt password hash and inserts the assigned membership in one transaction. A failure rolls back the claim. The accepting browser never chooses the role.

## Find and organize documents

Press **Ctrl+K** or **⌘K** to search. Titles match immediately. After two characters the browser also searches the text of accessible notes, fetching up to two snapshots at a time. This works best for small workspaces. The sidebar lists the most recently edited notes first and checks for changes every eight seconds while the tab is visible.

Owners and editors can use **•••** beside a note to rename it, duplicate it or move it to **Trash**. Moving a note affects everyone. Relay checks the version before moving it, blocks reads and saves while it is in Trash, and keeps its revision history. Restore it from **Trash** to reopen the same document. There is no permanent delete action.

The editor accepts web links and turns pasted tables into text, one cell per line. It displays a notice because table layout is lost.

For **accounts only**, build the browser bundle and launch `RelayApplication` with a separate PostgreSQL database configured via `RELAY_DB_URL`, `RELAY_DB_USER` and `RELAY_DB_PASSWORD`. On first startup supply `relay.bootstrap.alice-password` through private Spring configuration (12 or more characters, at most 72 UTF-8 bytes). Remove it after the first successful login. It creates the initial owner once and cannot reset an existing password. Leave `relay.demo.enabled` unset. Basic authentication and the fixture switcher are disabled. The seeded workspace still reserves the demo usernames.

## First visit

The first editor sends the four examples together. PostgreSQL locks the workspace row, then checks for existing documents including those in Trash. One transaction creates the entire set and its version history. Concurrent opens return the same document IDs. The [browser test](../web/first-open.mjs) synchronizes four independent profiles on an empty workspace. The [store test](../src/test/java/dev/relay/WorkspaceActionsTest.java) also checks viewer permissions and a workspace with every document in Trash.

## Saving and recovery

When you select a document or choose **New document** during a save, Relay waits for the server to confirm the latest edit. A failed save or lost connection cancels the switch and leaves the draft open.

After an online visit installs the [service worker](../src/main/resources/static/relay-sw.js), you can reload the current document in the same tab while offline. This requires a secure context such as localhost or HTTPS and browser storage. The worker caches the public page, two stylesheets and the editor script. API requests bypass it. The [tab](../web/offline.js) keeps the last confirmed version in session storage while offline. Unsent edits stay in the existing account and document specific [draft journal](../web/drafts.js). Opening a different document still requires a connection.

If another editor moves the note to Trash, Relay checks the workspace Trash list before explaining what happened. Copy any unsent text before leaving. Once an editor restores the note, reload it under the same account to recover the draft.

[Recovered draft](../evidence/recovered.png) · [Version history](../evidence/history.png) · [Reproduce the scenario](../web/recovery.mjs)

Run `node web/recovery.mjs` against the local demo. The test takes two tabs on the same account offline, edits both, closes them and lets another user save a third change. Reopening the link in the original browser profile merges the local snapshots with the server version. A fresh viewer checks that all three edits appear exactly once.

**History** groups consecutive saves by the same author less than ten minutes apart. Expand a group to inspect individual versions, compare text, save a copy or restore a version as a new edit. The comparison highlights changed spans and may include unchanged words between edits. Restore checks the latest version the browser has seen. Concurrent edits can still merge. Earlier versions remain available. Viewers can inspect revisions. Every history request checks current membership. A full checkpoint at creation and every 32nd revision bounds reconstruction to 31 updates.

**Undo after Restore** returns both the title and body to their state immediately before the restore. **Redo** reapplies the restore. Relay marks each restore as a separate local action so Undo skips edits arriving from other people. The [browser checks](../web/review-test.mjs) compare two editors and a fresh reader, including a restore after reloading the page.

## What survives a failure

[Recovery drill](../evidence/Incident.md) · [Recovered document](../evidence/failover.png) · [90-second video](../evidence/Failover.mp4)

```mermaid
flowchart LR
  W[Writer and local Yjs draft] --> C[Caddy with session affinity]
  R[Peer browser] --> C
  C --> A[Spring Boot A]
  C --> B[Spring Boot B]
  A --> P[(PostgreSQL documents and revisions)]
  B --> P
  A --> Y[Yjs merge worker]
  B --> Y
  A <--> H[Redis notifications and presence]
  B <--> H
  M[Prometheus] --> A
  M --> B
  G[Grafana] --> M
```

PostgreSQL stores accounts, permissions, the current document and every accepted revision. Compose uses incremental Yjs updates and periodic snapshots. The editor shows **Saved** after it has confirmation of the current content with no newer local edits pending. **Saved locally** means the draft is still on this device.

The [replica bus](../src/main/java/dev/relay/ReplicaBus.java) sends only process and document IDs after commit. A listener looks up the current version and permissions. Missing, duplicate or reordered notifications are safe because a client can always read the latest durable snapshot. Presence uses eight-second Redis leases. Logins stay on one server, so a failed replica requires signing in again.

Each connection has [one in-flight frame and one replaceable pending frame](../src/main/java/dev/relay/LatestFrame.java). A blocked socket cannot create an unbounded queue of old revision numbers. The server checks for stalled sends over five seconds and retires the connection. The [test](../src/test/java/dev/relay/LatestFrameTest.java) holds one sender, offers 10,000 updates and verifies another peer can still receive a frame.

## What happens during a save in Compose

[Concurrency fixes](../evidence/Review-fixes.md) · [Permission change during a stalled save](../src/test/java/dev/relay/MergeIsolationTest.java)

1. The browser computes the difference from a separate committed copy. It sends a change and operation ID to `POST /api/documents/{id}/updates`. Edits typed while waiting remain pending.
2. [SaveQueue](../src/main/java/dev/relay/SaveQueue.java) starts the first save immediately. While it runs, later arrivals for that document wait without holding a database connection. At most 80 waiting requests per server hold a request thread. The rest finish asynchronously. A pool of six writers per server takes up to 32 waiting edits from one document at a time, in order, then moves to the next document. Six leaves four of the ten database connections for reads and sign-in. The queue returns 503 at 2,048 waiting edits or 8 million characters for one document, or 32 million characters in total. See [the review fixes](../evidence/Review-fixes.md).
3. [UpdateLog](../src/main/java/dev/relay/UpdateLog.java) checks membership and reads a versioned document. An exact authorized retry gets its original revision. Reusing an operation ID with a different change or author returns 409. The [worker](../worker/README.md) checks each intermediate Yjs state outside the database transaction. To commit, Spring locks the memberships in username order, checks permission again and updates only the version it read. If another server committed first, Relay checks receipts again and recomputes the remaining edits on the newer version. After four seconds Relay stops starting further merges and returns 503 for unconfirmed edits. The head and all new revisions commit together before any receipt or live notification. Invalid groups split to isolate a bad edit. A worker outage fails the group with 503. Clients keep pending copies until confirmation.
4. A peer can receive the revision signal before the writer sees its receipt. A read with `?after=N` returns up to 64 updates or the entire head when a gap is larger or contains legacy snapshots. This also repairs gaps after a missed signal. [Reconstruction and failure tests](../web/delta-test.mjs) check both paths.

Owners can search members, change roles or remove access in **Team**. Connected editors share live selections and cursors. Presence contains a count and up to 32 names. Cursor positions expire and are excluded from document history. Revoking a role blocks future writes including retries. Already downloaded data remains on the device.

## Snapshot protocol in the disposable demo

```mermaid
sequenceDiagram
    participant A as Writer
    participant S as Spring Boot
    participant DB as PostgreSQL
    participant B as Reader
    A->>A: Save pending Yjs snapshot locally
    A->>S: PUT snapshot + base revision + CSRF token
    S->>DB: Check membership, role and revision on update
    alt Current revision and allowed writer
        DB->>DB: Archive revision and commit
        DB-->>S: Committed revision
        S-->>A: Acknowledge save
        S-->>B: WebSocket revision hint after commit
        B->>S: GET latest authorized snapshot
        S-->>B: Current document
        B->>B: Merge Yjs state
    else Stale writer
        S-->>A: HTTP 409
        A->>S: Fetch latest, merge and retry
    end
```

The HTTP response and the live notification can arrive in either order. Both depend on a successful commit.

- [The browser](../web/app.js) binds Tiptap to a Yjs document. Each tab writes a pending snapshot under a unique local storage key before removing its previous one. The editor batches keystrokes for 180 ms of inactivity, with a 1.2 s target during continuous typing. It fetches a newer revision when announced or after a conflict. Otherwise it submits a versioned snapshot directly with a fresh CSRF token.
- [Spring Security](../src/main/java/dev/relay/SecurityConfig.java) authenticates a password at sign-in and issues a new server session with an HTTP-only cookie. Signed-in editors send their expected username so a stale tab cannot save as a different user after a cookie change. Only demo fixtures support per-request Basic authentication. The browser serializes token acquisition and writes across tabs with Web Locks when available.
- [PostgreSQL](../src/main/java/dev/relay/DocumentStore.java) checks membership, write role and expected revision inside the update statement. Only one writer can advance revision N to N+1. A stale writer gets HTTP 409, reads the latest state and retries after merging. The UI acknowledges a write only after the transaction returns and no newer edits remain pending.
- [The live channel](../src/main/java/dev/relay/LiveDocuments.java) marks the document for delivery after commit. Every 40 ms a single sender checks for pending documents. It reads current membership and revision together and sends the version and connected usernames. Document text always travels via the authorized HTTP endpoint. After a membership removal, the next state refresh closes that account's socket. Already downloaded data remains on the device.

## What if a notification is lost?

Each connection uses a [single-use ticket](../src/main/java/dev/relay/LiveTickets.java) valid for 15 seconds, obtained with the same account as the document request. Spring rechecks access at upgrade. For signed-in accounts the ticket and socket also refer to the issuing session. When the session ends, its listener invalidates outstanding grants and schedules a refresh to close active connections. A separate login by the same username has its own session. The browser passes the grant in a WebSocket protocol header to keep it out of URLs. Keep handshake headers private.

The [client](../web/live.js) compares its revision with the server on join, on change and at an eight-second heartbeat. A newer revision triggers an HTTP read and Yjs merge. After a socket failure it checks over HTTP every two seconds while retrying with backoff. The reconnect handshake catches up even when nobody edits again. Database reads, full snapshot transfers and a shared per-room refresh loop constrain throughput.

## Evidence and boundaries

| Check | Reproduce | Observed locally |
|---|---|---|
| [Editor and sharing](../web/usability-test.mjs) | Chrome with a disposable workspace | New note focus, pasted links and tables, history comparison, offline actions and view-only access. |
| [Document and invitation actions](../web/library-test.mjs) | Chrome with a disposable workspace | Content search, duplicate, rename, reversible Trash and cancelled invitations. |
| [Workspace permissions](../src/test/java/dev/relay/WorkspaceActionsTest.java) | `mvn test` | Viewers cannot move notes to Trash or restore them. A stale cancellation cannot revoke a replacement link. |
| [Cursor and selection](../evidence/cursors.png) | [Chrome test](../web/cursors-test.mjs) | The highlight follows text wrapping at 320 px. Blur and disconnect clear the cursor without changing history. |
| [Account switcher](../evidence/account-switcher.png) and [invitations](../evidence/team.png) | [Chrome test](../web/menus-test.mjs) | Keyboard selection, blocked offline switches, narrow screens, invite defaults and manual link copying when clipboard access fails. |
| [Owner controls](../evidence/manage-access.png) | [Chrome test](../web/team-test.mjs) | An open editor changes to read-only after downgrade. Mobile promotion, canceled removal and confirmed removal are covered. |
| [Incremental history](../web/delta-test.mjs) | `node --env-file=.env web/delta-test.mjs --interrupt-worker` | Worker interruption preserves the old revision. Exact replay, simultaneous edits, 70 reconstructed revisions, downgrade and lost responses are checked against both servers. |
| [Data integrity](../src/test/java/dev/relay/IntegrityTest.java) and [save queue](../src/test/java/dev/relay/SaveQueueTest.java) | `mvn test` | Failed archive rollback including a rejected second row, queue ordering, concurrent writers, exact replay, wrong author, stable cursors, cross-workspace isolation and session invalidation on restart. |
| [Redis](../src/test/java/dev/relay/ReplicaBusTest.java) and [slow senders](../src/test/java/dev/relay/LatestFrameTest.java) | `mvn test` | Six unit tests exercise saturation, lease changes, invalid hints and blocked or disconnected transports. |
| [Draft faults](../web/drafts-test.mjs) | `node web/drafts-test.mjs` | Storage failure, corrupt draft, dropped response after commit, typing during a held response, failed cleanup and changed account. |
| [Two replicas](../web/failover.mjs) | `node --env-file=.env web/failover.mjs` | Redis outage, cross-server presence recovery, server shutdown, session invalidation, one merged revision and viewer rejection. |
| HTTP + temporary PostgreSQL | `mvn test` | Four integration tests passed. Includes stale update rejection, role enforcement, live revocation, validation and Spring restart against the same running database. |
| WebSocket + temporary PostgreSQL | `mvn test` | One integration test checks ticket reuse, joining, committed updates and revocation of a connected member. |
| Signed-in accounts + temporary PostgreSQL | `mvn test` | Two integration tests cover normal mode, stale tab identity, expiration, replacement, viewer restrictions and reuse of a logged-out cookie. |
| [Account browser tests](../web/accounts-test.mjs) | `node web/accounts-test.mjs` | Independent sessions, read-only viewer, server-initiated socket closure, outstanding ticket rejection and invitation replay. Two concurrent claims returned one 201 and one 400. The new editor saved a document that the owner reopened. |
| [Mobile sign-in](../evidence/signin-mobile.png) | `node web/accounts-mobile.mjs` | Signed in, opened the team dialog and signed out at 390 px. |
| Live browser sessions | `node web/live-test.mjs` | Three people join, leave and switch documents. The test hides a notification, interrupts the ticket service, then forces a stale write and verifies both edits survive exactly once. |
| Latency sample | `node web/compare.mjs` | One warm-up and ten changes per mode in two Chrome contexts. See [measurements](../evidence/comparison.json). |
| Two tabs and a fresh reader | `npm test` | Created, renamed and searched a document. Both edits appeared once and in the same order after reconnection, reload and a clean viewer profile. |
| Browser network loss | `node web/network.mjs` after the browser test | A 390 px viewport went offline via Playwright. A fresh browser loaded the changed title and bold text after reconnection. |
| Walkthrough | `node web/walkthrough.mjs` on a fresh demo | Captures six real browser states with captions and encodes a silent MP4. |

The browser tests write synthetic data. The network test consumes the temporary Field test document created by `npm test`. Use one local server at the default port for the disposable demo tests. The incremental history and two-replica tests require the [Compose stack](../OPERATIONS.md).

The owner and editor can create and update. The viewer can only read. An outsider with a valid ID gets 404 on read and cannot write. There is one exposed workspace. Opening the application requires connectivity. Draft storage is local to the browser and account, and the demo limits encoded document content to 100,000 characters. There is no guarantee of recovery after clearing browser storage or stopping the disposable database. Simultaneous title changes resolve to one value. Caddy, the merge worker and PostgreSQL are single points of failure for writes. This is a local release with no public hosting or production availability claim.

## Debugging note

During the access-control test, restoring a membership still produced HTTP 403. Spring's debug log showed CSRF token replacement. Reusing an old token had hidden the actual authorization result. Fetching a new token and matching cookie for each write separated the two causes. The test now verifies successful creation after restoration as well as unchanged row counts on rejection.
