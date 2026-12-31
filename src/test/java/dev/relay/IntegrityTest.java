package dev.relay;

import io.zonky.test.db.postgres.embedded.EmbeddedPostgres;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.stream.LongStream;
import java.util.stream.Stream;
import javax.sql.DataSource;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.web.server.ResponseStatusException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;
import static org.mockito.Mockito.*;

// Each test creates its own document. Share the temporary database and Spring
// context, but run serially because one test replaces the running application.
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
@Execution(ExecutionMode.SAME_THREAD)
class IntegrityTest {
    private final String ownerPassword = UUID.randomUUID().toString();
    private final String editorPassword = UUID.randomUUID().toString();
    private EmbeddedPostgres db;
    private ServletWebServerApplicationContext app;
    private JdbcTemplate jdbc;
    private DocumentStore store;
    private URI api;

    @BeforeAll
    void start() throws Exception {
        db = LocalRelay.database();
        boot(ownerPassword);
        var accounts = app.getBean(Accounts.class);
        var invitation = accounts.invite("alice", "casey", "editor");
        accounts.accept(invitation.token(), editorPassword);
    }

    private void boot(String bootstrapPassword) {
        app = LocalRelay.start(db, 0, bootstrapPassword);
        jdbc = app.getBean(JdbcTemplate.class);
        store = app.getBean(DocumentStore.class);
        api = URI.create("http://127.0.0.1:" + app.getWebServer().getPort() + "/api/");
    }

    @AfterAll
    void stop() throws Exception {
        try {
            if (app != null) app.close();
        } finally {
            if (db != null) db.close();
        }
    }

    @Test
    void failingSecondArchiveRowRollsBackHeadAndEarlierReceiptsThenExactReplayIsStable() {
        var doc = store.create("alice", "Original", "base");
        var first = new UpdateLog.Edit("alice", UUID.randomUUID(), "y1:first");
        var second = new UpdateLog.Edit("casey", UUID.randomUUID(), "y1:second");
        var worker = mock(YjsWorker.class);
        when(worker.batch("base", List.of(first.delta(),second.delta()),0))
                .thenReturn(new YjsWorker.Result("Final","y1:merged",List.of("First","Final"),null));
        var log = new UpdateLog(app.getBean(JdbcClient.class),jdbc,worker,app,
                app.getBean(PlatformTransactionManager.class), app.getBean(Guests.class));
        var edits = List.of(first,first,second);
        jdbc.execute("ALTER TABLE document_revisions ADD CONSTRAINT reject_second CHECK (y_update <> 'y1:second')");
        try {
            assertThatThrownBy(() -> log.append(doc.id(), edits))
                    .isInstanceOf(DataIntegrityViolationException.class);
            assertThat(store.find("alice",doc.id())).contains(doc);
            assertThat(store.revisions("alice",doc.id(),null)).hasSize(1);
        } finally {
            jdbc.execute("ALTER TABLE document_revisions DROP CONSTRAINT reject_second");
        }
        var receipts = log.append(doc.id(), edits);
        assertThat(receipts).extracting(UpdateLog.Receipt::version).containsExactly(2L,2L,3L);
        var replay = log.append(doc.id(), List.of(second,first));
        assertThat(replay).extracting(UpdateLog.Receipt::version).containsExactly(3L,2L);
        var impersonation = new UpdateLog.Edit("casey",first.operationId(),first.delta());
        assertThatThrownBy(() -> log.append(doc.id(), List.of(impersonation)))
                .isInstanceOfSatisfying(ResponseStatusException.class, e -> assertThat(e.getStatusCode()).isEqualTo(HttpStatus.CONFLICT));
        var denied = new UpdateLog.Edit("bob",UUID.randomUUID(),"y1:other");
        assertThatThrownBy(() -> log.append(doc.id(), List.of(first,denied)))
                .isInstanceOf(AccessDeniedException.class);
        var history = store.revisions("alice",doc.id(),null);
        assertThat(history).extracting(DocumentStore.Revision::title).containsExactly("Final","First","Original");
        assertThat(history).extracting(DocumentStore.Revision::author).containsExactly("casey","alice","alice");
        assertThat(store.find("alice",doc.id()).orElseThrow().version()).isEqualTo(3);
        verify(worker,times(2)).batch(anyString(),anyList(),anyInt());
    }

    @Test
    void competingReplicaWinsDuringMergeAndRetryRebuildsOnlyTheRemainingEdits() {
        var doc = store.create("alice", "Initial", "y1:start");
        var same = new UpdateLog.Edit("alice", UUID.randomUUID(), "y1:same");
        var other = new UpdateLog.Edit("casey", UUID.randomUUID(), "y1:other");
        var worker = mock(YjsWorker.class);
        var log = new UpdateLog(app.getBean(JdbcClient.class), jdbc, worker, app,
                app.getBean(PlatformTransactionManager.class), app.getBean(Guests.class));
        when(worker.batch("y1:start", List.of("y1:same"), 0))
                .thenReturn(new YjsWorker.Result("Winner", "y1:winner", List.of("Winner"), null));
        when(worker.batch("y1:start", List.of("y1:same", "y1:other"), 0)).thenAnswer(call -> {
            assertThat(log.append(doc.id(), List.of(same))).containsExactly(new UpdateLog.Receipt(2));
            return new YjsWorker.Result("Stale", "y1:stale", List.of("Same","Stale"), null);
        });
        when(worker.batch("y1:winner", List.of("y1:other"), 0))
                .thenReturn(new YjsWorker.Result("Rebased", "y1:rebased", List.of("Rebased"), null));
        var result = log.append(doc.id(), List.of(same, other, same));
        assertThat(result).extracting(UpdateLog.Receipt::version).containsExactly(2L, 3L, 2L);
        assertThat(store.find("alice", doc.id()).orElseThrow().content()).isEqualTo("y1:rebased");
        assertThat(store.revisions("alice", doc.id(), null)).extracting(DocumentStore.Revision::title)
                .containsExactly("Rebased", "Winner", "Initial");
        verify(worker, times(3)).batch(anyString(), anyList(), anyInt());
    }

    @Test
    void fastCompetitorCannotExhaustTheSaveByWinningSixteenQuickRaces() {
        var doc = store.create("alice", "Race", "y1:1");
        var edit = new UpdateLog.Edit("casey", UUID.randomUUID(), "y1:pending");
        var worker = mock(YjsWorker.class);
        var log = new UpdateLog(app.getBean(JdbcClient.class), jdbc, worker, app,
                app.getBean(PlatformTransactionManager.class), app.getBean(Guests.class));
        when(worker.batch(anyString(), eq(List.of(edit.delta())), eq(0))).thenAnswer(call -> {
            String base = call.getArgument(0);
            int version = Integer.parseInt(base.substring(3));
            if (version <= 16) store.update("alice", doc.id(), "Race", "y1:"+(version+1), version);
            return new YjsWorker.Result("Done", "y1:from-"+version, List.of("Done"), null);
        });
        assertThat(log.append(doc.id(), List.of(edit))).containsExactly(new UpdateLog.Receipt(18));
        assertThat(store.find("alice", doc.id()).orElseThrow().content()).isEqualTo("y1:from-17");
        verify(worker, times(17)).batch(anyString(), anyList(), anyInt());
    }

    @Test
    void archiveFailureRollsBackBothCreatesAndUpdatesAndLeavesTheVersionRetryable() {
        var original = store.create("alice", "Initial", "Committed");
        // Only the archive table rejects this payload. The documents write has
        // already succeeded inside the transaction when PostgreSQL raises 23514.
        jdbc.execute("""
                ALTER TABLE document_revisions ADD CONSTRAINT test_archive_failure
                CHECK (content <> 'force archive failure')
                """);
        try {
            assertThatThrownBy(() -> store.create("alice", "Ghost", "force archive failure"))
                    .isInstanceOf(DataIntegrityViolationException.class).hasMessageContaining("test_archive_failure");
            assertThatThrownBy(() -> store.update("casey", original.id(), "Lost", "force archive failure", 1))
                    .isInstanceOf(DataIntegrityViolationException.class).hasMessageContaining("test_archive_failure");
        } finally {
            jdbc.execute("ALTER TABLE document_revisions DROP CONSTRAINT test_archive_failure");
        }
        assertThat(jdbc.queryForObject("SELECT count(*) FROM documents WHERE title = 'Ghost'", Long.class)).isZero();
        assertThat(store.find("alice", original.id())).contains(original);
        assertThat(store.revisions("alice", original.id(), null)).extracting(DocumentStore.Revision::version)
                .containsExactly(1L);
        var retry = store.update("casey", original.id(), "Retry", "Committed again", 1);
        assertThat(retry.version()).isEqualTo(2);
        assertThat(store.revision("alice", original.id(), 2)).contains(retry);
    }

    @Test
    void twoTransactionsWaitingOnTheSameVersionProduceOneWinnerAndOneConflict() throws Exception {
        var id = store.create("alice", "Contested", "Before").id();
        // Hold the row until BOTH independent transactions are actually waiting
        // inside PostgreSQL. Releasing two Java threads together alone would allow
        // a fast first write to finish before the second even reached the database.
        try (var pool = Executors.newFixedThreadPool(2);
             var gate = app.getBean(DataSource.class).getConnection();
             var lock = gate.prepareStatement("SELECT id FROM documents WHERE id = ? FOR UPDATE")) {
            gate.setAutoCommit(false);
            lock.setObject(1, id);
            try (var row = lock.executeQuery()) {
                assertThat(row.next()).isTrue();
            }
            var a = pool.submit(() -> compete("alice", id));
            var b = pool.submit(() -> compete("casey", id));
            try {
                await().atMost(Duration.ofSeconds(10)).untilAsserted(() ->
                        assertThat(jdbc.queryForObject("""
                                SELECT count(*) FROM pg_stat_activity
                                WHERE datname = current_database() AND wait_event_type = 'Lock'
                                AND backend_type = 'client backend'
                                """, Long.class)).isEqualTo(2));
            } finally {
                gate.rollback();
            }
            var outcomes = List.of(a.get(10, TimeUnit.SECONDS), b.get(10, TimeUnit.SECONDS));
            assertThat(outcomes).containsOnlyOnce("conflict");
            String winner = outcomes.stream().filter(name -> !name.equals("conflict")).findFirst().orElseThrow();
            var expected = new Document(id, "By " + winner, winner + " won", 2);
            assertThat(store.find("alice", id)).contains(expected);
            assertThat(store.revision("alice", id, 2)).contains(expected);
            var revisions = store.revisions("alice", id, null);
            assertThat(revisions).extracting(DocumentStore.Revision::version).containsExactly(2L, 1L);
            assertThat(revisions.getFirst().author()).isEqualTo(winner);
        }
    }

    private String compete(String user, UUID id) {
        try {
            store.update(user, id, "By " + user, user + " won", 1);
            return user;
        } catch (ResponseStatusException rejected) {
            assertThat(rejected.getStatusCode()).isEqualTo(HttpStatus.CONFLICT);
            return "conflict";
        }
    }

    @Test
    void lostAcknowledgementCanReplayOnlyTheLatestExactWriteByItsAuthor() {
        var id = store.create("alice", "Original", "Draft").id();
        var saved = store.update("casey", id, "Approved", "First change", 1);
        assertThat(saved.version()).isEqualTo(2);
        // Simulate a lost HTTP response. The client still has the old base version.
        assertThat(store.update("casey", id, "Approved", "First change", 1)).isEqualTo(saved);
        assertThat(store.revisions("alice", id, null)).extracting(DocumentStore.Revision::version)
                .containsExactly(2L, 1L);
        expectConflict("alice", id, "Approved", "First change", 1);
        expectConflict("casey", id, "Renamed", "First change", 1);
        expectConflict("casey", id, "Approved", "Different body", 1);

        var latest = store.update("alice", id, "Approved", "Second change", 2);
        expectConflict("casey", id, "Approved", "First change", 1);
        // Even a payload equal to the latest state needs the right base version.
        expectConflict("alice", id, "Approved", "Second change", 1);
        assertThat(store.find("casey", id)).contains(latest);
        var history = store.revisions("alice", id, null);
        assertThat(history).extracting(DocumentStore.Revision::version).containsExactly(3L, 2L, 1L);
        assertThat(history).extracting(DocumentStore.Revision::author).containsExactly("alice", "casey", "alice");
    }

    private void expectConflict(String actor, UUID id, String title, String body, long version) {
        assertThatThrownBy(() -> store.update(actor, id, title, body, version))
                .isInstanceOfSatisfying(ResponseStatusException.class,
                        ex -> assertThat(ex.getStatusCode()).isEqualTo(HttpStatus.CONFLICT));
    }

    @Test
    void newCommitBetweenHistoryPagesCannotShiftTheCursorOrRepeatAnEntry() {
        var id = store.create("alice", "Log", "Entry 1").id();
        for (long version = 1; version <= 60; version++) {
            store.update("alice", id, "Log", "Entry " + (version + 1), version);
        }
        var first = store.revisions("casey", id, null);
        assertThat(first).hasSize(30);
        store.update("alice", id, "Log", "Entry 62", 61);
        var second = store.revisions("casey", id, first.getLast().version());
        assertThat(second).hasSize(30);
        var last = store.revisions("casey", id, second.getLast().version());
        assertThat(last).hasSize(1);
        var versions = Stream.of(first, second, last).flatMap(List::stream)
                .map(DocumentStore.Revision::version).toList();
        assertThat(versions).containsExactlyElementsOf(LongStream.rangeClosed(1, 61)
                .map(v -> 62 - v).boxed().toList());
        assertThat(store.revisions("casey", id, last.getLast().version())).isEmpty();
        assertThat(store.revisions("casey", id, null).getFirst().version()).isEqualTo(62);
    }

    @Test
    void workspaceOwnerCannotUseAnExistingForeignIdToReadHistorySubscribeOrOverwrite() throws Exception {
        var foreign = UUID.randomUUID();
        jdbc.update("INSERT INTO documents (workspace_id, id, title, content) VALUES (2, ?, 'Private', 'Hidden')",
                foreign);
        jdbc.update("""
                INSERT INTO document_revisions (document_id, version, title, content, author)
                VALUES (?, 1, 'Private', 'Hidden', 'bob')
                """, foreign);
        var local = store.create("alice", "Visible", "Public");
        try (var owner = new AccountTest.Browser(api)) {
            owner.login("alice", ownerPassword, 204);
            assertThat(owner.get("documents", 200).findValuesAsText("id"))
                    .contains(local.id().toString()).doesNotContain(foreign.toString());
            for (String endpoint : List.of("", "/revisions", "/revisions?before=1", "/revisions/1", "/live-ticket")) {
                owner.get("documents/" + foreign + endpoint, 404);
            }
        }
        assertThatThrownBy(() -> store.update("alice", foreign, "Changed", "Overwritten", 1))
                .isInstanceOfSatisfying(ResponseStatusException.class,
                        ex -> assertThat(ex.getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND));
        assertThat(jdbc.queryForObject("SELECT content FROM documents WHERE id = ?", String.class, foreign))
                .isEqualTo("Hidden");
    }

    @Test
    void restartPreservesAccountsRolesAndSavedEditButInvalidatesBothSessions() throws Exception {
        String oldOwner;
        String oldEditor;
        String path;
        Document saved;
        try (var owner = new AccountTest.Browser(api); var editor = new AccountTest.Browser(api)) {
            owner.login("alice", ownerPassword, 204);
            editor.login("casey", editorPassword, 204);
            var created = owner.post("documents", Map.of("title", "Durable", "content", "Draft"), 201);
            var id = UUID.fromString(created.required("id").asText());
            saved = store.update("casey", id, "Durable", "Before restart", 1);
            path = "documents/" + id;
            owner.get(path, 200);
            editor.get(path + "/live-ticket", 200);
            oldOwner = owner.sessionCookie();
            oldEditor = editor.sessionCookie();
        }
        app.close();
        boot(UUID.randomUUID().toString()); // Reboot must not reset Alice's persisted password.
        try (var replay = HttpClient.newHttpClient()) {
            for (String cookie : List.of(oldOwner, oldEditor)) {
                for (String endpoint : List.of(path, path + "/live-ticket")) {
                    var request = HttpRequest.newBuilder(api.resolve(endpoint)).timeout(Duration.ofSeconds(10))
                            .header("Cookie", cookie).GET().build();
                    assertThat(replay.send(request, HttpResponse.BodyHandlers.discarding()).statusCode())
                            .as("pre-restart cookie accessing %s", endpoint).isEqualTo(401);
                }
            }
        }
        try (var owner = new AccountTest.Browser(api); var editor = new AccountTest.Browser(api)) {
            owner.login("alice", ownerPassword, 204);
            editor.login("casey", editorPassword, 204);
            assertThat(owner.get("me", 200).required("role").asText()).isEqualTo("owner");
            assertThat(editor.get("me", 200).required("role").asText()).isEqualTo("editor");
            var reopened = owner.get(path, 200);
            assertThat(reopened.required("version").asLong()).isEqualTo(saved.version());
            assertThat(reopened.required("content").asText()).isEqualTo(saved.content());
            assertThat(editor.get(path + "/revisions/2", 200)).isEqualTo(reopened);
            editor.get(path + "/live-ticket", 200);
        }
    }
}
