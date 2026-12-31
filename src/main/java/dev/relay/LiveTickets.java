package dev.relay;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpSessionBindingEvent;
import jakarta.servlet.http.HttpSessionBindingListener;
import java.security.Principal;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.server.ServletServerHttpRequest;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.server.HandshakeInterceptor;

@RestController
class LiveTickets implements HandshakeInterceptor {
    record Grant(UUID document, String username, Instant expires, SessionLease lease, boolean guest) {}
    record Ticket(String ticket) {}

    private final DocumentStore store;
    private static final int MAX_PENDING = 512, MAX_PER_USER = 32, MAX_PER_GUEST = 4;
    private final Map<String, Grant> pending = new LinkedHashMap<>();

    LiveTickets(DocumentStore store) {
        this.store = store;
    }

    // Browser sockets cannot set a Basic header. Use a short-lived, single-use
    // grant bound to the document and principal, never a password in the URL.
    @GetMapping("/api/documents/{id}/live-ticket")
    Ticket issue(Principal principal, @PathVariable UUID id, HttpServletRequest request,
            @Value("${relay.demo.enabled:false}") boolean demo) {
        String user = principal.getName();
        boolean guest = GuestSeat.of(principal) != null;
        SessionLease lease = null;
        if (!demo || request.getHeader("Authorization") == null) {
            lease = SessionLease.from(request);
            if (lease == null || !lease.valid()) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        }
        requireAccess(user, id);
        synchronized (pending) {
            Instant now = Instant.now();
            pending.values().removeIf(t -> !t.expires().isAfter(now));
            // Replace this account's oldest unused ticket. Its newest attempt still
            // works and it cannot crowd out other people.
            var own = pending.entrySet().stream().filter(t -> t.getValue().username().equals(user))
                    .map(Map.Entry::getKey).toList();
            if (own.size() >= (guest ? MAX_PER_GUEST : MAX_PER_USER)) pending.remove(own.getFirst());
            if (pending.size() >= MAX_PENDING) throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS);
            String key = UUID.randomUUID().toString();
            pending.put(key, new Grant(id, user, now.plusSeconds(15), lease, guest));
            return new Ticket(key);
        }
    }

    private void requireAccess(String user, UUID id) {
        if (store.find(user, id).isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
    }

    @Override
    public boolean beforeHandshake(ServerHttpRequest request, ServerHttpResponse response,
            WebSocketHandler handler, Map<String, Object> attributes) {
        var protocols = request.getHeaders().getValuesAsList("Sec-WebSocket-Protocol");
        if (protocols.size() == 2 && protocols.get(0).equals("relay.v1")
                && protocols.get(1).startsWith("ticket.")) {
            Grant grant;
            synchronized (pending) {
                grant = pending.remove(protocols.get(1).substring("ticket.".length()));
            }
            if (grant != null && grant.expires().isAfter(Instant.now())
                    && (grant.lease() == null || (grant.lease().valid()
                        && request instanceof ServletServerHttpRequest servlet
                        && grant.lease() == SessionLease.from(servlet.getServletRequest())))
                    && store.find(grant.username(), grant.document()).isPresent()) {
                attributes.put("grant", grant);
                return true;
            }
        }
        response.setStatusCode(HttpStatus.FORBIDDEN);
        return false;
    }

    @Override
    public void afterHandshake(ServerHttpRequest request, ServerHttpResponse response,
            WebSocketHandler handler, Exception exception) {}
}

// Each signed-in session has its own identity, even for the same username.
// Invalidation, timeout and replacement all unbind the same attribute.
final class SessionLease implements HttpSessionBindingListener {
    static final String KEY = SessionLease.class.getName();
    private final LiveDocuments live;
    private volatile boolean valid = true;

    SessionLease(LiveDocuments live) {
        this.live = live;
    }

    static SessionLease from(HttpServletRequest request) {
        var session = request.getSession(false);
        return session == null ? null : (SessionLease) session.getAttribute(KEY);
    }

    boolean valid() { return valid; }

    @Override public void valueUnbound(HttpSessionBindingEvent event) {
        valid = false;
        live.expire(this);
    }
}
