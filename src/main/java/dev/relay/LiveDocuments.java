package dev.relay;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.relay.CursorState.Cursor;
import java.io.IOException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.event.EventListener;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.SubProtocolCapable;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.handler.TextWebSocketHandler;

@Configuration
@EnableScheduling
@EnableWebSocket
class LiveConfiguration implements WebSocketConfigurer {
    private final LiveDocuments live;
    private final LiveTickets tickets;

    LiveConfiguration(LiveDocuments live, LiveTickets tickets) {
        this.live = live;
        this.tickets = tickets;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        // Keep Spring's default same-origin policy.
        registry.addHandler(live, "/live").addInterceptors(tickets);
    }
}

@Component
class LiveDocuments extends TextWebSocketHandler implements SubProtocolCapable {
    private static final Logger log = LoggerFactory.getLogger(LiveDocuments.class);
    private record Peer(WebSocketSession socket, UUID document, String username, SessionLease lease, LatestFrame out,
                        CursorState cursor, boolean guest) {
        boolean valid() { return lease == null || lease.valid(); }
    }

    void expire(SessionLease lease) {
        peers.values().stream().filter(p -> p.lease() == lease).forEach(p -> dirty.add(p.document()));
    }
    private record State(String type, long version, List<String> people, int peerCount,
                         String ownRole, List<Cursor> cursors) {}

    // Per visitor. Together they may use half the sockets. Further windows poll over HTTP.
    private static final int MAX_GUEST_SOCKETS = 4;
    private final JdbcClient jdbc;
    private final ObjectMapper json;
    private final ConcurrentHashMap<String, Peer> peers = new ConcurrentHashMap<>();
    private final Set<UUID> dirty = ConcurrentHashMap.newKeySet();
    private final Set<UUID> cursorChanges = ConcurrentHashMap.newKeySet();
    private long nextHeartbeat = System.nanoTime();

    private final Optional<ReplicaBus> bus;
    private final RelayMetrics metrics;
    private final Semaphore slots;
    private final int maxGuests;

    LiveDocuments(JdbcClient jdbc, ObjectMapper json, Optional<ReplicaBus> bus, RelayMetrics metrics,
                  @Value("${relay.live.max-peers:128}") int limit) {
        this.jdbc = jdbc;
        this.json = json;
        this.bus = bus;
        this.metrics = metrics;
        slots = new Semaphore(limit);
        maxGuests = limit / 2;
    }

    private boolean guestsFull(String username) {
        int all = 0, own = 0;
        for (var peer : peers.values()) {
            if (!peer.guest()) continue;
            all++;
            if (peer.username().equals(username)) own++;
        }
        return all >= maxGuests || own >= MAX_GUEST_SOCKETS;
    }

    @Override
    public List<String> getSubProtocols() {
        return List.of("relay.v1");
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) throws IOException {
        var grant = (LiveTickets.Grant) session.getAttributes().get("grant");
        if (grant == null || (grant.lease() != null && !grant.lease().valid())) {
            session.close(CloseStatus.POLICY_VIOLATION);
            return;
        }
        // The client must fall back to HTTP on overload, not infer revocation.
        session.setTextMessageSizeLimit(1500);
        session.setBinaryMessageSizeLimit(256);
        if (grant.guest() && guestsFull(grant.username())) {
            session.close(new CloseStatus(1013, "Try again later"));
            return;
        }
        if (!slots.tryAcquire()) {
            session.close(new CloseStatus(1013, "Try again later"));
            return;
        }
        var out = new LatestFrame(session::sendMessage,
                () -> session.isOpen() && (grant.lease() == null || grant.lease().valid()),
                () -> {
                    var peer = peers.get(session.getId());
                    if (peer != null) disconnect(peer, peer.valid() ? CloseStatus.SERVER_ERROR : CloseStatus.POLICY_VIOLATION);
                });
        var peer = new Peer(session, grant.document(), grant.username(), grant.lease(), out,
                new CursorState(grant.username()), grant.guest());
        metrics.connected(grant.document(), grant.username());
        peers.put(session.getId(), peer);
        if (!session.isOpen()) remove(peer);
        dirty.add(grant.document());
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) {
        Peer peer = peers.get(session.getId());
        if (peer == null || !peer.valid() || message.getPayloadLength() > 1500) return;
        if (peer.cursor().receive(json, message.getPayload(), System.nanoTime())) {
            cursorChanges.add(peer.document());
        }
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        Peer peer = peers.get(session.getId());
        if (peer != null) remove(peer);
    }

    @TransactionalEventListener
    public void committed(DocumentStore.RevisionWritten event) {
        dirty.add(event.id());
    }

    @TransactionalEventListener
    public void membershipChanged(Accounts.MembershipChanged event) {
        peers.values().forEach(p -> dirty.add(p.document()));
    }

    @EventListener
    public void membershipChanged(ReplicaBus.MembershipRefresh event) {
        peers.values().forEach(p -> dirty.add(p.document()));
    }

    @Scheduled(fixedDelay = 125)
    public void cursorRefresh() {
        // Even a large room with many moving cursors produces at most one
        // additional authorization query per tick.
        for (UUID id : cursorChanges) {
            cursorChanges.remove(id);
            dirty.add(id);
        }
    }

    @EventListener
    public void remote(ReplicaBus.Refresh refresh) {
        if (peers.values().stream().anyMatch(p -> refresh.document().equals(p.document()))) {
            dirty.add(refresh.document());
        }
    }

    @Scheduled(fixedDelay = 2000)
    public void reconcile() {
        bus.ifPresent(b -> b.reconcile(peers.values().stream().filter(Peer::valid)
                .collect(Collectors.groupingBy(Peer::document, Collectors.mapping(Peer::username, Collectors.toSet())))));
    }

    @Scheduled(fixedDelay = 500)
    public void checkSlowSockets() {
        long now = System.nanoTime();
        peers.values().forEach(p -> {
            if (p.cursor().expire(now)) dirty.add(p.document());
            if (p.out().overdue(now) && remove(p)) {
                metrics.dropped();
                close(p, new CloseStatus(1013, "Slow connection"));
            }
        });
    }

    // One pending flag per document. No network I/O on the commit
    // path. Re-read the current revision so notification order never matters.
    @Scheduled(fixedDelayString = "${relay.live.refresh-ms:40}")
    public void flush() {
        long now = System.nanoTime();
        if (now - nextHeartbeat >= 0) {
            nextHeartbeat = now + TimeUnit.SECONDS.toNanos(8);
            peers.values().forEach(p -> dirty.add(p.document()));
        }
        if (dirty.isEmpty()) return;
        for (UUID id : List.copyOf(dirty)) {
            dirty.remove(id);
            var room = peers.values().stream().filter(p -> id.equals(p.document())).toList();
            if (room.isEmpty()) {
                bus.ifPresent(b -> b.positions(id, List.of()));
                continue;
            }
            try {
                refresh(id, room);
            } catch (Exception failure) {
                log.warn("Live state refresh failed. Clients will resync.", failure);
                room.forEach(p -> disconnect(p, CloseStatus.SERVER_ERROR));
            }
        }
    }

    private void refresh(UUID id, List<Peer> room) throws IOException {
        // One statement gives the version and permissions from the same DB snapshot.
        var users = room.stream().filter(Peer::valid).map(Peer::username).collect(Collectors.toSet());
        if (users.isEmpty()) {
            room.forEach(p -> disconnect(p, CloseStatus.POLICY_VIOLATION));
            return;
        }
        bus.ifPresent(b -> users.addAll(b.remote(id)));
        var members = jdbc.sql("""
                SELECT m.username, d.version, m.role FROM documents d
                JOIN workspace_members m ON m.workspace_id = d.workspace_id
                WHERE d.id = :id AND m.username IN (:users) AND d.trashed_at IS NULL
                """)
                .param("id", id).param("users", users)
                .query((rs, i) -> new Member(rs.getString(1), rs.getLong(2), rs.getString(3))).list();
        var roles = members.stream().collect(Collectors.toMap(Member::username, Member::role));
        var people = roles.keySet().stream().sorted().limit(32).toList();
        var version = members.isEmpty() ? 0 : members.getFirst().version();
        var positions = positions(id, room, roles);
        // Share one immutable frame per role. The roster preview is capped,
        // but every connection is authorized against the complete role map.
        var frames = new HashMap<String, TextMessage>();
        for (Peer peer : room) {
            String role = roles.get(peer.username());
            if (!peer.valid() || role == null) {
                disconnect(peer, CloseStatus.POLICY_VIOLATION);
            } else if (peer.socket().isOpen()) {
                if (!frames.containsKey(role)) {
                    var state = new State("state", version, people, roles.size(), role, positions);
                    frames.put(role, new TextMessage(json.writeValueAsString(state)));
                }
                peer.out().offer(frames.get(role));
            }
        }
    }

    private List<Cursor> positions(UUID id, List<Peer> room, Map<String, String> roles) {
        long now = System.nanoTime();
        var active = new TreeMap<String, Cursor>();
        for (var peer : room) {
            if (!peer.valid() || !peer.socket().isOpen()) continue;
            var cursor = peer.cursor().current(roles.get(peer.username()), now);
            if (cursor != null) active.put(peer.username(), cursor);
        }
        bus.ifPresent(replica -> {
            replica.positions(id, active.values().stream().limit(CursorState.LIMIT).toList());
            for (var cursor : replica.remotePositions(id)) {
                String role = roles.get(cursor.username());
                if ("owner".equals(role) || "editor".equals(role)) active.putIfAbsent(cursor.username(), cursor);
            }
        });
        return active.values().stream().limit(CursorState.LIMIT).toList();
    }

    private record Member(String username, long version, String role) {}

    private boolean remove(Peer peer) {
        if (!peers.remove(peer.socket().getId(), peer)) return false;
        peer.out().stop();
        slots.release();
        metrics.disconnected();
        dirty.add(peer.document());
        return true;
    }

    private void disconnect(Peer peer, CloseStatus status) {
        if (remove(peer)) close(peer, status);
    }

    private void close(Peer peer, CloseStatus status) {
        Thread.startVirtualThread(() -> {
            try {
                peer.socket().close(status);
            } catch (IOException | IllegalStateException ignored) {
                // The transport can close between removal and the close frame.
            }
        });
    }
}
