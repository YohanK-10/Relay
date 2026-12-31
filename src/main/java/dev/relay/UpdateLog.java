package dev.relay;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

@Service
class UpdateLog {
    static final int CHECKPOINT = 32;
    // A document is at most 100,000 characters, so more than this is cheaper as one snapshot.
    private static final int MAX_CATCH_UP = 200_000;
    private static final long REBASE_BUDGET = TimeUnit.SECONDS.toNanos(4);
    private final JdbcClient jdbc;
    private final JdbcTemplate archive;
    private final YjsWorker worker;
    private final ApplicationEventPublisher events;
    private final TransactionTemplate transaction;
    private final Guests guests;

    UpdateLog(JdbcClient jdbc, JdbcTemplate archive, YjsWorker worker, ApplicationEventPublisher events,
              PlatformTransactionManager transactions, Guests guests) {
        this.jdbc = jdbc;
        this.archive = archive;
        this.worker = worker;
        this.events = events;
        this.guests = guests;
        this.transaction = new TransactionTemplate(transactions);
    }

    record Receipt(long version) {}
    record Changes(long version, String title, List<String> updates, String snapshot) {}
    record Edit(String author, UUID operationId, String delta) {}
    private record Applied(UUID operationId, long version, String author, String delta) {}
    private record Entry(long version, String title, String snapshot, String delta) {}

    // Role changes lock the same row for update. A revoked user cannot recover
    // an old success by replaying the operation id after their rights change.
    void requireWriter(String user, long workspace) {
        boolean allowed = jdbc.sql("""
                SELECT username FROM workspace_members
                WHERE workspace_id = ? AND username = ? AND role IN ('editor','owner') FOR SHARE
                """).params(workspace, user).query(String.class).optional().isPresent();
        if (!allowed) throw new AccessDeniedException("Writer membership required");
    }

    public List<Receipt> append(UUID id, List<Edit> edits) {
        if (edits.isEmpty() || edits.size() > CHECKPOINT) throw new IllegalArgumentException("Invalid batch size");
        var users = edits.stream().map(Edit::author).distinct().toList();
        // A batch is one document, so its writers share a workspace. A stranger who aims at
        // someone else's document fails this check and SaveQueue retries the others without them.
        long workspace = guests.workspaceOf(users.getFirst());
        checkWriters(users, workspace, false);
        var head = readHead(id, workspace);
        long start = System.nanoTime();
        // Restrict time spent rebasing, not the number of commits a fast peer
        // can make. Only a confirmed version mismatch permits another merge.
        while (true) {
            var batch = prepare(head, edits);
            if (batch.fresh().isEmpty()) return batch.receipts();
            if (System.nanoTime() - start >= REBASE_BUDGET) {
                throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Save deadline reached");
            }
            int next = CHECKPOINT - (int)(head.version() % CHECKPOINT);
            var result = worker.batch(head.content(), batch.fresh().stream().map(Edit::delta).toList(),
                    next <= batch.fresh().size() ? next : 0);
            var base = head;
            var newer = transaction.execute(status -> {
                checkWriters(users, workspace, true);
                if (commit(workspace, base, batch.fresh(), next, result)) return null;
                // We just checked all permissions. Read the new base now so
                // the losing server gets a head start on the next batch.
                return readHead(id, workspace);
            });
            if (newer == null) return batch.receipts();
            head = newer;
        }
    }

    private Document readHead(UUID id, long workspace) {
        return jdbc.sql("""
                SELECT id, title, content, version FROM documents
                WHERE workspace_id = ? AND id = ? AND trashed_at IS NULL
                """).params(workspace, id).query(Document.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    private void checkWriters(List<String> users, long workspace, boolean lock) {
        var allowed = jdbc.sql("""
                SELECT username FROM workspace_members
                WHERE workspace_id = :workspace AND username IN (:users) AND role IN ('editor','owner')
                ORDER BY username
                """ + (lock ? " FOR SHARE" : "")).param("workspace", workspace)
                .param("users", users).query(String.class).list();
        if (allowed.size() != users.size()) throw new AccessDeniedException("Writer membership required");
    }

    private record Batch(List<Edit> fresh, List<Receipt> receipts) {}

    private Batch prepare(Document head, List<Edit> edits) {
        // Revisions are immutable. Never mix a newer receipt into an older base.
        var seen = new HashMap<UUID, Applied>();
        jdbc.sql("""
                SELECT operation_id, version, author, y_update FROM document_revisions
                WHERE document_id = :doc AND version <= :head AND operation_id IN (:ids)
                """).param("doc", head.id()).param("head", head.version())
                .param("ids", edits.stream().map(Edit::operationId).toList())
                .query((r,i) -> new Applied(r.getObject(1,UUID.class),r.getLong(2),r.getString(3),r.getString(4)))
                .list().forEach(row -> seen.put(row.operationId(),row));
        var receipts = new ArrayList<Receipt>();
        var fresh = new ArrayList<Edit>();
        for (var edit : edits) {
            var applied = seen.get(edit.operationId());
            if (applied == null) {
                fresh.add(edit);
                applied = new Applied(edit.operationId(), head.version()+fresh.size(), edit.author(), edit.delta());
                seen.put(edit.operationId(),applied);
            } else if (!edit.author().equals(applied.author()) || !edit.delta().equals(applied.delta())) {
                throw new ResponseStatusException(HttpStatus.CONFLICT, "Operation id already used");
            }
            receipts.add(new Receipt(applied.version()));
        }
        return new Batch(fresh, receipts);
    }

    private boolean commit(long workspace, Document head, List<Edit> fresh, int next, YjsWorker.Result result) {
        UUID id = head.id();
        int changed = jdbc.sql("""
                UPDATE documents SET title = ?, content = ?, version = ?
                WHERE workspace_id = ? AND id = ? AND version = ? AND trashed_at IS NULL
                """).params(result.title(), result.content(), head.version()+fresh.size(),
                        workspace, id, head.version()).update();
        if (changed == 0) return false;
        var rows = new ArrayList<Object[]>();
        for (int i=0; i<fresh.size(); i++) {
            var edit = fresh.get(i);
            rows.add(new Object[]{id, head.version()+i+1, result.titles().get(i),
                    i+1 == next ? result.checkpoint() : null, edit.author(), edit.operationId(), edit.delta()});
        }
        archive.batchUpdate("""
                INSERT INTO document_revisions(document_id,version,title,content,author,operation_id,y_update)
                VALUES (?,?,?,?,?,?,?)
                """, rows);
        events.publishEvent(new DocumentStore.RevisionWritten(id, fresh.size()));
        return true;
    }

    @Transactional(readOnly = true)
    public Changes since(String user, UUID id, long after) {
        var head = jdbc.sql("""
                SELECT d.id,d.title,d.content,d.version FROM documents d
                JOIN workspace_members m ON m.workspace_id = d.workspace_id
                WHERE d.id = ? AND d.workspace_id = ? AND m.username = ? AND d.trashed_at IS NULL
                """).params(id, guests.workspaceOf(user), user).query(Document.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        if (after < 1 || after > head.version()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        long gap = head.version() - after;
        if (gap <= 64) {
            var deltas = jdbc.sql("""
                    SELECT y_update FROM (
                        SELECT version, y_update, sum(length(y_update)) OVER (ORDER BY version) AS total
                        FROM document_revisions
                        WHERE document_id = ? AND version > ? AND version <= ? AND y_update IS NOT NULL
                    ) recent WHERE total <= ? ORDER BY version
                    """).params(id, after, head.version(), MAX_CATCH_UP).query(String.class).list();
            if (deltas.size() == gap) return new Changes(head.version(), head.title(), deltas, null);
        }
        // A legacy full replacement, a large gap or very large edits require a fresh snapshot.
        return new Changes(head.version(), head.title(), List.of(), head.content());
    }

    Optional<Document> readRevision(String user, UUID id, long version) {
        var chain = jdbc.sql("""
                SELECT r.version,r.title,r.content,r.y_update FROM document_revisions r
                JOIN documents d ON d.id = r.document_id
                JOIN workspace_members m ON m.workspace_id = d.workspace_id
                WHERE d.workspace_id = ? AND d.id = ? AND m.username = ? AND r.version <= ? AND d.trashed_at IS NULL
                  AND r.version >= (SELECT max(version) FROM document_revisions
                       WHERE document_id = d.id AND version <= ? AND content IS NOT NULL)
                ORDER BY r.version LIMIT 33
                """).params(guests.workspaceOf(user),id,user,version,version)
                .query((r,i) -> new Entry(r.getLong(1),r.getString(2),r.getString(3),r.getString(4))).list();
        if (chain.isEmpty() || chain.getLast().version() != version) return Optional.empty();
        var base = chain.getFirst();
        if (version - base.version() != chain.size() - 1L || base.snapshot() == null) {
            throw new IllegalStateException("Revision chain incomplete");
        }
        String content = chain.size() == 1 ? base.snapshot() : worker.rebuild(user, base.snapshot(),
                chain.stream().skip(1).map(Entry::delta).toList()).content();
        return Optional.of(new Document(id, chain.getLast().title(), content, version));
    }
}
