# Recovery drill · An acknowledged edit during a notification outage

This is a fault injection on one laptop. The failures were deliberate. The [browser scenario](../web/failover.mjs) and [restart check](../web/restart.mjs) record their results separately.

## Symptom

During the Redis outage, a writer on B saw **Saved** while a reader on A still had the previous text. Later, stopping A invalidated its users' sessions while B continued serving the journal.

## Sequence

| Event | Observation |
|---|---|
| Three writers join one document through Caddy | Two connect to A and one to B. The roster matches in all three windows. |
| Stop Redis and save on B | A caught up while Redis was still stopped. The harness observed the sentence 3,074 ms after starting the edit. That interval includes browser actions and screenshot capture. |
| Bring back Redis | Both replicas see the same writers again. |
| Disconnect Casey and close the tab | The pending sentence exists only in Casey's browser profile. |
| Confirm revision 5 and stop A | A retained cookie receives 401 for both a document read and a new socket ticket. B still returns the exact acknowledged snapshot. |
| Sign back in on B | Casey's draft merges into revision 6. All four sentences appear exactly once for each writer and a fresh viewer. The viewer's PUT returns 403 and the document stays unchanged. |
| Restart both applications, Redis and PostgreSQL together | After a new login the full document and six history entries match the earlier read. The previous session cannot read or subscribe. |

## Diagnosis and trade-off

The PostgreSQL transaction commits the document and its revision together. The publisher subsequently puts a short hint on a bounded queue. During a Redis outage, remote listeners may never hear about a successful save. A state refresh rechecks the database and prompts a client that fell behind to fetch the changes. An eight-second heartbeat does this even when nobody edits. Other events can trigger an earlier refresh. There is no strict delivery deadline.

Caddy can move a browser to another server, but only the original process knows its login and live tickets. A new login preserves isolation across a failover. Pending work remains scoped by username and document on the device. Shared session storage could reduce sign-in friction but would also have to coordinate logout and socket revocation.

## Regression checks

- [Raw outage run](failover.json) and [restart record](restart.json)
- [Silent, captioned walkthrough](Failover.mp4)
- [Grafana capture during load](dashboard.png)
- [Storage faults](../web/drafts-test.mjs) include losing only the HTTP response after PostgreSQL commits.
- [Database integrity](../src/test/java/dev/relay/IntegrityTest.java) includes deliberately failing the archive insert and holding two real transactions on the same row before allowing either to proceed.

As a test sensitivity check, a disposable source copy changed the last-write retry condition from exact equality to an inequality allowing older bases. The replay test failed because an old request no longer raised the expected conflict. The release retained equality and passed the full suite.

The database restart reused a healthy disk volume. This does not demonstrate recovery from disk loss, a sudden power cut or failure of the proxy.
