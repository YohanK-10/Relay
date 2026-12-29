package dev.relay;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import static org.assertj.core.api.Assertions.assertThat;

class AccountTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void ownerInvitesViewerAndLogoutInvalidatesOnlyThatSession() throws Exception {
        try (var db = LocalRelay.database(); var app = LocalRelay.start(db, 0)) {
            URI api = URI.create("http://127.0.0.1:" + app.getWebServer().getPort() + "/api/");
            try (var owner = new Browser(api); var guest = new Browser(api);
                 var replay = HttpClient.newHttpClient()) {
                var invite = Map.of("username", "casey", "role", "viewer");
                guest.post("invitations", invite, 401);
                owner.login("alice", LocalRelay.ALICE_PASSWORD, 204);
                var note = owner.post("documents", Map.of("title", "Notes", "content", "Draft"), 201);
                String path = "documents/" + note.required("id").asText();
                owner.post("invitations", Map.of("username", "casey", "role", "owner"), 400);
                owner.post("invitations", Map.of("username", "sam", "role", "viewer"), 409);

                String password = "Camp & ridge + 2027";
                String expired = owner.post("invitations", Map.of("username", "nora", "role", "editor"), 201)
                        .required("token").asText();
                assertThat(app.getBean(JdbcTemplate.class).update("""
                        UPDATE workspace_invitations SET expires_at = now() - interval '1 minute'
                        WHERE username = ?
                        """, "nora")).isEqualTo(1);
                guest.post("invitations/accept", Map.of("token", expired, "password", password), 400);

                // Reissuing at a lower privilege must invalidate the old link.
                String old = owner.post("invitations", Map.of("username", "casey", "role", "editor"), 201)
                        .required("token").asText();
                var issued = owner.post("invitations", invite, 201);
                assertThat(issued.required("expiresAt").asText()).isNotBlank();
                String token = issued.required("token").asText();
                guest.post("invitations/accept", Map.of("token", old, "password", password), 400);
                guest.post("invitations/accept", Map.of("token", token, "password", "short"), 400);
                var acceptance = Map.of("token", token, "password", password);
                var account = guest.post("invitations/accept", acceptance, 201);
                assertThat(account.required("username").asText()).isEqualTo("casey");
                assertThat(account.required("role").asText()).isEqualTo("viewer");
                guest.post("invitations/accept", acceptance, 400);
                guest.login("casey", "incorrect-credentials", 401);
                guest.get(path, 401);
                guest.login("casey", password, 204);
                assertThat(guest.get("me", 200).required("role").asText()).isEqualTo("viewer");
                assertThat(owner.get("members", 200).findValuesAsText("username")).containsOnlyOnce("casey");
                assertThat(guest.get(path, 200)).isEqualTo(note);
                guest.post("documents", Map.of("title", "Forbidden", "content", "Draft"), 403);
                guest.post("invitations", Map.of("username", "nora", "role", "editor"), 403);
                assertThat(guest.get(path + "/live-ticket", 200).required("ticket").asText()).isNotBlank();

                String cookie = guest.sessionCookie();
                guest.post("logout", Map.of(), 204);
                guest.get(path, 401);
                // Check the server invalidated the old session even if a client retained the cookie.
                for (String endpoint : new String[]{path, path + "/live-ticket"}) {
                    var oldRequest = HttpRequest.newBuilder(api.resolve(endpoint)).timeout(Duration.ofSeconds(10))
                            .header("Cookie", cookie).GET().build();
                    assertThat(replay.send(oldRequest, HttpResponse.BodyHandlers.discarding()).statusCode())
                            .as("old session GET %s", endpoint).isEqualTo(401);
                }
                assertThat(owner.get(path, 200)).isEqualTo(note);
            }
        }
    }

    static final class Browser implements AutoCloseable {
        private final URI api;
        private final CookieManager cookies = new CookieManager(null, CookiePolicy.ACCEPT_ALL);
        private final HttpClient client = HttpClient.newBuilder().cookieHandler(cookies)
                .connectTimeout(Duration.ofSeconds(5)).build();

        Browser(URI api) {
            this.api = api;
        }

        String sessionCookie() {
            return cookies.getCookieStore().getCookies().stream()
                    .filter(cookie -> cookie.getName().equals("JSESSIONID"))
                    .map(cookie -> cookie.getName() + "=" + cookie.getValue()).findFirst().orElseThrow();
        }

        JsonNode get(String path, int expected) throws Exception {
            return send(HttpRequest.newBuilder(api.resolve(path)).GET(), expected);
        }

        void login(String username, String password, int expected) throws Exception {
            String form = "username=" + URLEncoder.encode(username, StandardCharsets.UTF_8)
                    + "&password=" + URLEncoder.encode(password, StandardCharsets.UTF_8);
            submit("login", "application/x-www-form-urlencoded", form, expected);
        }

        JsonNode post(String path, Map<String, String> body, int expected) throws Exception {
            return submit(path, "application/json", JSON.writeValueAsString(body), expected);
        }

        private JsonNode submit(String path, String type, String payload, int expected) throws Exception {
            var csrf = get("csrf", 200);
            return send(HttpRequest.newBuilder(api.resolve(path)).header("Content-Type", type)
                    .header(csrf.required("headerName").asText(), csrf.required("token").asText())
                    .POST(HttpRequest.BodyPublishers.ofString(payload)), expected);
        }

        private JsonNode send(HttpRequest.Builder builder, int expected) throws Exception {
            var request = builder.timeout(Duration.ofSeconds(10)).build();
            var response = client.send(request, HttpResponse.BodyHandlers.ofString());
            assertThat(response.statusCode()).as("%s %s", request.method(), request.uri().getPath())
                    .isEqualTo(expected);
            return expected >= 400 || response.body().isBlank() ? null : JSON.readTree(response.body());
        }

        @Override public void close() {
            client.close();
        }
    }

    @Test
    void normalModeHasNoDemoAccessAndRejectsAnEditorWithStaleIdentity() throws Exception {
        String password = java.util.UUID.randomUUID().toString();
        try (var db = LocalRelay.database(); var app = LocalRelay.start(db, 0, password)) {
            URI api = URI.create("http://127.0.0.1:" + app.getWebServer().getPort() + "/api/");
            try (var owner = new Browser(api)) {
                assertThat(owner.get("session", 200).required("demo").asBoolean()).isFalse();
                owner.login("alice", LocalRelay.ALICE_PASSWORD, 401);
                String basic = java.util.Base64.getEncoder().encodeToString(
                        ("alice:" + password).getBytes(StandardCharsets.UTF_8));
                owner.send(HttpRequest.newBuilder(api.resolve("me")).header("Authorization","Basic " + basic), 401);
                owner.login("alice", password, 204);
                assertThat(owner.get("members", 200).findValuesAsText("username")).containsExactly("alice");
                owner.send(HttpRequest.newBuilder(api.resolve("documents")).header("X-Relay-Account", "sam"), 401);
                owner.get("documents", 200);
            }
        }
    }
}

