package dev.relay;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import static org.assertj.core.api.Assertions.assertThat;

class DocumentApiTest {
    private final TestRestTemplate http = new TestRestTemplate();
    private final TestRestTemplate alice = http.withBasicAuth("alice", LocalRelay.ALICE_PASSWORD);
    private final TestRestTemplate bob = http.withBasicAuth("bob", LocalRelay.BOB_PASSWORD);
    private final TestRestTemplate sam = http.withBasicAuth("sam", LocalRelay.SAM_PASSWORD);
    private final TestRestTemplate eve = http.withBasicAuth("eve", LocalRelay.EVE_PASSWORD);

    // TestRestTemplate does not maintain a browser cookie jar. Send the session
    // cookie and its matching token together so a 403 tests the intended rule.
    private static HttpHeaders csrf(TestRestTemplate client, String host) {
        var response = client.getForEntity(host + "/api/csrf", JsonNode.class);
        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
        var cookie = response.getHeaders().getFirst(HttpHeaders.SET_COOKIE);
        assertThat(cookie).startsWith("JSESSIONID=");
        var token = response.getBody();
        assertThat(token).isNotNull();
        var headers = new HttpHeaders();
        headers.set(HttpHeaders.COOKIE, cookie.split(";", 2)[0]);
        headers.set(token.required("headerName").asText(), token.required("token").asText());
        return headers;
    }

    @Test
    void committedDocumentSurvivesApplicationRestart() throws Exception {
        try (var db = LocalRelay.database()) {
            Document saved;
            String location;
            try (var app = LocalRelay.start(db, 0)) {
                String host = "http://127.0.0.1:" + app.getWebServer().getPort();
                var input = new DocumentController.CreateDocument("Notes", "Hello, Relay!\nCafé");
                var response = alice.postForEntity(host + "/api/documents",
                        new HttpEntity<>(input, csrf(alice, host)), Document.class);
                assertThat(response.getStatusCode()).isEqualTo(HttpStatus.CREATED);
                saved = response.getBody();
                assertThat(saved).isNotNull();
                assertThat(saved.id()).isNotNull();
                assertThat(saved.title()).isEqualTo(input.title());
                assertThat(saved.content()).isEqualTo(input.content());
                location = response.getHeaders().getLocation().getPath();
                assertThat(location).isEqualTo("/api/documents/" + saved.id());
            }
            try (var restarted = LocalRelay.start(db, 0)) {
                String host = "http://127.0.0.1:" + restarted.getWebServer().getPort();
                var result = alice.getForEntity(host + location, Document.class);
                assertThat(result.getStatusCode()).isEqualTo(HttpStatus.OK);
                assertThat(result.getBody()).isEqualTo(saved);
            }
        }
    }

    @Test
    void knowingTheDocumentIdDoesNotGrantAccess() throws Exception {
        try (var db = LocalRelay.database(); var app = LocalRelay.start(db, 0)) {
            String host = "http://127.0.0.1:" + app.getWebServer().getPort();
            String url = host + "/api/documents";
            var input = new DocumentController.CreateDocument("Private", "Alice's notes");
            var aliceHeaders = csrf(alice, host);
            var created = alice.postForEntity(url, new HttpEntity<>(input, aliceHeaders), Document.class);
            assertThat(created.getStatusCode()).isEqualTo(HttpStatus.CREATED);
            String document = url + "/" + created.getBody().id();

            assertThat(http.getForEntity(document, String.class).getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
            var cookieOnly = new HttpHeaders();
            cookieOnly.set(HttpHeaders.COOKIE, aliceHeaders.getFirst(HttpHeaders.COOKIE));
            assertThat(http.exchange(document, HttpMethod.GET, new HttpEntity<>(cookieOnly), String.class)
                    .getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
            assertThat(http.withBasicAuth("alice", "wrong").getForEntity(document, String.class).getStatusCode())
                    .isEqualTo(HttpStatus.UNAUTHORIZED);
            assertThat(bob.getForEntity(document, String.class).getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
            assertThat(bob.postForEntity(url, new HttpEntity<>(input, csrf(bob, host)), String.class).getStatusCode())
                    .isEqualTo(HttpStatus.FORBIDDEN);
            assertThat(alice.postForEntity(url, input, String.class).getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);

            var jdbc = app.getBean(JdbcTemplate.class);
            assertThat(jdbc.queryForObject("SELECT count(*) FROM documents", Long.class)).isEqualTo(1L);
            assertThat(alice.getForEntity(document, Document.class).getBody()).isEqualTo(created.getBody());

            // Same credentials. Get a fresh token/cookie pair for each write.
            assertThat(jdbc.update("DELETE FROM workspace_members WHERE workspace_id = 1 AND username = 'alice'"))
                    .isEqualTo(1);
            assertThat(alice.getForEntity(document, String.class).getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
            assertThat(alice.postForEntity(url, new HttpEntity<>(input, csrf(alice, host)), String.class).getStatusCode())
                    .isEqualTo(HttpStatus.FORBIDDEN);
            assertThat(jdbc.queryForObject("SELECT count(*) FROM documents", Long.class)).isEqualTo(1L);
            assertThat(jdbc.update("""
                    INSERT INTO workspace_members (workspace_id, username, role) VALUES (1, 'alice', 'owner')
                    """)).isEqualTo(1);
            assertThat(alice.postForEntity(url, new HttpEntity<>(input, csrf(alice, host)), Document.class).getStatusCode())
                    .isEqualTo(HttpStatus.CREATED);
        }
    }

    private record Edit(String title, String content, long version) {}

    private static <T> ResponseEntity<T> edit(TestRestTemplate client, String host, String url, Edit change, Class<T> type) {
        return client.exchange(url, HttpMethod.PUT, new HttpEntity<>(change, csrf(client, host)), type);
    }

    private static void assertRole(TestRestTemplate client, String host, String user, String role) {
        var me = client.getForEntity(host + "/api/me", JsonNode.class);
        assertThat(me.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(me.getBody().required("username").asText()).isEqualTo(user);
        assertThat(me.getBody().required("role").asText()).isEqualTo(role);
    }

    @Test
    void onlyWritersWithTheCurrentVersionCanChangeTheDocument() throws Exception {
        try (var db = LocalRelay.database(); var app = LocalRelay.start(db, 0)) {
            String host = "http://127.0.0.1:" + app.getWebServer().getPort();
            String url = host + "/api/documents";
            assertRole(alice, host, "alice", "owner");
            assertRole(sam, host, "sam", "editor");
            assertRole(eve, host, "eve", "viewer");
            assertThat(bob.getForEntity(host + "/api/me", String.class).getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);

            var input = new DocumentController.CreateDocument("Plans", "First draft");
            var created = sam.postForEntity(url, new HttpEntity<>(input, csrf(sam, host)), Document.class);
            assertThat(created.getStatusCode()).isEqualTo(HttpStatus.CREATED);
            Document original = created.getBody();
            assertThat(original.version()).isEqualTo(1L);
            String item = url + "/" + original.id();

            var grant = new Edit("Approved", "Owner changes", original.version());
            var accepted = edit(alice, host, item, grant, Document.class);
            assertThat(accepted.getStatusCode()).isEqualTo(HttpStatus.OK);
            Document approved = accepted.getBody();
            assertThat(approved.version()).isEqualTo(2L);
            assertThat(approved.title()).isEqualTo(grant.title());
            assertThat(approved.content()).isEqualTo(grant.content());

            // Sam opened version 1 before Alice committed. Don't silently overwrite her work.
            var stale = new Edit("Lost update", "Competing changes", original.version());
            assertThat(edit(sam, host, item, stale, String.class).getStatusCode()).isEqualTo(HttpStatus.CONFLICT);
            assertThat(sam.getForObject(item, Document.class)).isEqualTo(approved);

            var merged = new Edit("Final", "Owner changes + editor changes", approved.version());
            var updated = edit(sam, host, item, merged, Document.class);
            assertThat(updated.getStatusCode()).isEqualTo(HttpStatus.OK);
            Document latest = updated.getBody();
            assertThat(latest.version()).isEqualTo(3L);
            assertThat(latest.content()).isEqualTo(merged.content());

            var forbidden = new Edit("Unauthorized", "Discard this", latest.version());
            assertThat(edit(eve, host, item, forbidden, String.class).getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
            assertThat(edit(bob, host, item, forbidden, String.class).getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
            assertThat(eve.postForEntity(url, new HttpEntity<>(input, csrf(eve, host)), String.class).getStatusCode())
                    .isEqualTo(HttpStatus.FORBIDDEN);
            assertThat(eve.getForObject(item, Document.class)).isEqualTo(latest);
            assertThat(bob.getForEntity(url, String.class).getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
            JsonNode list = eve.getForObject(url, JsonNode.class);
            assertThat(list.isArray()).isTrue();
            assertThat(list.size()).isEqualTo(1);
            JsonNode summary = list.get(0);
            assertThat(summary.required("id").asText()).isEqualTo(original.id().toString());
            assertThat(summary.required("title").asText()).isEqualTo(merged.title());
            assertThat(summary.required("version").asLong()).isEqualTo(3L);
            assertThat(summary.has("content")).isFalse();

            // Exactly three successful commits. The stale attempt and denied writes leave no history.
            String history = item + "/revisions";
            JsonNode revisions = eve.getForObject(history, JsonNode.class);
            assertThat(revisions.isArray()).isTrue();
            assertThat(revisions.size()).isEqualTo(3);
            Document[] snapshots = {latest, approved, original};
            String[] authors = {"sam", "alice", "sam"};
            for (int i = 0; i < snapshots.length; i++) {
                var revision = revisions.get(i);
                var snapshot = snapshots[i];
                assertThat(revision.required("version").asLong()).isEqualTo(snapshot.version());
                assertThat(revision.required("title").asText()).isEqualTo(snapshot.title());
                assertThat(revision.required("author").asText()).isEqualTo(authors[i]);
                assertThat(revision.required("savedAt").asText("")).isNotBlank();
                assertThat(revision.has("content")).isFalse();
                assertThat(eve.getForObject(history + "/" + snapshot.version(), Document.class))
                        .isEqualTo(snapshot);
            }
            JsonNode older = eve.getForObject(history + "?before=2", JsonNode.class);
            assertThat(older.size()).isEqualTo(1);
            assertThat(older.get(0)).isEqualTo(revisions.get(2));
            assertThat(eve.getForObject(history + "?before=1", JsonNode.class).size()).isZero();
            assertThat(bob.getForEntity(history, String.class).getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
            assertThat(bob.getForEntity(history + "/1", String.class).getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
            assertThat(eve.getForEntity(history + "/4", String.class).getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
            String missing = url + "/" + UUID.randomUUID() + "/revisions";
            assertThat(eve.getForEntity(missing, String.class).getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
            assertThat(eve.getForEntity(missing + "/1", String.class).getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
        }
    }

    @Test
    void unknownDocumentAndBlankTitleAreRejected() throws Exception {
        try (var db = LocalRelay.database(); var app = LocalRelay.start(db, 0)) {
            String host = "http://127.0.0.1:" + app.getWebServer().getPort();
            String url = host + "/api/documents";
            var missing = alice.getForEntity(url + "/" + UUID.randomUUID(), String.class);
            assertThat(missing.getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
            var blank = new DocumentController.CreateDocument("   ", "");
            assertThat(alice.postForEntity(url, new HttpEntity<>(blank, csrf(alice, host)), String.class).getStatusCode())
                    .isEqualTo(HttpStatus.BAD_REQUEST);
        }
    }
}
