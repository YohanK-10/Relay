# Overload probe

## Can a second document still save?

[isolation.mjs](isolation.mjs) compares 40 sequential saves on a quiet note with 40 on a different note while 100 other editors each save 20 times on one shared note. The editors have separate authenticated HTTP sessions. Each sends the next edit as soon as the previous receipt arrives. Every receipt must be unique and consecutive within its document. A newly signed-in viewer checks the final version and every fixed-width marker exactly once on all three documents. Check `independentFinishedDuringLoad` to distinguish progress during the burst from catching up afterwards.

Use an isolated database. Start the private stack with local credentials from `node ops/bootstrap.mjs`, a built jar and the bundled worker. The driver creates 101 editors and a viewer, and stores synthetic credentials under the ignored `.local/` directory.

```powershell
$env:WRITER_PORT='18801'
$env:LIMITS_PROJECT='relay-review-integration'
$settings=@('compose','-p',$env:LIMITS_PROJECT,'-f','compose.yaml','-f','bench/compose.writers.yaml','-f','bench/compose.paced.yaml')
docker @settings up -d --wait --wait-timeout 210 proxy
node --env-file=.env web/delta-test.mjs --interrupt-worker
node --env-file=.env bench/isolation.mjs warm
foreach ($run in 1,2,3) { node --env-file=.env bench/isolation.mjs "versioned-$run" }
docker @settings stop
```

The report in `evidence/isolation-LABEL.json` measures HTTP acknowledgement time from the client. A closed loop can slow its own request rate. For fixed-rate peer visibility, use [paced.mjs](../web/paced.mjs).

## Overload scenarios

[limits.mjs](limits.mjs) measures how one slow dependency or one busy member affects everyone else. It pauses the merge worker, so use only a disposable Compose stack whose project name starts with `relay-review-`. It refuses other names and accepts only port 18801.

```powershell
docker compose -p relay-review-local -f compose.yaml -f bench/compose.writers.yaml up -d --wait --wait-timeout 200 proxy
$env:WRITER_PORT='18801'
$env:LIMITS_PROJECT='relay-review-local'
node --env-file=.env bench/limits.mjs after
docker compose -p relay-review-local -f compose.yaml -f bench/compose.writers.yaml stop
```

Results go to `evidence/limits-LABEL.json`. The first run creates 520 synthetic accounts. All scenarios except `single` run by default. Set `LIMITS_RUN` to a comma-separated list to choose.

| Scenario | What it does |
|---|---|
| `notes` | Pauses the worker for about three seconds while 20 notes save through server A. Probes `/api/session` and `/api/documents` on A every 100 ms. |
| `burst` | The same pause with up to 230 writers on one note, more than Tomcat's 200 request threads. |
| `history` | One viewer keeps 150 requests open for an old revision of a large note while an editor saves another note 40 times. Then checks whether server B can still save. |
| `single` | A healthy worker with 100 writers making 20 edits each on one note. Repeats four times. |
| `multi` | A healthy worker with one writer per note on 8, 40 and 80 notes for eight seconds each. |

Each writer sends its next edit only after the last one is confirmed and retries the same operation on failure. Results come from one laptop that also runs the database, both servers and this driver. Compare builds only from alternating runs on an otherwise idle machine.
