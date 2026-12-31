package dev.relay;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.zonky.test.db.postgres.embedded.EmbeddedPostgres;
import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import static org.assertj.core.api.Assertions.assertThat;

class GuestTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static EmbeddedPostgres db;
    private static FakeWorker worker;
    private static ServletWebServerApplicationContext app;
    private static JdbcTemplate jdbc;
    private static URI api;

    @BeforeAll static void start() throws Exception {
        db = LocalRelay.database();
        worker = new FakeWorker(4);
        app = LocalRelay.startGuests(db, 0, worker.url(), "--relay.guests.cleanup-ms=3600000");
        jdbc = app.getBean(JdbcTemplate.class);
        api = URI.create("http://127.0.0.1:" + app.getWebServer().getPort() + "/api/");
    }

    @AfterAll static void stop() throws Exception {
        app.close();
        worker.close();
        db.close();
    }

    /** One browser. Tabs share its cookie and pick a seat with the account header. */
    private static final class Visitor implements AutoCloseable {
        final HttpClient client = HttpClient.newBuilder()
                .cookieHandler(new CookieManager(null, CookiePolicy.ACCEPT_ALL)).build();
        JsonNode me;

        Visitor demo() throws Exception {
            me = call("POST", "demo", null, Map.of(), 201);
            return this;
        }
        String guest() { return me.required("username").asText(); }
        String partner() { return me.required("partner").asText(); }

        JsonNode get(String path, String seat, int expected) throws Exception {
            return call("GET", path, seat, null, expected);
        }

        JsonNode call(String method, String path, String seat, Object body, int expected) throws Exception {
            var request = HttpRequest.newBuilder(api.resolve(path)).timeout(Duration.ofSeconds(15));
            if (seat != null) request.header("X-Relay-Account", seat);
            if (body == null) request.method(method, HttpRequest.BodyPublishers.noBody());
            else {
                var csrf = JSON.readTree(client.send(HttpRequest.newBuilder(api.resolve("csrf")).build(),
                        HttpResponse.BodyHandlers.ofString()).body());
                request.header("Content-Type", "application/json")
                        .header(csrf.required("headerName").asText(), csrf.required("token").asText())
                        .method(method, HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)));
            }
            var response = client.send(request.build(), HttpResponse.BodyHandlers.ofString());
            assertThat(response.statusCode()).as("%s %s as %s", method, path, seat).isEqualTo(expected);
            return expected >= 400 || response.body().isBlank() ? null : JSON.readTree(response.body());
        }

        String note(String title) throws Exception {
            return call("POST", "documents", guest(), Map.of("title", title, "content", "y1:" + title), 201)
                    .required("id").asText();
        }

        @Override public void close() { client.close(); }
    }

    private static Map<String, Object> edit() {
        return Map.of("operationId", UUID.randomUUID(), "update", "y1:edit");
    }

    @Test
    void bothSeatsShareOneWorkspaceThatNobodyElseCanReach() throws Exception {
        try (var one = new Visitor().demo(); var two = new Visitor().demo()) {
            String mine = one.note("Mine"), theirs = two.note("Theirs");
            var session = one.get("session", null, 200);
            assertThat(session.required("guests").asBoolean()).isTrue();
            assertThat(session.required("guest")).isEqualTo(one.me);
            assertThat(one.me.fieldNames()).toIterable().containsExactly("username", "partner", "expiresAt");
            assertThat(one.get("me", one.partner(), 200).required("username").asText()).isEqualTo(one.partner());
            assertThat(one.get("members", one.guest(), 200).findValuesAsText("username"))
                    .containsExactlyInAnyOrder(one.guest(), one.partner());
            for (String seat : List.of(one.guest(), one.partner())) {
                assertThat(one.get("documents", seat, 200).findValuesAsText("id")).containsExactly(mine);
                assertThat(one.call("POST", "documents/" + mine + "/updates", seat, edit(), 200)).isNotNull();
                String path = "documents/" + theirs;
                for (String read : List.of("", "/updates?after=1", "/revisions", "/revisions/1", "/live-ticket")) {
                    one.get(path + read, seat, 404);
                }
                // The same answers as for an id that does not exist.
                for (String id : List.of(theirs, UUID.randomUUID().toString())) {
                    one.call("POST", "documents/" + id + "/updates", seat, edit(), 404);
                    one.call("PUT", "documents/" + id, seat, Map.of("title", "x", "content", "y1:x", "version", 1), 404);
                    one.call("POST", "documents/" + id + "/trash", seat, Map.of("version", 1, "trashed", true), 409);
                }
            }
            assertThat(two.get("documents/" + theirs, two.guest(), 200).required("version").asInt()).isEqualTo(1);
            assertThat(one.get("documents/" + mine + "/revisions", null, 200).findValuesAsText("author"))
                    .contains(one.guest(), one.partner());
            // A header can only name the partner this session was given.
            for (String other : List.of("alice", two.guest(), two.partner())) one.get("documents", other, 401);
        }
    }

    @Test
    void guestsAndThePermanentWorkspaceCannotReachEachOther() throws Exception {
        var store = app.getBean(DocumentStore.class);
        var secret = store.create("alice", "Private", "y1:private");
        try (var guest = new Visitor().demo()) {
            String note = guest.note("Guest");
            guest.get("documents/" + secret.id(), guest.guest(), 404);
            guest.call("POST", "documents/" + secret.id() + "/updates", guest.guest(), edit(), 404);
            for (String path : List.of("invitations", "members/sam/role", "members/sam/remove")) {
                guest.call("POST", path, guest.guest(),
                        Map.of("username", "casey", "role", "editor", "expectedRole", "editor"), 403);
            }
            guest.get("invitations", guest.guest(), 403);
            assertThat(store.find("alice", UUID.fromString(note))).isEmpty();
            assertThat(store.list("alice")).extracting(DocumentStore.Summary::id).doesNotContain(UUID.fromString(note));
            assertThat(store.find("alice", secret.id())).get().extracting(Document::version).isEqualTo(1L);
        }
    }

    @Test
    void aStrangersEditDoesNotRejectTheWritersItIsBatchedWith() throws Exception {
        try (var one = new Visitor().demo(); var two = new Visitor().demo()) {
            var id = UUID.fromString(one.note("Busy"));
            var saves = app.getBean(SaveQueue.class);
            var stall = new java.util.concurrent.CountDownLatch(1);
            worker.stall = stall;
            var good = new ArrayList<CompletableFuture<UpdateLog.Receipt>>();
            var bad = new ArrayList<CompletableFuture<UpdateLog.Receipt>>();
            try {
                for (int i = 0; i < 6; i++) {
                    bad.add(saves.enqueue(id, new UpdateLog.Edit(two.guest(), UUID.randomUUID(), "y1:bad")));
                    good.add(saves.enqueue(id, new UpdateLog.Edit(one.guest(), UUID.randomUUID(), "y1:good")));
                }
            } finally { stall.countDown(); }
            for (var save : good) assertThat(save.get(15, TimeUnit.SECONDS).version()).isGreaterThan(1);
            for (var save : bad) assertThat(save.handle((ok, error) -> error).get(15, TimeUnit.SECONDS)).isNotNull();
            assertThat(jdbc.queryForList("SELECT DISTINCT author FROM document_revisions WHERE document_id = ?",
                    String.class, id)).containsExactly(one.guest());
        }
    }

    @Test
    void expiryRefusesAccessClosesSocketsAndDeletesOnlyThatWorkspace() throws Exception {
        var guests = app.getBean(Guests.class);
        try (var old = new Visitor().demo(); var kept = new Visitor().demo()) {
            String gone = old.note("Gone"), stays = kept.note("Stays");
            String ticket = old.get("documents/" + gone + "/live-ticket", old.partner(), 200).required("ticket").asText();
            var closed = new CompletableFuture<Integer>();
            var opened = new CompletableFuture<String>();
            old.client.newWebSocketBuilder().subprotocols("relay.v1", "ticket." + ticket)
                    .buildAsync(URI.create(api.toString().replace("http:", "ws:").replace("/api/", "/live")),
                            new WebSocket.Listener() {
                                @Override public CompletionStage<?> onText(WebSocket ws, CharSequence data, boolean last) {
                                    opened.complete(data.toString());
                                    ws.request(1);
                                    return null;
                                }
                                @Override public CompletionStage<?> onClose(WebSocket ws, int code, String reason) {
                                    closed.complete(code);
                                    return null;
                                }
                            }).get(10, TimeUnit.SECONDS);
            assertThat(opened.get(10, TimeUnit.SECONDS)).contains(old.partner());

            long workspace = jdbc.queryForObject("SELECT workspace_id FROM documents WHERE id = ?", Long.class,
                    UUID.fromString(gone));
            jdbc.update("UPDATE demo_workspaces SET expires_at = now() WHERE workspace_id = ?", workspace);
            old.get("documents", old.guest(), 403); // Refused at once, before any cleanup.
            old.get("documents/" + gone, old.partner(), 404);
            guests.removeExpired();
            assertThat(closed.get(10, TimeUnit.SECONDS)).isEqualTo(1008);
            for (String table : List.of("documents", "workspace_members", "demo_workspaces")) {
                assertThat(jdbc.queryForObject("SELECT count(*) FROM " + table + " WHERE workspace_id = ?",
                        Integer.class, workspace)).as(table).isZero();
            }
            assertThat(jdbc.queryForObject("SELECT count(*) FROM workspaces WHERE id = ?", Integer.class, workspace)).isZero();
            assertThat(jdbc.queryForObject("SELECT count(*) FROM document_revisions WHERE document_id = ?",
                    Integer.class, UUID.fromString(gone))).isZero();
            kept.get("documents/" + stays, kept.guest(), 200);
            // The same browser can start again.
            String before = old.guest();
            assertThat(old.demo().guest()).isNotEqualTo(before);
            assertThat(old.get("documents", old.guest(), 200)).isEmpty();
        }
    }

    @Test
    void endingTheDemoStopsBothSeatsAndRepeatedClicksKeepOneWorkspace() throws Exception {
        try (var visitor = new Visitor().demo()) {
            var first = visitor.me;
            assertThat(visitor.demo().me).isEqualTo(first);
            String code = visitor.guest().substring("guest-".length());
            visitor.call("POST", "logout", visitor.partner(), Map.of(), 204);
            visitor.get("documents", null, 401);
            assertThat(app.getBean(Guests.class).workspaceOf("teammate-" + code)).isEqualTo(DocumentStore.WORKSPACE);
            app.getBean(Guests.class).removeExpired();
            assertThat(jdbc.queryForObject("SELECT count(*) FROM demo_workspaces WHERE code = ?", Integer.class, code)).isZero();
        }
    }

    @Test
    void largeEditsAreCaughtUpWithOneSnapshot() throws Exception {
        try (var visitor = new Visitor().demo()) {
            String id = visitor.note("Large");
            var large = Map.of("operationId", UUID.randomUUID(), "update", "y1:" + "a".repeat(90_000));
            visitor.call("POST", "documents/" + id + "/updates", null, large, 200);
            var small = visitor.get("documents/" + id + "/updates?after=1", null, 200);
            assertThat(small.required("updates")).hasSize(1);
            for (int i = 0; i < 2; i++) {
                visitor.call("POST", "documents/" + id + "/updates", null,
                        Map.of("operationId", UUID.randomUUID(), "update", "y1:" + "b".repeat(90_000)), 200);
            }
            var caughtUp = visitor.get("documents/" + id + "/updates?after=1", null, 200);
            assertThat(caughtUp.required("updates")).isEmpty();
            assertThat(caughtUp.required("snapshot").asText()).startsWith("y1:");
            assertThat(caughtUp.required("version").asInt()).isEqualTo(4);
        }
    }

    @Test
    void aGuestCanKeepOnlySoManyDocumentsEvenInParallel() throws Exception {
        var store = app.getBean(DocumentStore.class);
        var seat = app.getBean(Guests.class).create();
        try (var pool = Executors.newFixedThreadPool(6)) {
            var results = new ArrayList<java.util.concurrent.Future<?>>();
            for (int i = 0; i < Guests.MAX_NOTES + 10; i++) {
                results.add(pool.submit(() -> store.create(seat.username(), "Note", "text")));
            }
            int refused = 0;
            for (var result : results) {
                try { result.get(); } catch (java.util.concurrent.ExecutionException full) { refused++; }
            }
            assertThat(refused).isEqualTo(10);
        }
        assertThat(store.list(seat.partner())).hasSize(Guests.MAX_NOTES);
    }

    @Test
    void demoIsOffUnlessEnabledAndRefusesNewWorkspacesWhenFull() throws Exception {
        try (var other = LocalRelay.database();
             var off = LocalRelay.start(other, 0, UUID.randomUUID().toString())) {
            var guests = off.getBean(Guests.class);
            assertThat(guests.enabled()).isFalse();
            try (var visitor = new AccountTest.Browser(
                    URI.create("http://127.0.0.1:" + off.getWebServer().getPort() + "/api/"))) {
                assertThat(visitor.get("session", 200).required("guests").asBoolean()).isFalse();
                visitor.post("demo", Map.of(), 404);
            }
        }
        try (var other = LocalRelay.database();
             var full = LocalRelay.startGuests(other, 0, "", "--relay.guests.max-workspaces=1");
             var first = new AccountTest.Browser(URI.create("http://127.0.0.1:" + full.getWebServer().getPort() + "/api/"));
             var second = new AccountTest.Browser(URI.create("http://127.0.0.1:" + full.getWebServer().getPort() + "/api/"))) {
            first.post("demo", Map.of(), 201);
            // More than the hourly limit. A full server must not use up a visitor's attempts.
            for (int i = 0; i < 12; i++) second.post("demo", Map.of(), 503);
            full.getBean(JdbcTemplate.class).update("UPDATE demo_workspaces SET expires_at = now()");
            full.getBean(Guests.class).removeExpired();
            second.post("demo", Map.of(), 201);
        }
    }
}
