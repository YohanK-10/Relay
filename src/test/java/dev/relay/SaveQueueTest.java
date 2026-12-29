package dev.relay;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import static org.assertj.core.api.Assertions.*;
import static org.awaitility.Awaitility.await;
import static org.mockito.Mockito.*;

@Timeout(20)
class SaveQueueTest {
    private static UpdateLog.Edit edit(String user) {
        return new UpdateLog.Edit(user,UUID.randomUUID(),"y1:change");
    }

    @Test
    void queuedRequestsAreBoundedOrderedAndIsolatedFromBadInputAndOtherRooms() throws Exception {
        var log = mock(UpdateLog.class);
        var queue = new SaveQueue(log);
        var id = UUID.randomUUID();
        var started = new CountDownLatch(1);
        var commit = new CountDownLatch(1);
        var version = new AtomicLong(1);
        var sizes = new ArrayList<Integer>();
        when(log.append(eq(id),anyList())).thenAnswer(call -> {
            List<UpdateLog.Edit> edits = call.getArgument(1);
            sizes.add(edits.size());
            if (started.getCount()>0) {
                started.countDown();
                assertThat(commit.await(12,TimeUnit.SECONDS)).isTrue();
            }
            if (edits.stream().anyMatch(e -> e.author().equals("bad"))) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            }
            return edits.stream().map(e -> new UpdateLog.Receipt(version.incrementAndGet())).toList();
        });
        var first = new FutureTask<>(() -> queue.submit(id,edit("alice")));
        Thread.startVirtualThread(first);
        var pending = new ArrayList<FutureTask<UpdateLog.Receipt>>();
        try {
            assertThat(started.await(3,TimeUnit.SECONDS)).isTrue();
            for (int i=0; i<35; i++) {
                var item = edit(i==5 ? "bad" : "sam");
                var task = new FutureTask<>(() -> queue.submit(id,item));
                pending.add(task);
                var thread = Thread.startVirtualThread(task);
                await().pollInterval(Duration.ofMillis(5)).atMost(Duration.ofSeconds(2))
                        .until(() -> thread.getState()==Thread.State.WAITING);
            }
            assertThat(first.isDone()).isFalse();
            assertThat(pending).noneMatch(FutureTask::isDone);
            var other = UUID.randomUUID();
            when(log.append(eq(other),anyList())).thenReturn(List.of(new UpdateLog.Receipt(2)));
            assertThat(queue.submit(other,edit("alice")).version()).isEqualTo(2);
        } finally {
            commit.countDown();
        }
        assertThat(first.get().version()).isEqualTo(2);
        long expected=3;
        for (int i=0; i<pending.size(); i++) {
            var task = pending.get(i);
            if (i==5) assertThatThrownBy(task::get).hasCauseInstanceOf(ResponseStatusException.class);
            else assertThat(task.get().version()).isEqualTo(expected++);
        }
        assertThat(sizes).startsWith(1,32).endsWith(3).allMatch(n -> n<=32);
        assertThat(queue.submit(id,edit("alice")).version()).isEqualTo(expected);
    }

    @Test
    void infrastructureFailureReleasesTheRoomAndDoesNotRetry() {
        var log=mock(UpdateLog.class);
        var queue=new SaveQueue(log);
        var id=UUID.randomUUID();
        var op=edit("sam");
        var unavailable=new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
        when(log.append(id,List.of(op))).thenThrow(unavailable).thenReturn(List.of(new UpdateLog.Receipt(2)));
        assertThatThrownBy(() -> queue.submit(id,op)).isSameAs(unavailable);
        verify(log).append(id,List.of(op));
        assertThat(queue.submit(id,op).version()).isEqualTo(2);
    }
}
