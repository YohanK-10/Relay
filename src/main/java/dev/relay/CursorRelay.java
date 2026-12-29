package dev.relay;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.relay.CursorState.Cursor;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

/**
 * One replaceable batch per replica. Publish at most eight times a second,
 * renew quiet positions every two seconds and expire a silent replica locally.
 * A dropped Redis message never requires replay.
 */
final class CursorRelay {
    private static final long RENEWAL = TimeUnit.SECONDS.toNanos(2);
    private static final long EXPIRY = TimeUnit.SECONDS.toNanos(6);
    private final UUID process;
    private final Consumer<UUID> changed;
    private final Map<UUID, List<Cursor>> local = new HashMap<>();
    private final Map<UUID, Remote> replicas = new HashMap<>();
    private boolean dirty;
    private long nextRenewal;

    record Batch(UUID process, Map<UUID, List<Cursor>> rooms) {}
    private record Remote(long received, Map<UUID, List<Cursor>> rooms) {}

    CursorRelay(UUID process, Consumer<UUID> changed) {
        this.process = process;
        this.changed = changed;
    }

    synchronized void update(UUID doc, List<Cursor> positions) {
        if (positions.isEmpty()) {
            if (local.remove(doc) != null) dirty = true;
        } else if (!positions.equals(local.get(doc))) {
            local.put(doc, List.copyOf(positions));
            dirty = true;
        }
    }

    synchronized Batch poll(long now) {
        replicas.values().removeIf(remote -> {
            if (now - remote.received() < EXPIRY) return false;
            remote.rooms().keySet().forEach(changed);
            return true;
        });
        if (!dirty && (local.isEmpty() || now - nextRenewal < 0)) return null;
        dirty = false;
        nextRenewal = now + RENEWAL;
        return new Batch(process, Map.copyOf(local));
    }

    void receive(ObjectMapper json, byte[] raw, long now) throws JsonProcessingException {
        if (raw.length > 1_500_000) throw new IllegalArgumentException("Excessive cursor batch");
        Batch batch = json.readValue(new String(raw, java.nio.charset.StandardCharsets.UTF_8), Batch.class);
        if (batch == null || batch.process() == null || batch.rooms() == null) {
            throw new IllegalArgumentException("Invalid cursor batch");
        }
        if (process.equals(batch.process())) return;
        int count = 0;
        for (var positions : batch.rooms().values()) {
            if (positions == null || positions.isEmpty() || positions.size() > CursorState.LIMIT ||
                    positions.stream().anyMatch(java.util.Objects::isNull) || (count += positions.size()) > 1100) {
                throw new IllegalArgumentException("Invalid cursor roster");
            }
        }
        replace(batch, now);
    }

    private synchronized void replace(Batch batch, long now) {
        Remote previous = replicas.get(batch.process());
        if (previous == null && replicas.size() >= 16) return;
        if (batch.rooms().isEmpty()) replicas.remove(batch.process());
        else replicas.put(batch.process(), new Remote(now, batch.rooms()));
        var old = previous == null ? Map.<UUID, List<Cursor>>of() : previous.rooms();
        var rooms = new HashSet<>(old.keySet());
        rooms.addAll(batch.rooms().keySet());
        for (var id : rooms) {
            if (!java.util.Objects.equals(old.get(id), batch.rooms().get(id))) changed.accept(id);
        }
    }

    synchronized List<Cursor> remote(UUID doc) {
        var result = new ArrayList<Cursor>();
        for (var replica : replicas.values()) result.addAll(replica.rooms().getOrDefault(doc, List.of()));
        return result;
    }
}
