package dev.relay;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ReplicaBusTest {
    private final StringRedisTemplate redis = mock(StringRedisTemplate.class);
    private final RedisMessageListenerContainer listener = mock(RedisMessageListenerContainer.class);
    private final ObjectMapper json = new ObjectMapper();
    private final SimpleMeterRegistry metrics = new SimpleMeterRegistry();
    private final List<Object> events = new ArrayList<>();
    private final ReplicaBus bus = new ReplicaBus(redis, listener, events::add, json, metrics);
    private final UUID room = UUID.randomUUID();
    private final Map<UUID, Set<String>> local = Map.of(room, Set.of("alice"));

    @AfterEach void close() {
        bus.close();
        metrics.close();
    }

    @Test
    void excludesSelfAndUnrelatedRoomsAndOnlyWakesPeersOnRosterChanges() throws Exception {
        UUID other = UUID.randomUUID();
        String remote = json.writeValueAsString(Map.of(room, Set.of("eve"), other, Set.of("bob")));
        String duplicate = json.writeValueAsString(Map.of(room, Set.of("eve", "sam")));
        when(redis.execute(org.mockito.ArgumentMatchers.<RedisScript<List>>any(), anyList(), anyString(), anyString()))
                .thenAnswer(call -> List.of(call.getArgument(2, String.class), call.getArgument(3, String.class),
                        "replica-b", remote, "replica-c", duplicate))
                .thenReturn(List.of("replica-c", duplicate), List.of());

        bus.reconcile(local);
        assertThat(bus.remote(room)).containsExactlyInAnyOrder("eve", "sam");
        assertThat(bus.remote(other)).isEmpty();
        assertThat(events).containsExactly(new ReplicaBus.Refresh(room));
        events.clear();

        bus.reconcile(local); // Eve disconnected from B but remains on C.
        assertThat(events).isEmpty();
        bus.reconcile(local); // The last remote lease disappeared.
        assertThat(events).containsExactly(new ReplicaBus.Refresh(room));
        assertThat(bus.remote(room)).isEmpty();
    }

    @Test
    void missingRedisAndFailedSubscriptionDoNotLeaveStaleNamesOrPreventRecovery() throws Exception {
        String roster = json.writeValueAsString(Map.of(room, Set.of("sam")));
        var unavailable = new RedisConnectionFailureException("test outage");
        when(redis.execute(org.mockito.ArgumentMatchers.<RedisScript<List>>any(), anyList(), anyString(), anyString()))
                .thenReturn(List.of("replica-b", roster))
                .thenThrow(unavailable)
                .thenReturn(List.of("replica-b", roster));
        doThrow(unavailable).doNothing().when(listener).start();
        bus.reconcile(local);
        assertThat(bus.remote(room)).containsExactly("sam");
        bus.reconcile(local);
        assertThat(bus.remote(room)).isEmpty();
        bus.reconcile(local);
        assertThat(bus.remote(room)).containsExactly("sam");
        verify(listener, times(2)).start();
        assertThat(metrics.counter("relay.bus.failures", "operation", "presence").count()).isEqualTo(1);
        assertThat(metrics.counter("relay.bus.failures", "operation", "subscribe").count()).isEqualTo(1);
    }

    @Test
    void commitHintCarriesOnlyIdsAndIgnoresSelfDeliveryAndMalformedFrames() throws Exception {
        var published = new LinkedBlockingQueue<String>();
        when(redis.convertAndSend(eq("relay:v1:commits"), anyString())).thenAnswer(call -> {
            published.add(call.getArgument(1));
            return 1L;
        });
        bus.committed(new DocumentStore.RevisionWritten(room));
        String hint = published.poll(3, TimeUnit.SECONDS);
        assertThat(hint).hasSize(73).endsWith(":" + room);
        bus.receive(hint);
        bus.receive("broken");
        bus.receive(UUID.randomUUID() + ":" + "x".repeat(36));
        assertThat(events).isEmpty();
        bus.receive(UUID.randomUUID() + ":" + room);
        assertThat(events).containsExactly(new ReplicaBus.Refresh(room));
        assertThat(metrics.counter("relay.bus.failures", "operation", "decode").count()).isEqualTo(2);
    }

    @Test
    void stalledPublisherDropsExcessWorkInsteadOfRunningItOnTheWriter() throws Exception {
        Thread writer = Thread.currentThread();
        var blocked = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var delivered = new CountDownLatch(257);
        when(redis.convertAndSend(anyString(), anyString())).thenAnswer(call -> {
            if (Thread.currentThread() == writer) throw new AssertionError("Redis called on writer");
            blocked.countDown();
            if (release.await(5, TimeUnit.SECONDS)) delivered.countDown();
            return 1L;
        });
        try {
            var edit = new DocumentStore.RevisionWritten(room);
            bus.committed(edit);
            assertThat(blocked.await(3, TimeUnit.SECONDS)).isTrue();
            for (int i = 0; i < 257; i++) bus.committed(edit);
            assertThat(metrics.counter("relay.bus.failures", "operation", "overflow").count()).isEqualTo(1);
        } finally {
            release.countDown();
        }
        assertThat(delivered.await(5, TimeUnit.SECONDS)).isTrue();
    }
}
