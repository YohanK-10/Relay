package dev.relay;

import java.security.SecureRandom;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.UUID;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

/**
 * Temporary workspaces for people trying Relay without an account. A guest has no row
 * in accounts, so no password can ever sign in as one. Only the session that created
 * the workspace can use it.
 */
@Service
class Guests {
    static final int MAX_NOTES = 20;
    private static final Logger log = LoggerFactory.getLogger(Guests.class);
    private static final Pattern NAME = Pattern.compile("(?:guest|teammate)-([a-z0-9]{6})");
    // No characters that are easy to confuse when two people compare names.
    private static final String ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
    private static final long CREATION_LOCK = 0x52454c4159L;
    private static final int CLEANUP_BATCH = 20;

    private final SecureRandom random = new SecureRandom();
    private final JdbcClient jdbc;
    private final ApplicationEventPublisher events;
    private final TransactionTemplate transaction;
    private final boolean enabled;
    private final int maxWorkspaces;
    private final long lifeSeconds;

    Guests(JdbcClient jdbc, ApplicationEventPublisher events, PlatformTransactionManager transactions,
           @Value("${relay.guests.enabled:false}") boolean enabled,
           @Value("${relay.demo.enabled:false}") boolean fixtures,
           @Value("${relay.guests.max-workspaces:100}") int maxWorkspaces,
           @Value("${relay.guests.life-seconds:7200}") long lifeSeconds) {
        // The local fixtures have known passwords and skip the visitor limits.
        if (enabled && fixtures) throw new IllegalStateException("Choose relay.guests.enabled or relay.demo.enabled");
        this.jdbc = jdbc;
        this.events = events;
        this.transaction = new TransactionTemplate(transactions);
        this.enabled = enabled;
        this.maxWorkspaces = maxWorkspaces;
        this.lifeSeconds = lifeSeconds;
    }

    boolean enabled() { return enabled; }

    static boolean isGuest(String username) {
        return NAME.matcher(username).matches();
    }

    /**
     * The one workspace this person can use. Resolve it once per operation. An expired
     * guest resolves to the permanent workspace, where the membership check refuses them.
     */
    long workspaceOf(String username) {
        var name = NAME.matcher(username);
        if (!enabled || !name.matches()) return DocumentStore.WORKSPACE;
        return jdbc.sql("SELECT workspace_id FROM demo_workspaces WHERE code = ? AND expires_at > clock_timestamp()")
                .param(name.group(1)).query(Long.class).optional().orElse(DocumentStore.WORKSPACE);
    }

    boolean active(GuestSeat seat) {
        return workspaceOf(seat.username()) == seat.workspace();
    }

    /** Characters in a document, for charging a save that rewrites it. */
    int sizeOf(GuestSeat seat, UUID document) {
        return jdbc.sql("SELECT length(content) FROM documents WHERE id = ? AND workspace_id = ?")
                .params(document, seat.workspace()).query(Integer.class).optional().orElse(0);
    }

    /** Creates an empty workspace. The first page to open it adds the sample documents. */
    GuestSeat create() {
        return transaction.execute(status -> {
            // Count under a lock, or a burst on two replicas could pass the limit together.
            jdbc.sql("SELECT pg_advisory_xact_lock(?)").param(CREATION_LOCK).query(rs -> {});
            int used = jdbc.sql("SELECT count(*) FROM demo_workspaces").query(Integer.class).single();
            if (used >= maxWorkspaces) {
                throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Every demo workspace is in use");
            }
            String code = unusedCode();
            String guest = "guest-" + code, teammate = "teammate-" + code;
            long id = jdbc.sql("""
                    INSERT INTO workspaces (id, name) VALUES (nextval('demo_workspace_ids'), 'Demo workspace')
                    RETURNING id
                    """).query(Long.class).single();
            // Editors, not owners. Only an owner can invite people or change roles.
            jdbc.sql("""
                    INSERT INTO workspace_members (workspace_id, username, role)
                    VALUES (?, ?, 'editor'), (?, ?, 'editor')
                    """).params(id, guest, id, teammate).update();
            Instant expires = jdbc.sql("""
                    INSERT INTO demo_workspaces (workspace_id, code, expires_at)
                    VALUES (?, ?, clock_timestamp() + ? * interval '1 second') RETURNING expires_at
                    """).params(id, code, lifeSeconds).query(OffsetDateTime.class).single().toInstant();
            return new GuestSeat(guest, teammate, id, expires);
        });
    }

    private String unusedCode() {
        while (true) {
            var code = new StringBuilder();
            for (int i = 0; i < 6; i++) code.append(ALPHABET.charAt(random.nextInt(ALPHABET.length())));
            // An account created before these names were reserved may already use one.
            boolean taken = jdbc.sql("""
                    SELECT EXISTS (SELECT 1 FROM demo_workspaces WHERE code = :code
                        UNION ALL SELECT 1 FROM accounts WHERE username IN ('guest-' || :code, 'teammate-' || :code))
                    """).param("code", code.toString()).query(Boolean.class).single();
            if (!taken) return code.toString();
        }
    }

    /** Ends access now. The next cleanup deletes the content. */
    void end(GuestSeat seat) {
        transaction.executeWithoutResult(status -> {
            jdbc.sql("UPDATE demo_workspaces SET expires_at = clock_timestamp() WHERE workspace_id = ?")
                    .param(seat.workspace()).update();
            jdbc.sql("DELETE FROM workspace_members WHERE workspace_id = ?").param(seat.workspace()).update();
            events.publishEvent(new Accounts.MembershipChanged(seat.username()));
        });
    }

    // Runs even with the demo turned off, so turning it off still deletes what visitors wrote.
    @Scheduled(fixedDelayString = "${relay.guests.cleanup-ms:60000}")
    public void removeExpired() {
        int removed;
        do {
            removed = transaction.execute(status -> removeBatch());
            if (removed > 0) log.info("Deleted {} expired demo workspaces", removed);
        } while (removed == CLEANUP_BATCH);
    }

    private int removeBatch() {
        // Another replica may be deleting too. Each takes different rows.
        List<Long> expired = jdbc.sql("""
                SELECT workspace_id FROM demo_workspaces WHERE expires_at <= clock_timestamp()
                ORDER BY expires_at LIMIT ? FOR UPDATE SKIP LOCKED
                """).param(CLEANUP_BATCH).query(Long.class).list();
        if (expired.isEmpty()) return 0;
        // Memberships go first. That waits for a save holding one, and refuses later saves.
        for (String table : List.of("workspace_members", "documents", "demo_workspaces")) {
            jdbc.sql("DELETE FROM " + table + " WHERE workspace_id IN (:ids)").param("ids", expired).update();
        }
        jdbc.sql("DELETE FROM workspaces WHERE id IN (:ids)").param("ids", expired).update();
        events.publishEvent(new Accounts.MembershipChanged("expired guests")); // Closes their open sockets.
        return expired.size();
    }
}
