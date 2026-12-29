package dev.relay;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.MeterRegistry;
import jakarta.annotation.PreDestroy;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.context.annotation.Bean;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.data.redis.listener.ChannelTopic;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionalEventListener;

/** Redis carries expendable wakeups and presence. PostgreSQL owns permissions and content. */
@Component
@ConditionalOnProperty(name = "relay.cluster.enabled", havingValue = "true")
class ReplicaBus {
    record Refresh(UUID document) {}
    record MembershipRefresh() {}

    private static final String CHANNEL = "relay:v1:commits";
    private static final String CURSORS = "relay:v1:cursors";
    private static final String MEMBERSHIP = "relay:v1:membership";
    private static final String PRESENCE = "relay:v1:presence";
    private static final TypeReference<Map<UUID, Set<String>>> ROSTER = new TypeReference<>() {};

    // Redis 7.4+ expires individual hash fields. Set and expire in the same round trip
    // so a process can die at any point without leaving a permanent online roster.
    private static final RedisScript<List> RENEW = RedisScript.of("""
            if ARGV[2] == '' then
                redis.call('HDEL', KEYS[1], ARGV[1])
                return {}
            end
            redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
            redis.call('HEXPIRE', KEYS[1], 8, 'FIELDS', 1, ARGV[1])
            return redis.call('HGETALL', KEYS[1])
            """, List.class);

    private final String process = UUID.randomUUID().toString();
    private final StringRedisTemplate redis;
    private final RedisMessageListenerContainer listener;
    private final ApplicationEventPublisher events;
    private final ObjectMapper json;
    private final MeterRegistry metrics;
    private final ThreadPoolExecutor publisher;
    private final CursorRelay cursors;
    private volatile Map<UUID, Set<String>> others = Map.of();

    @Bean
    static RedisMessageListenerContainer replicaListener(RedisConnectionFactory factory) {
        // Start on the reconciliation thread so an unavailable broker cannot
        // prevent the application from starting with database-only delivery.
        var container = new RedisMessageListenerContainer() {
            @Override public boolean isAutoStartup() { return false; }
        };
        container.setConnectionFactory(factory);
        container.setSubscriptionExecutor(task -> Thread.ofVirtual().name("relay-subscribe").start(task));
        // Listeners decode presence or revision hints and mark rooms dirty.
        // All SQL, WebSocket sends and Redis writes run off the listener.
        container.setTaskExecutor(Runnable::run);
        container.setRecoveryInterval(1000);
        return container;
    }

    ReplicaBus(StringRedisTemplate redis, RedisMessageListenerContainer listener,
               ApplicationEventPublisher events, ObjectMapper json, MeterRegistry metrics) {
        this.redis = redis;
        this.listener = listener;
        this.events = events;
        this.json = json;
        this.metrics = metrics;
        cursors = new CursorRelay(UUID.fromString(process), document -> events.publishEvent(new Refresh(document)));
        this.publisher = new ThreadPoolExecutor(1, 1, 0, TimeUnit.SECONDS, new ArrayBlockingQueue<>(256),
                Thread.ofVirtual().name("relay-publish").factory(), (task, pool) -> failure("overflow"));
        listener.addMessageListener((message, channel) ->
                receive(new String(message.getBody(), StandardCharsets.US_ASCII)), ChannelTopic.of(CHANNEL));
        listener.addMessageListener((message, channel) -> {
            try {
                cursors.receive(json, message.getBody(), System.nanoTime());
            } catch (JsonProcessingException | IllegalArgumentException malformed) {
                failure("cursor-decode");
            }
        }, ChannelTopic.of(CURSORS));
        listener.addMessageListener((message, channel) -> {
            if (!process.equals(new String(message.getBody(), StandardCharsets.US_ASCII))) {
                events.publishEvent(new MembershipRefresh());
            }
        }, ChannelTopic.of(MEMBERSHIP));
    }

    @TransactionalEventListener
    public void membershipChanged(Accounts.MembershipChanged event) {
        publisher.execute(() -> {
            try {
                redis.convertAndSend(MEMBERSHIP, process);
            } catch (RuntimeException unavailable) {
                failure("membership");
            }
        });
    }

    void positions(UUID id, List<CursorState.Cursor> local) {
        cursors.update(id, local);
    }

    List<CursorState.Cursor> remotePositions(UUID id) {
        return cursors.remote(id);
    }

    @Scheduled(fixedDelay = 125)
    public void sharePositions() {
        CursorRelay.Batch batch = cursors.poll(System.nanoTime());
        if (batch == null) return;
        try {
            redis.convertAndSend(CURSORS, json.writeValueAsString(batch));
        } catch (RuntimeException | JsonProcessingException unavailable) {
            failure("cursor-publish");
        }
    }

    @TransactionalEventListener
    public void committed(DocumentStore.RevisionWritten event) {
        // No Redis round trip on the commit path. The DB heartbeat covers a
        // missed, delayed or dropped hint, including a full publisher queue.
        publisher.execute(() -> {
            try {
                redis.convertAndSend(CHANNEL, process + ":" + event.id());
                metrics.counter("relay.bus.published").increment();
            } catch (RuntimeException unavailable) {
                failure("publish");
            }
        });
    }

    void receive(String hint) {
        if (hint.length() != 73 || hint.charAt(36) != ':') {
            failure("decode");
            return;
        }
        if (hint.startsWith(process)) return;
        UUID document;
        try {
            UUID.fromString(hint.substring(0, 36));
            document = UUID.fromString(hint.substring(37));
        } catch (IllegalArgumentException invalid) {
            failure("decode");
            return;
        }
        metrics.counter("relay.bus.received").increment();
        events.publishEvent(new Refresh(document));
    }

    // Called every two seconds on a separate scheduler with all local rooms.
    void reconcile(Map<UUID, Set<String>> local) {
        Map<UUID, Set<String>> next;
        try {
            String snapshot = local.isEmpty() ? "" : json.writeValueAsString(local);
            List<?> entries = redis.execute(RENEW, List.of(PRESENCE), process, snapshot);
            next = merge(entries, local.keySet());
        } catch (RuntimeException | JsonProcessingException unavailable) {
            failure("presence");
            update(Map.of());
            return;
        }
        update(next);
        if (!listener.isRunning()) {
            try {
                listener.start();
            } catch (RuntimeException unavailable) {
                failure("subscribe");
                listener.stop();
            }
        }
    }

    private Map<UUID, Set<String>> merge(List<?> entries, Set<UUID> localRooms) throws JsonProcessingException {
        Map<UUID, Set<String>> next = new HashMap<>();
        for (int i = 0; i < entries.size(); i += 2) {
            if (process.equals(entries.get(i))) continue;
            var rooms = json.readValue((String) entries.get(i + 1), ROSTER);
            rooms.forEach((id, users) -> {
                if (localRooms.contains(id)) next.computeIfAbsent(id, k -> new HashSet<>()).addAll(users);
            });
        }
        next.replaceAll((id, users) -> Set.copyOf(users));
        return Map.copyOf(next);
    }

    private void update(Map<UUID, Set<String>> next) {
        var previous = others;
        others = next;
        var rooms = new HashSet<>(previous.keySet());
        rooms.addAll(next.keySet());
        for (var room : rooms) {
            if (!Objects.equals(previous.get(room), next.get(room))) events.publishEvent(new Refresh(room));
        }
    }

    Set<String> remote(UUID document) {
        return others.getOrDefault(document, Set.of());
    }

    private void failure(String operation) {
        metrics.counter("relay.bus.failures", "operation", operation).increment();
    }

    @PreDestroy
    void close() {
        publisher.shutdownNow();
    }
}
