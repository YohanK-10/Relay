package dev.relay;

import io.zonky.test.db.postgres.embedded.EmbeddedPostgres;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class StoredFormatTest {
    private EmbeddedPostgres db;
    private FakeWorker worker;
    private ServletWebServerApplicationContext app;
    private DocumentStore store;

    @BeforeEach
    void start() throws Exception {
        db = LocalRelay.database();
        worker = new FakeWorker(2);
        app = LocalRelay.start(db, 0, null, worker.url());
        store = app.getBean(DocumentStore.class);
    }

    @AfterEach
    void stop() throws Exception {
        app.close();
        worker.close();
        db.close();
    }

    private void expect(HttpStatus status, String content, long version, java.util.UUID id) {
        assertThatThrownBy(() -> store.update("sam", id, "Replaced", content, version))
                .isInstanceOfSatisfying(ResponseStatusException.class,
                        e -> assertThat(e.getStatusCode()).isEqualTo(status));
    }

    @Test
    void plainTextCannotReplaceAYjsDocumentButOlderPlainNotesStillUpgradeOnce() {
        var note = store.create("alice", "Merged", "y1:base");
        expect(HttpStatus.BAD_REQUEST, "plain text", 1, note.id());
        expect(HttpStatus.CONFLICT, "plain text", 7, note.id());
        assertThat(store.find("alice", note.id())).contains(note);
        assertThat(store.revisions("alice", note.id(), null)).hasSize(1);

        var legacy = store.create("alice", "Legacy", "First");
        assertThat(store.update("sam", legacy.id(), "Legacy", "Second", 1).content()).isEqualTo("Second");
        assertThat(store.update("sam", legacy.id(), "Merged", "y1:upgraded", 2).version()).isEqualTo(3);
        expect(HttpStatus.BAD_REQUEST, "Third", 3, legacy.id());
        assertThat(store.revision("alice", legacy.id(), 1).orElseThrow().content()).isEqualTo("First");
        assertThat(store.revision("alice", legacy.id(), 2).orElseThrow().content()).isEqualTo("Second");
    }

    @Test
    void theStoredTitleIsTheOneInsideTheYjsDocument() {
        var note = store.create("alice", "Something else", "y1:base");
        assertThat(note.title()).isEqualTo("Merged");
        var saved = store.update("sam", note.id(), "Another", "y1:next", 1);
        assertThat(saved.title()).isEqualTo("Merged");
        // An exact retry after a lost response must still find its own commit.
        assertThat(store.update("sam", note.id(), "Another", "y1:next", 1)).isEqualTo(saved);
        assertThat(store.revisions("alice", note.id(), null)).extracting(DocumentStore.Revision::title)
                .containsExactly("Merged", "Merged");
    }
}
