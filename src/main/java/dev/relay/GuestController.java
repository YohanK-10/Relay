package dev.relay;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.security.Principal;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.AuthorityUtils;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
class GuestController {
    record Info(String username, String partner, Instant expiresAt) {
        static Info of(GuestSeat seat) {
            return seat == null ? null : new Info(seat.username(), seat.partner(), seat.expiresAt());
        }
    }

    private final Guests guests;
    private final GuestLimits limits;
    private final SignInLimits addresses;
    private final LiveDocuments live;

    GuestController(Guests guests, GuestLimits limits, SignInLimits addresses, LiveDocuments live) {
        this.guests = guests;
        this.limits = limits;
        this.addresses = addresses;
        this.live = live;
    }

    @PostMapping("/api/demo")
    @ResponseStatus(HttpStatus.CREATED)
    Info start(Principal principal, HttpServletRequest request, HttpServletResponse response) {
        if (!guests.enabled()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        var current = GuestSeat.of(principal);
        // A repeated click, or a second tab, keeps the workspace this session already has.
        if (current != null && guests.active(current)) return Info.of(current);
        if (principal != null && current == null) throw new ResponseStatusException(HttpStatus.CONFLICT);
        String address = addresses.address(request);
        if (!limits.start(address)) throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS);
        GuestSeat seat;
        try {
            seat = guests.create();
        } catch (RuntimeException failed) {
            limits.notStarted(address);
            throw failed;
        }
        signIn(seat, request, response);
        return Info.of(seat);
    }

    private void signIn(GuestSeat seat, HttpServletRequest request, HttpServletResponse response) {
        // As after a password sign-in, never keep a session id from before it.
        var old = request.getSession(false);
        if (old != null) old.invalidate();
        var session = request.getSession(true);
        // A guest cannot sign in again, so an idle tab must stay signed in until the workspace expires.
        session.setMaxInactiveInterval((int) Math.max(60, Duration.between(Instant.now(), seat.expiresAt()).toSeconds()));
        var context = SecurityContextHolder.createEmptyContext();
        context.setAuthentication(authentication(seat));
        SecurityContextHolder.setContext(context);
        new HttpSessionSecurityContextRepository().saveContext(context, request, response);
        session.setAttribute(SessionLease.KEY, new SessionLease(live));
    }

    static UsernamePasswordAuthenticationToken authentication(GuestSeat seat) {
        return UsernamePasswordAuthenticationToken.authenticated(seat, null,
                AuthorityUtils.createAuthorityList(List.of("ROLE_GUEST")));
    }
}
