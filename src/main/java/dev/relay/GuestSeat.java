package dev.relay;

import java.io.Serializable;
import java.security.Principal;
import java.time.Instant;
import org.springframework.security.core.Authentication;

/** One of the two people a demo visitor can be. Both seats share one workspace and one browser session. */
record GuestSeat(String username, String partner, long workspace, Instant expiresAt)
        implements Principal, Serializable {
    @Override public String getName() { return username; }

    static GuestSeat of(Principal principal) {
        return principal instanceof Authentication auth && auth.getPrincipal() instanceof GuestSeat seat ? seat : null;
    }

    GuestSeat other() { return new GuestSeat(partner, username, workspace, expiresAt); }
}
