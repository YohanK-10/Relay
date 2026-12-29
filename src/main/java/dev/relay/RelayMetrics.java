package dev.relay;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import java.util.LinkedHashMap;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionalEventListener;

/** Process-level telemetry. No identity, document or connection IDs become labels. */
@Component
class RelayMetrics {
    private static final long REJOIN_NANOS = TimeUnit.MINUTES.toNanos(1);
    private static final int MAX_RECENT = 2048;
    private record Visit(UUID document, String user) {}

    private final LinkedHashMap<Visit, Long> recent = new LinkedHashMap<>();
    private final AtomicInteger active = new AtomicInteger();
    private final Counter connections, rejoins, drops, conflicts, commits;
    private final MeterRegistry meters;

    RelayMetrics(MeterRegistry meters) {
        this.meters = meters;
        meters.gauge("relay.live.active", active);
        connections = meters.counter("relay.live.connections");
        rejoins = meters.counter("relay.live.rejoins");
        drops = meters.counter("relay.live.dropped");
        conflicts = meters.counter("relay.revisions.conflicts");
        commits = meters.counter("relay.revisions.committed");
    }

    synchronized void connected(UUID document, String user) {
        connections.increment();
        active.incrementAndGet();
        // A second tab also qualifies. This is a bounded rejoin signal, not a
        // count of network failures. Keep the newest visit at the end.
        long now = meters.config().clock().monotonicTime();
        while (!recent.isEmpty() && now - recent.firstEntry().getValue() > REJOIN_NANOS) {
            recent.pollFirstEntry();
        }
        Visit key = new Visit(document, user);
        if (recent.remove(key) != null) rejoins.increment();
        recent.put(key, now);
        if (recent.size() > MAX_RECENT) recent.pollFirstEntry();
    }

    void disconnected() { active.decrementAndGet(); }
    void dropped() { drops.increment(); }
    void conflict() { conflicts.increment(); }

    @TransactionalEventListener
    public void committed(DocumentStore.RevisionWritten event) {
        commits.increment(event.count());
    }
}
