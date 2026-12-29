# Relay · Fixes from the December 2026 code review

Nine findings addressed in the working tree after v1.4.0. No release, deployment or schema change. The final change moves the incremental merge outside the database transaction.

## What changed

| # | Finding | Fix | Regression test |
|---:|---|---|---|
| 1 | Two browsers opening a plain-text note duplicated its text | Both now create identical Yjs items from the same source | [notes-test](../web/notes-test.mjs) |
| 2 | Signing in from a shared link stayed on the form | The form has its own address, so signing in loads a new page | [notes-test](../web/notes-test.mjs) |
| 3 | PUT could replace a Yjs note with plain text | The SQL update refuses it and returns 400 | [StoredFormatTest](../src/test/java/dev/relay/StoredFormatTest.java) |
| 4 | One busy note could use every request thread | At most 80 waiting saves hold a request thread | [ResourceLimitTest](../src/test/java/dev/relay/ResourceLimitTest.java) |
| 5 | A slow worker held document and membership locks | Merge before opening the commit transaction. Recheck writer roles and condition the update on an unchanged version. | [MergeIsolationTest](../src/test/java/dev/relay/MergeIsolationTest.java) |
| 6 | A copied revision lost its new title | The title is changed inside the copied Yjs state | [notes-test](../web/notes-test.mjs) |
| 7 | One member could use every live ticket | At most 32 unused tickets per account | [ResourceLimitTest](../src/test/java/dev/relay/ResourceLimitTest.java) |
| 8 | Unlimited password guesses | 10 failures per account and address, 100 per address, in five minutes | [SignInLimitTest](../src/test/java/dev/relay/SignInLimitTest.java) |
| 9 | A viewer's history reads could block saves | Two rebuilds at a time per server, eight open requests per account | [ResourceLimitTest](../src/test/java/dev/relay/ResourceLimitTest.java) |

[LimitRulesTest](../src/test/java/dev/relay/LimitRulesTest.java) covers window expiry, parallel guesses, queue size, turn-taking and saves that waited too long.

## What the regression tests caught

The original incremental path failed the [row-lock probe](../src/test/java/dev/relay/MergeIsolationTest.java) with PostgreSQL 55P03. The final path lets the role change commit during the worker call, then denies the edit. The simulated worker checks ordering. The [two-replica test](../web/delta-test.mjs) uses real Yjs and PostgreSQL. It verifies all 70 concurrent revision prefixes, exact retries, role changes, rejected plain-text replacement, a lost response and a stopped worker.

The first attempt at optimistic commits capped retries at 16. The first measured two-document trial returned HTTP 503 with 491 edits committed on the busy note. The revised path reads the new base immediately after a lost race and budgets time for additional attempts. A deterministic test forces 16 competing commits, then checks that the original edit commits once against version 17. A worker failure still ends the attempt without a write.

The browser suite uses a disposable database. It covers shared links, two editors converting the same plain note, copying an older revision after another edit and rejecting a renamed copy that exceeds the encoded size limit. The copied title is checked again after editing and reopening the copy.

## Two-document comparison

The [driver](../bench/isolation.mjs) used two local Spring replicas, PostgreSQL 16, Redis, one Node merge worker and a 40 ms live refresh. The locked build already had the queue and per-user limits. The final build also releases database resources during incremental merges. After a warm-up, each build ran three times in sequence on the same laptop and isolated database. Each trial used 101 editor accounts. [Trial summaries](review-isolation.json) include receipt counts, elapsed times and p50, p95, p99 and maximum acknowledgement times.

| HTTP save latency | Locked build p95 by trial (ms) | Final build p95 by trial (ms) | Median p95 change (ms) |
|---|---|---|---|
| Control, 40 sequential saves | 14.62 / 14.98 / 12.51 | 17.54 / 10.58 / 10.29 | 14.62 → 10.58 |
| Busy note, 100 editors × 20 saves | 229.99 / 224.04 / 122.39 | 310.05 / 232.15 / 260.44 | 224.04 → 260.44 |
| Independent note, 40 saves during the burst | 42.07 / 41.47 / 34.11 | 42.83 / 48.95 / 34.66 | 41.47 → 42.83 |

Every independent stream finished during the burst. All 6,240 receipts per build were accounted for and a new viewer confirmed every marker exactly once. The busy note's median p95 rose by about 16%. Recomputing work on a version race can cost time. These short sequential runs cannot isolate the cause or establish a production latency bound. The reason to retain this change is the demonstrated ability to revoke permission and release the database during a stalled merge.

### Peer visibility after the change

In [one 30-second trial](paced-100-review-final.json), 100 separate accounts sent one edit per second each, split evenly across the replicas. The WebSocket observer fetched and merged all 3,000 edits, and every writer and a fresh reader agreed at revision 3,001. From HTTP submission to observer merge, p95 was **211.68 ms** and p99 was **538.11 ms**. Including scheduling delay, p95 was 217.79 ms. This cleared the 500 ms p95 target on this laptop. The test excluded rendering and measured one observer. With the [isolated stack](../bench/limits.md) running, set `$env:PACED_REFRESH_MS='40'` and run `node --env-file=.env web/paced.mjs 100 review-final`.

## Measurements before moving the incremental merge

The [overload probe](../bench/limits.md) compared the original build against an intermediate build with bounded queues and worker slots. These figures predate the final change to transaction boundaries. Times are milliseconds.

### Failure cases

| Situation | Measure | Before | After |
|---|---|---:|---:|
| Worker paused 3 s, 20 notes saving | Document list p95 | 7,999 | 21 |
| | Saves confirmed first time | 0 of 20 | 20 of 20 |
| Worker paused 3 s, about 230 writers on one note | Session check p95 | 7,651 | 10 |
| | Saves confirmed first time | 197 of 230 | 220 of 226 |
| Viewer holds 150 history requests open | Another note's save p95 | 358 to 397 | 124 |
| | Failed saves, of 40 | 0 to 2 | 0 |
| After that flood | Server B saves confirmed, of 160 | 0 | 160 |

The before column for the flood gives two runs. The last row was not in the review. The worker accepts 64 connections from both servers together. After a flood, server A's idle connections held most of them and server B could not save.

### Healthy throughput, one writer per note

Three alternating runs per build after a warm-up. Saves per second, mean and range.

| Notes | Before | After |
|---:|---:|---:|
| 8 | 257 (246–272) | 298 (269–318) |
| 40 | 344 (324–383) | 383 (356–434) |
| 80 | 353 (316–423) | 418 (337–464) |

The ranges overlap. This sample cannot establish a throughput gain.

### Existing data

The old and new builds returned byte-identical content for 40 existing notes and 973 of their revisions.

## Why these designs

### Saves · findings 4 and 5

A saving request used to block a Tomcat thread until its turn, and the group doing the write held a database connection while it called the worker. Tomcat has 200 threads and Hikari has 10 connections, so the 256-edit limit could never apply first. Now six writer threads per server take turns between notes, up to 32 edits at a time. Up to 80 requests wait on their thread. Any more release it and finish through an async response.

- **Virtual threads, rejected.** Spring's single setting also moves the scheduled live updates to one shared scheduler thread, where a slow Redis call would delay every room. On Java 21, password hashing could also occupy all the carrier threads.
- **Merge before committing.** A stalled worker previously prevented a second transaction taking the document lock (PostgreSQL 55P03). With the change, another transaction can acquire both rows, downgrade the editor and save an unrelated plain note. On resumption the stale writer gets denied. If a competing save wins, recompute only operations without receipts against the newer head. A [deterministic race](../src/test/java/dev/relay/IntegrityTest.java) checks for duplicate operations and stale overwrites.
- **Async responses for every save, tried and dropped.** They add a second pass through Spring's filters to each save. Limiting them to overload keeps ordinary traffic on the old path.
- **A lower limit per note, rejected.** Tomcat's own backlog used to absorb bursts. A low limit would turn the 1,000-writer burst into 503s, so the limit went up to 2,048 and a limit on total characters now protects memory.

New snapshots are checked before the transaction starts. That check depends only on the submitted content, so nothing it relies on can change in between. The transaction still checks the role and the version.

An async response passes through Spring Security a second time, which is now permitted without a second check. The request was already authorized on arrival, and the writer's role is still checked in the transaction. Without this, signing out during a save would report a committed edit as rejected.

### History · finding 9

Only revisions that need rebuilding are limited. Checkpoints are still served directly. Caching rebuilt revisions would help repeated reads but not a sweep over many revisions.

### Plain-text notes · finding 1

Yjs identifies text by client ID and position, so two random IDs meant two copies. The conversion now derives its ID from the note's ID, title and content. Converting on the server would remove the dependence on matching browsers, but the worker would need the editor's schema. The stored original is unchanged.

### Stored format · findings 3 and 6

The format check is part of the SQL update, so it cannot race with another write. Plain notes can still be updated as plain text or upgraded once to Yjs. With the worker on, the stored title is now the one inside the Yjs state, which the next save would have stored anyway.

### Sign-in and tickets · findings 7 and 8

Sign-in counts an attempt before checking the password, so parallel guesses cannot all pass. A correct password clears that account's count. Locking an account everywhere was rejected because anyone could then lock out its owner. Tickets drop the account's oldest unused one, so its newest attempt still works.

## Remaining limitations

- Text that was already duplicated, or a note already replaced with plain text, is not repaired. Use History.
- Browsers running different editor versions could still convert a plain note differently. A draft made from a plain note before this fix can still duplicate it.
- If a plain note's title or text is changed through the API while someone has an unsaved draft of the old version, both texts can appear.
- A renamed copy exceeding 100,000 encoded characters is refused with a message. The original stays intact.
- A competing commit may waste merge work. After four seconds Relay stops starting new merges for the batch. A merge already in flight has its own four-second timeout. After a 503 the client retries with the same operation ID.
- A stalled worker still stops saving. Edits stay in the browser and retry. With more than six notes saving at once, the rest wait their turn.
- Sign-in counts are per server and in memory, so the effective allowance is about double and a restart clears it. Many addresses can still guess slowly. People behind one address share the 100 failures. Through Docker Desktop, every local browser may appear as one address.
- Fixture passwords sent as Basic authentication in the local demo are not limited.
- Sixteen accounts together can still fill the 512 shared tickets.
- All measurements come from one laptop. The 3,000-writer burst was not repeated.
