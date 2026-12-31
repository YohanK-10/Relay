package dev.relay;

import jakarta.servlet.AsyncEvent;
import jakarta.servlet.AsyncListener;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.authentication.AnonymousAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.util.UrlPathHelper;

/**
 * Bounds what a stranger can do to a small server through the public demo: demos started,
 * requests, and characters stored. In memory, so each replica counts separately and a
 * restart clears it.
 */
@Component
class GuestLimits {
    // Offices and schools share one address, so this is not lower.
    static final int STARTS_PER_ADDRESS = 10;
    static final int REQUESTS_PER_ADDRESS = 2_400;
    // Two people typing steadily need about 700.
    static final int REQUESTS_PER_WORKSPACE = 1_200;
    // Rates alone do not stop slow requests from holding every thread at once.
    static final int OPEN_PER_ADDRESS = 32;
    static final int OPEN_PER_WORKSPACE = 16;
    static final int ANONYMOUS_SESSION_SECONDS = 300;
    static final long CHARS_PER_WORKSPACE = 20_000_000;
    // A tiny save still costs a row and its index entries.
    static final int ROW_COST = 300;
    static final long START_WINDOW = TimeUnit.HOURS.toNanos(2);
    static final long REQUEST_WINDOW = TimeUnit.MINUTES.toNanos(1);
    // Longer than the two hours a demo lives, so its budget never starts again.
    static final long SPEND_WINDOW = TimeUnit.HOURS.toNanos(3);
    static final int MAX_TRACKED = 10_000;

    // Separate maps, so a flood of addresses can never push out a workspace's count.
    private final Counts<String> starts = new Counts<>(START_WINDOW);
    private final Counts<String> addressRequests = new Counts<>(REQUEST_WINDOW);
    private final Counts<Long> workspaceRequests = new Counts<>(REQUEST_WINDOW);
    private final Counts<Long> stored = new Counts<>(SPEND_WINDOW);
    private final Map<Object, Integer> open = new HashMap<>();
    private final boolean enabled;
    private final SignInLimits signIn;
    private final LongSupplier clock;

    @Autowired
    GuestLimits(@Value("${relay.guests.enabled:false}") boolean enabled, SignInLimits signIn) {
        this(enabled, signIn, System::nanoTime);
    }

    GuestLimits(boolean enabled, SignInLimits signIn, LongSupplier clock) {
        this.enabled = enabled;
        this.signIn = signIn;
        this.clock = clock;
    }

    /** Counts the demo before it is created so parallel starts cannot all pass. */
    synchronized boolean start(String address) {
        long now = clock.getAsLong();
        if (starts.used(address, now) >= STARTS_PER_ADDRESS) return false;
        starts.add(address, 1, now);
        return true;
    }

    /** The server was full and nothing was created. */
    synchronized void notStarted(String address) {
        starts.refund(address);
    }

    /** Checks both limits before counting, so a refusal by one never uses up the other. */
    synchronized boolean request(String address, Long workspace) {
        long now = clock.getAsLong();
        if (addressRequests.used(address, now) >= REQUESTS_PER_ADDRESS) return false;
        if (workspace != null) {
            if (workspaceRequests.used(workspace, now) >= REQUESTS_PER_WORKSPACE) return false;
            workspaceRequests.add(workspace, 1, now);
        }
        addressRequests.add(address, 1, now);
        return true;
    }

    /** Takes a place for one request in progress. Every true needs one leave. */
    synchronized boolean enter(String address, Long workspace) {
        if (open.getOrDefault(address, 0) >= OPEN_PER_ADDRESS) return false;
        if (workspace != null) {
            if (open.getOrDefault(workspace, 0) >= OPEN_PER_WORKSPACE) return false;
            open.merge(workspace, 1, Integer::sum);
        }
        open.merge(address, 1, Integer::sum);
        return true;
    }

    synchronized void leave(String address, Long workspace) {
        open.computeIfPresent(address, (key, count) -> count == 1 ? null : count - 1);
        if (workspace != null) open.computeIfPresent(workspace, (key, count) -> count == 1 ? null : count - 1);
    }

    /** Counts a write before it is stored. A refused write costs nothing. */
    synchronized boolean spend(long workspace, int chars) {
        long now = clock.getAsLong();
        long cost = (long) chars + ROW_COST;
        if (stored.used(workspace, now) + cost > CHARS_PER_WORKSPACE) return false;
        // Making room would hand some other demo a fresh budget, so refuse the newcomer.
        if (stored.full() && !stored.tracks(workspace)) return false;
        stored.add(workspace, cost, now);
        return true;
    }

    /** Not a bean, or Spring Boot would also run it outside the security chain. */
    OncePerRequestFilter filter() {
        // Async dispatches are skipped by default, so a save is counted only on arrival.
        return new OncePerRequestFilter() {
            @Override protected boolean shouldNotFilter(HttpServletRequest request) {
                return !enabled;
            }

            @Override protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                    FilterChain chain) throws ServletException, IOException {
                // Decoded like the controllers see it, or /%61pi/ would be a way around the limit.
                if (!UrlPathHelper.defaultInstance.getPathWithinApplication(request).startsWith("/api/")) {
                    // Nothing outside the API takes a POST, and refusing one later would first create a session.
                    if (request.getMethod().equals("GET") || request.getMethod().equals("HEAD")) {
                        chain.doFilter(request, response);
                    } else response.setStatus(403);
                    return;
                }
                var user = SecurityContextHolder.getContext().getAuthentication();
                boolean stranger = user == null || user instanceof AnonymousAuthenticationToken;
                Long workspace = stranger || !(user.getPrincipal() instanceof GuestSeat seat) ? null : seat.workspace();
                // Invited people keep working even when visitors behind the same address use up its share.
                if (!stranger && workspace == null) {
                    chain.doFilter(request, response);
                    return;
                }
                String address = signIn.address(request);
                if (!request(address, workspace)) {
                    refuse(response, TimeUnit.NANOSECONDS.toSeconds(REQUEST_WINDOW));
                    return;
                }
                if (!enter(address, workspace)) {
                    refuse(response, 1);
                    return;
                }
                try {
                    chain.doFilter(request, response);
                } finally {
                    if (request.isAsyncStarted()) request.getAsyncContext().addListener(new Leave(address, workspace));
                    else leave(address, workspace);
                    forgetSoon(request);
                }
            }
        };
    }

    private static void refuse(HttpServletResponse response, long seconds) {
        response.setHeader("Retry-After", Long.toString(seconds));
        response.setStatus(429);
    }

    /** Strangers must not fill memory with sessions nobody signs in to. A CSRF token needs one. */
    private static void forgetSoon(HttpServletRequest request) {
        var session = request.getSession(false);
        if (session != null && session.isNew() && session.getAttribute(
                HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY) == null) {
            session.setMaxInactiveInterval(ANONYMOUS_SESSION_SECONDS);
        }
    }

    /** A queued save keeps its place until its response is sent. Completion follows errors and timeouts too. */
    private final class Leave implements AsyncListener {
        private final String address;
        private final Long workspace;

        Leave(String address, Long workspace) {
            this.address = address;
            this.workspace = workspace;
        }

        @Override public void onComplete(AsyncEvent event) { leave(address, workspace); }
        @Override public void onTimeout(AsyncEvent event) {}
        @Override public void onError(AsyncEvent event) {}
        @Override public void onStartAsync(AsyncEvent event) { event.getAsyncContext().addListener(this); }
    }

    /** Totals per key in fixed windows. Callers hold the GuestLimits lock. */
    private static final class Counts<K> {
        private record Total(long started, long amount) {}

        // Insertion order is window order, so the first entry always expires first.
        private final Map<K, Total> totals = new LinkedHashMap<>();
        private final long window;

        Counts(long window) {
            this.window = window;
        }

        long used(K key, long now) {
            var oldest = totals.values().iterator();
            while (oldest.hasNext() && now - oldest.next().started() >= window) oldest.remove();
            var found = totals.get(key);
            return found == null ? 0 : found.amount();
        }

        void add(K key, long amount, long now) {
            totals.merge(key, new Total(now, amount), (old, more) -> new Total(old.started(), old.amount() + more.amount()));
            if (totals.size() > MAX_TRACKED) totals.remove(totals.keySet().iterator().next());
        }

        void refund(K key) {
            totals.computeIfPresent(key, (k, old) -> old.amount() == 1 ? null : new Total(old.started(), old.amount() - 1));
        }

        boolean full() { return totals.size() >= MAX_TRACKED; }

        boolean tracks(K key) { return totals.containsKey(key); }
    }
}
