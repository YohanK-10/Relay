package dev.relay;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

@Repository
class DocumentStore {
    // The first API exposes only workspace 1. Membership is checked on every operation.
    static final long WORKSPACE = 1L;
    private final JdbcClient jdbc;
    private final ApplicationEventPublisher events;
    private final RelayMetrics metrics;
    private final UpdateLog updates;
    private final YjsWorker worker;
    private final TransactionTemplate transaction;

    DocumentStore(JdbcClient jdbc, ApplicationEventPublisher events, RelayMetrics metrics,
                  UpdateLog updates, YjsWorker worker, PlatformTransactionManager transactions) {
        this.jdbc = jdbc;
        this.events = events;
        this.metrics = metrics;
        this.updates = updates;
        this.worker = worker;
        this.transaction = new TransactionTemplate(transactions);
    }

    record RevisionWritten(UUID id, int count) {
        RevisionWritten(UUID id) { this(id, 1); }
    }
    record Member(String username, String role) {}
    record Summary(UUID id, String title, long version, String author, OffsetDateTime savedAt) {}
    record Revision(long version, String title, String author, OffsetDateTime savedAt) {}

    Member member(String username) {
        return jdbc.sql("SELECT username, role FROM workspace_members WHERE workspace_id = ? AND username = ?")
                .params(WORKSPACE, username)
                .query(Member.class).optional()
                .orElseThrow(() -> new AccessDeniedException("Workspace membership required"));
    }

    List<Summary> list(String username) {
        return list(username, false);
    }

    List<Summary> list(String username, boolean trash) {
        member(username); // Distinguish an outsider from a member of an empty workspace.
        return jdbc.sql("""
                SELECT d.id, d.title, d.version, r.author, r.saved_at FROM documents d
                JOIN document_revisions r ON r.document_id = d.id AND r.version = d.version
                JOIN workspace_members m ON m.workspace_id = d.workspace_id
                WHERE d.workspace_id = ? AND m.username = ? AND (d.trashed_at IS NOT NULL) = ?
                ORDER BY COALESCE(d.trashed_at, r.saved_at) DESC, d.id
                """)
                .params(WORKSPACE, username, trash)
                .query(Summary.class).list();
    }

    void setTrashed(String username, UUID id, long version, boolean trash) {
        transaction.executeWithoutResult(status -> {
            updates.requireWriter(username);
            int changed = jdbc.sql("""
                    UPDATE documents SET trashed_at = CASE WHEN ? THEN clock_timestamp() ELSE NULL END
                    WHERE workspace_id = ? AND id = ? AND version = ? AND (trashed_at IS NULL) = ?
                    """).params(trash, WORKSPACE, id, version, trash).update();
            if (changed != 1) throw new ResponseStatusException(HttpStatus.CONFLICT, "Document changed");
            events.publishEvent(new RevisionWritten(id, 0));
        });
    }

    private static boolean isYjs(String content) {
        return content.startsWith("y1:");
    }

    /**
     * Checks the content before a transaction starts, so a slow worker holds no
     * connection or lock. The check reads nothing that a later commit could change.
     * Returns the title inside a Yjs state, which every later save would store anyway.
     */
    private String checkedTitle(String username, String title, String content) {
        if (!worker.enabled() || !isYjs(content)) return title;
        updates.requireWriter(username); // The transaction checks again under its lock.
        return worker.check(username, content).title();
    }

    record Sample(String title, String content) {}

    List<Summary> initialize(String username, List<Sample> samples) {
        updates.requireWriter(username);
        var checked = samples.stream().map(sample -> new Sample(
                checkedTitle(username, sample.title(), sample.content()), sample.content())).toList();
        return transaction.execute(status -> {
            // Serialize first opens across browsers and application instances.
            // Check in a separate statement after acquiring the lock so we
            // see the preceding transaction's commit, including trashed notes.
            jdbc.sql("SELECT id FROM workspaces WHERE id = ? FOR UPDATE")
                    .param(WORKSPACE).query(Long.class).single();
            updates.requireWriter(username);
            boolean populated = jdbc.sql("SELECT EXISTS (SELECT 1 FROM documents WHERE workspace_id = ?)")
                    .param(WORKSPACE).query(Boolean.class).single();
            if (!populated) {
                for (var sample : checked) insert(username, sample.title(), sample.content());
            }
            return list(username);
        });
    }

    public Document create(String username, String title, String content) {
        String checked = checkedTitle(username, title, content);
        return transaction.execute(status -> insert(username, checked, content));
    }

    private Document insert(String username, String title, String content) {
        updates.requireWriter(username);
        Document created = jdbc.sql("""
                INSERT INTO documents (workspace_id, id, title, content)
                SELECT workspace_id, ?, ?, ?
                FROM workspace_members
                WHERE workspace_id = ? AND username = ? AND role IN ('owner', 'editor')
                RETURNING id, title, content, version
                """)
                .params(UUID.randomUUID(), title, content, WORKSPACE, username)
                .query(Document.class).optional()
                .orElseThrow(() -> new AccessDeniedException("Write access required"));
        return archive(username, created);
    }

    // Both callers hold the document row in the same transaction. An archive
    // failure rolls the write back, so a saved version always has a snapshot.
    private Document archive(String username, Document saved) {
        jdbc.sql("""
                INSERT INTO document_revisions (document_id, version, title, content, author)
                VALUES (?, ?, ?, ?, ?)
                """)
                .params(saved.id(), saved.version(), saved.title(), saved.content(), username)
                .update();
        events.publishEvent(new RevisionWritten(saved.id()));
        return saved;
    }

    List<Revision> revisions(String username, UUID id, Long before) {
        List<Revision> page = jdbc.sql("""
                SELECT r.version, r.title, r.author, r.saved_at
                FROM document_revisions r
                JOIN documents d ON d.id = r.document_id
                JOIN workspace_members m ON m.workspace_id = d.workspace_id
                WHERE d.workspace_id = ? AND d.id = ? AND m.username = ?
                  AND d.trashed_at IS NULL AND r.version < ?
                ORDER BY r.version DESC LIMIT 30
                """)
                .params(WORKSPACE, id, username, before == null ? Long.MAX_VALUE : before)
                .query(Revision.class).list();
        // An exhausted cursor is valid only for a document the caller can see.
        if (page.isEmpty() && find(username, id).isEmpty()) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        return page;
    }

    Optional<Document> revision(String username, UUID id, long version) {
        return updates.readRevision(username, id, version);
    }

    Optional<Document> find(String username, UUID id) {
        return jdbc.sql("""
                SELECT d.id, d.title, d.content, d.version FROM documents d
                JOIN workspace_members m ON m.workspace_id = d.workspace_id
                WHERE d.workspace_id = ? AND d.id = ? AND m.username = ? AND d.trashed_at IS NULL
                """)
                .params(WORKSPACE, id, username)
                .query(Document.class).optional();
    }

    public Document update(String username, UUID id, String title, String content, long version) {
        String checked = checkedTitle(username, title, content);
        return transaction.execute(status -> replace(username, id, checked, content, version));
    }

    private Document replace(String username, UUID id, String title, String content, long version) {
        updates.requireWriter(username);
        // Check the version and permission in the write itself. Two racing clients
        // using the same version cannot both replace the document.
        var saved = jdbc.sql("""
                UPDATE documents AS d
                SET title = ?, content = ?, version = d.version + 1
                FROM workspace_members m
                WHERE d.workspace_id = ? AND d.id = ? AND d.version = ? AND d.trashed_at IS NULL
                  AND m.workspace_id = d.workspace_id AND m.username = ?
                  AND m.role IN ('owner', 'editor')
                  AND (? OR left(d.content, 3) <> 'y1:')
                RETURNING d.id, d.title, d.content, d.version
                """)
                .params(title, content, WORKSPACE, id, version, username, isYjs(content))
                .query(Document.class).optional();
        if (saved.isPresent()) {
            return archive(username, saved.get());
        }

        // Diagnose a rejected write without disclosing document existence to outsiders.
        if (member(username).role().equals("viewer")) {
            throw new AccessDeniedException("Write access required");
        }
        var current = find(username, id)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        // Open editors merge Yjs states and cannot read plain text in their place.
        if (current.version() == version && isYjs(current.content()) && !isYjs(content)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Document requires Yjs content");
        }
        // The commit may have succeeded even though the response was lost.
        // Only acknowledge the exact successor by this writer, never an old
        // match from history or a different author's identical change.
        var retry = jdbc.sql("""
                SELECT d.id, d.title, d.content, d.version FROM documents d
                JOIN document_revisions r ON r.document_id = d.id AND r.version = d.version
                JOIN workspace_members m ON m.workspace_id = d.workspace_id AND m.username = r.author
                WHERE d.id = ? AND d.workspace_id = ? AND r.author = ? AND d.trashed_at IS NULL
                  AND m.role IN ('owner','editor') AND d.version - 1 = ?
                  AND d.title = ? AND d.content = ?
                """).params(id, WORKSPACE, username, version, title, content).query(Document.class).optional();
        if (retry.isPresent()) return retry.get();
        metrics.conflict();
        throw new ResponseStatusException(HttpStatus.CONFLICT, "Document changed since the last read");
    }
}
