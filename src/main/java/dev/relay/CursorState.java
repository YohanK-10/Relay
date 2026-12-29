package dev.relay;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/** Latest ephemeral selection for one authenticated socket. No document text. */
final class CursorState {
    static final int LIMIT = 32;
    private static final Pattern POSITION = Pattern.compile("[A-Za-z0-9_-]{1,512}");
    private static final Pattern USER = Pattern.compile("[a-z][a-z0-9_-]{2,31}");
    private static final long LIFETIME = TimeUnit.SECONDS.toNanos(15);
    private final String username;
    private long nextWindow;
    private int received;
    private long touched;
    private Cursor visible;

    record Cursor(String username, String anchor, String head) {
        Cursor {
            if (username == null || !USER.matcher(username).matches() || !position(anchor) || !position(head)) {
                throw new IllegalArgumentException("Invalid cursor");
            }
        }
    }

    CursorState(String username) {
        this.username = username;
    }

    private static boolean position(String text) {
        return text != null && POSITION.matcher(text).matches();
    }

    synchronized boolean receive(ObjectMapper json, String payload, long now) {
        // Charge invalid frames too. Coalesce accepted movements before a room refresh.
        if (received == 0 || now - nextWindow >= 0) {
            nextWindow = now + TimeUnit.SECONDS.toNanos(1);
            received = 0;
        }
        if (received >= 8) return false;
        received++;
        if (payload.length() > 1500) return false;
        try {
            JsonNode frame = json.readerFor(JsonNode.class)
                    .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS,
                            DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY)
                    .readValue(payload);
            if (frame == null || !frame.isObject() || frame.size() != 3 ||
                    !"cursor".equals(frame.path("type").textValue())) return false;
            JsonNode anchor = frame.path("anchor"), head = frame.path("head");
            if (anchor.isNull() && head.isNull()) {
                boolean changed = visible != null;
                visible = null;
                return changed;
            }
            Cursor next = new Cursor(username, anchor.textValue(), head.textValue());
            touched = now;
            if (next.equals(visible)) return false;
            visible = next;
            return true;
        } catch (JsonProcessingException | IllegalArgumentException invalid) {
            return false;
        }
    }

    synchronized boolean expire(long now) {
        if (visible == null || now - touched < LIFETIME) return false;
        visible = null;
        return true;
    }

    synchronized Cursor current(String role, long now) {
        if (!"owner".equals(role) && !"editor".equals(role)) visible = null;
        expire(now);
        return visible;
    }
}
