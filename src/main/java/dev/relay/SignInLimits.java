package dev.relay;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * Bounds password guesses per account and address, and per address over all accounts.
 * Never locks an account globally, or anyone could lock its owner out. In memory, so
 * each replica counts separately and a restart clears it.
 */
@Component
class SignInLimits {
    static final int PER_ACCOUNT = 10;
    static final int PER_ADDRESS = 100;
    static final long WINDOW = TimeUnit.MINUTES.toNanos(5);
    static final int MAX_TRACKED = 10_000;

    private record Key(String address, String username) {}
    private record Attempts(long started, int count) {}

    // Insertion order is window order, so the first entry always expires first.
    private final Map<Key, Attempts> attempts = new LinkedHashMap<>();
    private final LongSupplier clock;
    private final String addressHeader;

    @Autowired
    SignInLimits(@Value("${relay.sign-in.client-address-header:}") String addressHeader) {
        this(addressHeader, System::nanoTime);
    }

    SignInLimits(String addressHeader, LongSupplier clock) {
        this.addressHeader = addressHeader;
        this.clock = clock;
    }

    /** Counts the attempt before the password check so parallel guesses cannot all pass. */
    synchronized boolean begin(String address, String username) {
        long now = clock.getAsLong();
        var oldest = attempts.values().iterator();
        while (oldest.hasNext() && now - oldest.next().started() >= WINDOW) oldest.remove();
        var account = new Key(address, username);
        var everyone = new Key(address, null);
        if (count(account) >= PER_ACCOUNT || count(everyone) >= PER_ADDRESS) return false;
        for (Key key : new Key[]{account, everyone}) {
            attempts.merge(key, new Attempts(now, 1), (old, one) -> new Attempts(old.started(), old.count() + 1));
        }
        while (attempts.size() > MAX_TRACKED) attempts.remove(attempts.keySet().iterator().next());
        return true;
    }

    private int count(Key key) {
        var found = attempts.get(key);
        return found == null ? 0 : found.count();
    }

    /** A correct password clears its own account's count and only its own attempt for the address. */
    synchronized void succeeded(String address, String username) {
        attempts.remove(new Key(address, username));
        refund(new Key(address, null));
    }

    /** The password was never checked, for example during a database outage. */
    synchronized void notChecked(String address, String username) {
        refund(new Key(address, username));
        refund(new Key(address, null));
    }

    private void refund(Key key) {
        attempts.computeIfPresent(key, (k, old) -> old.count() == 1 ? null : new Attempts(old.started(), old.count() - 1));
    }

    String address(HttpServletRequest request) {
        // Set the header only behind a proxy that replaces what the client sent.
        String forwarded = addressHeader.isBlank() ? null : request.getHeader(addressHeader);
        return network(forwarded == null || forwarded.isBlank() ? request.getRemoteAddr()
                : forwarded.substring(forwarded.lastIndexOf(',') + 1).strip());
    }

    /** One IPv6 customer usually has a whole /64, so a full address would be no limit at all. */
    static String network(String address) {
        if (address.indexOf(':') < 0) return address;
        try {
            // A name with a colon is only ever parsed, never looked up.
            byte[] bytes = InetAddress.getByName(address).getAddress();
            return bytes.length == 16 ? HexFormat.of().formatHex(bytes, 0, 8) + "/64"
                    : InetAddress.getByAddress(bytes).getHostAddress();
        } catch (UnknownHostException malformed) {
            return address;
        }
    }

    static String username(HttpServletRequest request) {
        String name = request.getParameter("username");
        name = name == null ? "" : name.trim();
        return name.length() > 64 ? name.substring(0, 64) : name;
    }

    /** Not a bean, or Spring Boot would also run it outside the security chain. */
    OncePerRequestFilter filter() {
        return new OncePerRequestFilter() {
            @Override protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                    FilterChain chain) throws ServletException, IOException {
                if (request.getMethod().equals("POST") && request.getServletPath().equals("/api/login")
                        && !begin(address(request), username(request))) {
                    response.setHeader("Retry-After", Long.toString(TimeUnit.NANOSECONDS.toSeconds(WINDOW)));
                    response.setStatus(429);
                    return;
                }
                chain.doFilter(request, response);
            }
        };
    }
}
