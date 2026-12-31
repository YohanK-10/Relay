package dev.relay;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.OffsetDateTime;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.context.event.EventListener;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
class Accounts implements UserDetailsService {
    private static final long WORKSPACE = DocumentStore.WORKSPACE;
    private static final Set<String> RESERVED = Set.of("alice", "sam", "eve", "bob");
    private final SecureRandom random = new SecureRandom();
    private final JdbcClient jdbc;
    private final PasswordEncoder passwords;
    private final boolean demo;
    private final ApplicationEventPublisher events;
    private final Guests guests;

    Accounts(JdbcClient jdbc, PasswordEncoder passwords, @Value("${relay.demo.enabled:false}") boolean demo,
             ApplicationEventPublisher events, Guests guests) {
        this.jdbc = jdbc;
        this.passwords = passwords;
        this.demo = demo;
        this.events = events;
        this.guests = guests;
    }

    @EventListener
    public void bootstrap(ApplicationReadyEvent event) {
        if (demo) return;
        var password = event.getApplicationContext().getEnvironment().getProperty("relay.bootstrap.alice-password");
        if (password == null || password.isBlank()) return;
        if (!validPassword(password)) throw new IllegalStateException("Invalid bootstrap password length");
        // Alice's owner membership comes from V2/V3. Never reset an existing password at startup.
        jdbc.sql("INSERT INTO accounts VALUES ('alice', ?) ON CONFLICT DO NOTHING")
                .param(passwords.encode(password)).update();
    }

    @Override
    public UserDetails loadUserByUsername(String username) {
        String hash = jdbc.sql("SELECT password_hash FROM accounts WHERE username = ?")
                .param(username).query(String.class).optional()
                .orElseThrow(() -> new UsernameNotFoundException("Unknown account"));
        return User.withUsername(username).password(hash).roles("USER").build();
    }

    record RosterMember(String username, String role, boolean manageable) {}
    record MembershipChanged(String username) {}

    // The only method here a demo guest can use. The others manage workspace 1, where a guest is nobody.
    List<RosterMember> members(String actor) {
        long workspace = guests.workspaceOf(actor);
        var members = jdbc.sql("""
                SELECT m.username, m.role, a.role = 'owner' AND m.role <> 'owner'
                       AND a.username <> m.username AND u.username IS NOT NULL
                FROM workspace_members m
                JOIN workspace_members a ON a.workspace_id = m.workspace_id AND a.username = ?
                LEFT JOIN accounts u ON u.username = m.username
                WHERE m.workspace_id = ? AND (? OR u.username IS NOT NULL)
                ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, m.username
                """).params(actor, workspace, demo || workspace != WORKSPACE).query((rs, i) -> new RosterMember(
                        rs.getString(1), rs.getString(2), rs.getBoolean(3) && !RESERVED.contains(rs.getString(1)))).list();
        if (members.isEmpty()) throw new AccessDeniedException("Membership required");
        return members;
    }

    record Invitation(String token, String username, String role, OffsetDateTime expiresAt) {}
    record Preview(String username, String role, String invitedBy) {}
    record Pending(UUID invitationId, String username, String role, OffsetDateTime expiresAt) {}

    Preview preview(String token) {
        if (token == null || !token.matches("[A-Za-z0-9_-]{43}")) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        return jdbc.sql("""
                SELECT username, role, invited_by FROM workspace_invitations
                WHERE workspace_id = ? AND token_hash = ? AND expires_at > clock_timestamp()
                """).params(WORKSPACE, digest(token)).query(Preview.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.BAD_REQUEST));
    }

    @Transactional
    public List<Pending> pending(String actor) {
        requireOwner(actor);
        return jdbc.sql("""
                SELECT invitation_id, username, role, expires_at FROM workspace_invitations
                WHERE workspace_id = ? AND expires_at > clock_timestamp() ORDER BY expires_at DESC
                """).param(WORKSPACE).query(Pending.class).list();
    }

    @Transactional
    public void cancel(String actor, UUID id) {
        requireOwner(actor);
        int changed = jdbc.sql("""
                DELETE FROM workspace_invitations WHERE workspace_id = ? AND invitation_id = ?
                """).params(WORKSPACE, id).update();
        if (changed != 1) throw new ResponseStatusException(HttpStatus.CONFLICT);
    }

    @Transactional
    public Invitation replace(String actor, UUID id) {
        requireOwner(actor);
        var old = jdbc.sql("""
                SELECT username, role FROM workspace_invitations
                WHERE workspace_id = ? AND invitation_id = ? AND expires_at > clock_timestamp() FOR UPDATE
                """).params(WORKSPACE, id).query(DocumentStore.Member.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.CONFLICT));
        return invite(actor, old.username(), old.role());
    }

    private void requireOwner(String actor) {
        boolean owner = jdbc.sql("""
                SELECT username FROM workspace_members
                WHERE workspace_id = ? AND username = ? AND role = 'owner' FOR SHARE
                """).params(WORKSPACE, actor).query(String.class).optional().isPresent();
        if (!owner) throw new AccessDeniedException("Owner required");
    }

    private static boolean assignable(String role) {
        return "editor".equals(role) || "viewer".equals(role);
    }

    private void lockMember(String actor, String username, String expectedRole) {
        requireOwner(actor);
        if (actor.equals(username) || RESERVED.contains(username)) {
            throw new AccessDeniedException("Protected member");
        }
        if (!assignable(expectedRole)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid role");
        // Hold the same membership row that document writes lock. A stale
        // dialog must not overwrite an intervening promotion or downgrade.
        String current = jdbc.sql("""
                SELECT m.role FROM workspace_members m
                JOIN accounts u ON u.username = m.username
                WHERE m.workspace_id = ? AND m.username = ? AND m.role IN ('editor','viewer')
                FOR UPDATE OF m
                """).params(WORKSPACE, username).query(String.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Member unavailable"));
        if (!current.equals(expectedRole)) throw new ResponseStatusException(HttpStatus.CONFLICT, "Role changed");
    }

    @Transactional
    public DocumentStore.Member changeRole(String actor, String username, String expectedRole, String role) {
        lockMember(actor, username, expectedRole);
        if (!assignable(role)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid role");
        if (!role.equals(expectedRole)) {
            jdbc.sql("UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND username = ?")
                    .params(role, WORKSPACE, username).update();
            events.publishEvent(new MembershipChanged(username));
        }
        return new DocumentStore.Member(username, role);
    }

    @Transactional
    public void removeMember(String actor, String username, String expectedRole) {
        lockMember(actor, username, expectedRole);
        // Keep account identity and attribution intact. Removing a membership
        // must never allow someone else to claim the former writer's name.
        jdbc.sql("DELETE FROM workspace_members WHERE workspace_id = ? AND username = ?")
                .params(WORKSPACE, username).update();
        events.publishEvent(new MembershipChanged(username));
    }

    @Transactional
    public Invitation invite(String actor, String username, String role) {
        requireOwner(actor);
        if (username == null || !username.matches("[a-z][a-z0-9_-]{2,31}") || !assignable(role)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid username or role");
        }
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        String token = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        OffsetDateTime expiry = jdbc.sql("""
                INSERT INTO workspace_invitations (workspace_id, username, role, token_hash, expires_at, invited_by)
                VALUES (?, ?, ?, ?, clock_timestamp() + interval '24 hours', ?)
                ON CONFLICT (workspace_id, username) DO UPDATE
                SET role = EXCLUDED.role, token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at,
                    invited_by = EXCLUDED.invited_by, invitation_id = EXCLUDED.invitation_id
                RETURNING expires_at
                """).params(WORKSPACE, username, role, digest(token), actor).query(OffsetDateTime.class).single();
        // Check after locking the invitation row. If acceptance won the race,
        // this transaction rolls back without issuing another usable link.
        if (RESERVED.contains(username) || Guests.isGuest(username) || jdbc.sql("""
                SELECT EXISTS (SELECT 1 FROM accounts WHERE username = ?
                    UNION ALL SELECT 1 FROM workspace_members WHERE username = ?)
                """).params(username, username).query(Boolean.class).single()) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Username already in use");
        }
        return new Invitation(token, username, role, expiry);
    }

    @Transactional
    public DocumentStore.Member accept(String token, String password) {
        if (token == null || !token.matches("[A-Za-z0-9_-]{43}") || !validPassword(password)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid invitation or password");
        }
        // A single DELETE claims the token once. Rolling back also restores it.
        var grant = jdbc.sql("""
                DELETE FROM workspace_invitations
                WHERE workspace_id = ? AND token_hash = ? AND expires_at > clock_timestamp()
                RETURNING username, role
                """).params(WORKSPACE, digest(token)).query(DocumentStore.Member.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid or expired invitation"));
        // An invitation from before demo names were reserved.
        if (Guests.isGuest(grant.username())) throw new ResponseStatusException(HttpStatus.CONFLICT, "Username reserved");
        int created = jdbc.sql("INSERT INTO accounts VALUES (?, ?) ON CONFLICT DO NOTHING")
                .params(grant.username(), passwords.encode(password)).update();
        if (created == 0) throw new ResponseStatusException(HttpStatus.CONFLICT, "Username already in use");
        int joined = jdbc.sql("""
                INSERT INTO workspace_members (workspace_id, username, role) VALUES (?, ?, ?)
                ON CONFLICT DO NOTHING
                """).params(WORKSPACE, grant.username(), grant.role()).update();
        if (joined == 0) throw new ResponseStatusException(HttpStatus.CONFLICT, "Already a member");
        return grant;
    }

    static boolean validPassword(String password) {
        return password != null && !password.isBlank() && password.codePointCount(0, password.length()) >= 12
                && password.getBytes(StandardCharsets.UTF_8).length <= 72;
    }

    private static String digest(String token) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(token.getBytes(StandardCharsets.US_ASCII)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
