package dev.relay;

import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.access.AccessDeniedException;

import static org.assertj.core.api.Assertions.*;
import static org.awaitility.Awaitility.await;

/** Leave a real HTTP merge in flight while an independent PostgreSQL transaction runs. */
@Timeout(60)
class MergeIsolationTest {
    @Test
    void slowMergeAllowsAnotherNoteAndRevocationAndCannotCommitAfterRevocation() throws Exception {
        try (var db = LocalRelay.database(); var worker = new FakeWorker(4);
             var app = LocalRelay.start(db, 0, null, worker.url());
             var tasks = Executors.newVirtualThreadPerTaskExecutor()) {
            var store = app.getBean(DocumentStore.class);
            var queue = app.getBean(SaveQueue.class);
            var jdbc = app.getBean(JdbcTemplate.class);
            var slow = store.create("alice", "First", "y1:first");
            var quiet = store.create("alice", "Second", "Plain text");
            var edit = new UpdateLog.Edit("sam", UUID.randomUUID(), "y1:pending");
            worker.stall = new CountDownLatch(1);
            var pending = tasks.submit(() -> queue.submit(slow.id(), edit));
            try {
                await().until(() -> worker.active.get() == 1);
                // NOWAIT fails immediately if the HTTP request is retaining either row.
                jdbc.queryForObject("SELECT version FROM documents WHERE id=? FOR UPDATE NOWAIT", Long.class, slow.id());
                jdbc.queryForObject("SELECT role FROM workspace_members WHERE workspace_id=1 AND username='sam' FOR UPDATE NOWAIT", String.class);
                assertThat(jdbc.update("UPDATE workspace_members SET role='viewer' WHERE workspace_id=1 AND username='sam'")).isOne();
                assertThat(store.update("alice", quiet.id(), "Quiet", "Still editable", 1).version()).isEqualTo(2);
                assertThat(pending.isDone()).isFalse();
            } finally {
                worker.stall.countDown();
            }
            assertThatThrownBy(() -> pending.get(5, TimeUnit.SECONDS)).hasCauseInstanceOf(AccessDeniedException.class);
            assertThat(store.find("alice", slow.id())).contains(slow);
            assertThat(store.revisions("alice", slow.id(), null)).hasSize(1);
        }
    }
}
