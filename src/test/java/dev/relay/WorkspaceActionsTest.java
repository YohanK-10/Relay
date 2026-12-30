package dev.relay;

import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.web.server.ResponseStatusException;

import static org.assertj.core.api.Assertions.*;

class WorkspaceActionsTest {
    @Test
    void simultaneousFirstOpensShareOneSetAndTrashDoesNotResetIt() throws Exception {
        try (var db = LocalRelay.database(); var app = LocalRelay.start(db, 0);
             var pool = java.util.concurrent.Executors.newFixedThreadPool(8)) {
            var store = app.getBean(DocumentStore.class);
            var samples = List.of("A", "B", "C", "D").stream()
                    .map(title -> new DocumentStore.Sample(title, "Text")).toList();
            assertThatThrownBy(() -> store.initialize("eve", samples)).isInstanceOf(AccessDeniedException.class);
            var start = new java.util.concurrent.CyclicBarrier(8);
            var opens = java.util.stream.IntStream.range(0, 8).mapToObj(i -> pool.submit(() -> {
                start.await(15, java.util.concurrent.TimeUnit.SECONDS);
                return store.initialize(i % 2 == 0 ? "alice" : "sam", samples);
            })).toList();
            var first = opens.getFirst().get();
            assertThat(first).extracting(DocumentStore.Summary::title).containsExactlyInAnyOrder("A", "B", "C", "D");
            for (var open : opens) assertThat(open.get()).isEqualTo(first);
            for (var row : first) store.setTrashed("alice", row.id(), 1, true);
            assertThat(store.initialize("sam", samples)).isEmpty();
            assertThat(store.list("alice", true)).hasSize(4);
        }
    }

    @Test
    void trashPreservesHistoryRejectsStaleActionsAndBlocksWritesUntilRestored() throws Exception {
        try (var db = LocalRelay.database(); var app = LocalRelay.start(db, 0)) {
            var store = app.getBean(DocumentStore.class);
            var updates = app.getBean(UpdateLog.class);
            var id = store.create("alice", "Notes", "First").id();
            store.create("alice", "Other", "Second");
            var latest = store.update("sam", id, "Notes", "Revised", 1);
            var first = store.list("alice").getFirst();
            assertThat(first.id()).isEqualTo(id);
            assertThat(first.author()).isEqualTo("sam");
            assertThat(first.savedAt()).isNotNull();
            assertThatThrownBy(() -> store.setTrashed("eve", id, 2, true)).isInstanceOf(AccessDeniedException.class);
            assertThatThrownBy(() -> store.setTrashed("alice", id, 1, true)).isInstanceOf(ResponseStatusException.class);
            store.setTrashed("sam", id, 2, true);
            assertThat(store.list("alice")).hasSize(1);
            assertThat(store.list("alice", true)).containsExactly(first);
            assertThatThrownBy(() -> store.list("bob", true)).isInstanceOf(AccessDeniedException.class);
            assertThat(store.find("sam", id)).isEmpty();
            assertThat(store.revision("alice", id, 1)).isEmpty();
            assertThatThrownBy(() -> store.revisions("alice", id, null)).isInstanceOf(ResponseStatusException.class);
            assertThatThrownBy(() -> store.update("alice", id, "New", "X", 2)).isInstanceOf(ResponseStatusException.class);
            assertThatThrownBy(() -> updates.since("sam", id, 1)).isInstanceOf(ResponseStatusException.class);
            assertThatThrownBy(() -> updates.append(id, List.of(new UpdateLog.Edit("sam", UUID.randomUUID(), "x"))))
                    .isInstanceOf(ResponseStatusException.class);
            assertThatThrownBy(() -> store.setTrashed("eve", id, 2, false)).isInstanceOf(AccessDeniedException.class);
            store.setTrashed("alice", id, 2, false);
            assertThat(store.find("sam", id)).contains(latest);
            assertThat(store.revisions("sam", id, null)).hasSize(2);
            assertThat(store.list("alice", true)).isEmpty();
        }
    }

    @Test
    void invitationPreviewDoesNotConsumeLinkAndStaleCancelCannotRevokeReplacement() throws Exception {
        try (var db = LocalRelay.database(); var app = LocalRelay.start(db, 0)) {
            var accounts = app.getBean(Accounts.class);
            var invite = accounts.invite("alice", "taylor-smith", "editor");
            var preview = new Accounts.Preview("taylor-smith", "editor", "alice");
            assertThat(accounts.preview(invite.token())).isEqualTo(preview);
            var id = accounts.pending("alice").getFirst().invitationId();
            assertThatThrownBy(() -> accounts.pending("eve")).isInstanceOf(AccessDeniedException.class);
            assertThatThrownBy(() -> accounts.cancel("sam", id)).isInstanceOf(AccessDeniedException.class);
            assertThatThrownBy(() -> accounts.replace("sam", id)).isInstanceOf(AccessDeniedException.class);
            var replacement = accounts.replace("alice", id);
            assertThatThrownBy(() -> accounts.preview(invite.token())).isInstanceOf(ResponseStatusException.class);
            assertThatThrownBy(() -> accounts.cancel("alice", id)).isInstanceOf(ResponseStatusException.class);
            assertThat(accounts.preview(replacement.token())).isEqualTo(preview);
            accounts.cancel("alice", accounts.pending("alice").getFirst().invitationId());
            assertThat(accounts.pending("alice")).isEmpty();
            assertThatThrownBy(() -> accounts.accept(replacement.token(), "test-password"))
                    .isInstanceOf(ResponseStatusException.class);
        }
    }
}
