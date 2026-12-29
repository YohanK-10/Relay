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
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.stream.IntStream;
import java.util.stream.LongStream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/** One slow dependency or one busy member must not take the rest of the workspace down. */
@Timeout(90)
class ResourceLimitTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private EmbeddedPostgres db;
    private FakeWorker worker;
    private ServletWebServerApplicationContext app;
    private DocumentStore store;
    private URI api;
    private final List<Session> sessions = new ArrayList<>();

    @BeforeEach
    void start() throws Exception {
        db = LocalRelay.database();
        worker = new FakeWorker(32);
        boot(worker.url());
    }

    private void boot(String workerUrl) {
        app = LocalRelay.start(db, 0, null, workerUrl);
        store = app.getBean(DocumentStore.class);
        api = URI.create("http://127.0.0.1:" + app.getWebServer().getPort() + "/api/");
    }

    @AfterEach
    void stop() throws Exception {
        worker.stall.countDown();
        sessions.forEach(s -> s.client.shutdownNow());
        if (app != null) app.close();
        worker.close();
        db.close();
    }

    /** Signed in once. Its CSRF token stays valid, so requests can overlap. */
    private final class Session {
        final HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1)
                .cookieHandler(new CookieManager(null, CookiePolicy.ACCEPT_ALL)).build();
        String header, token;

        Session(String user) throws Exception {
            sessions.add(this);
            csrf();
            var form = HttpRequest.newBuilder(api.resolve("login")).header(header, token)
                    .header("Content-Type", "application/x-www-form-urlencoded")
                    .POST(HttpRequest.BodyPublishers.ofString("username=" + user + "&password=" + user + "-local-only"));
            assertThat(client.send(form.build(), HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(204);
            csrf();
        }

        private void csrf() throws Exception {
            var csrf = JSON.readTree(client.send(HttpRequest.newBuilder(api.resolve("csrf")).build(),
                    HttpResponse.BodyHandlers.ofString()).body());
            header = csrf.required("headerName").asText();
            token = csrf.required("token").asText();
        }

        CompletableFuture<HttpResponse<String>> get(String path, Duration limit) {
            return client.sendAsync(HttpRequest.newBuilder(api.resolve(path)).timeout(limit).build(),
                    HttpResponse.BodyHandlers.ofString());
        }

        CompletableFuture<HttpResponse<String>> send(String method, String path, Object body) throws Exception {
            return client.sendAsync(HttpRequest.newBuilder(api.resolve(path)).timeout(Duration.ofSeconds(30))
                    .header(header, token).header("Content-Type", "application/json")
                    .method(method, HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body))).build(),
                    HttpResponse.BodyHandlers.ofString());
        }

        CompletableFuture<HttpResponse<String>> save(UUID document, String update) throws Exception {
            return send("POST", "documents/" + document + "/updates",
                    Map.of("operationId", UUID.randomUUID(), "update", update));
        }
    }

    private static long version(HttpResponse<String> response) {
        assertThat(response.statusCode()).isEqualTo(200);
        try {
            JsonNode receipt = JSON.readTree(response.body());
            return receipt.required("version").asLong();
        } catch (java.io.IOException invalid) {
            throw new AssertionError(invalid);
        }
    }

    private void assertReadsStayFast(Session reader) {
        for (String path : new String[]{"session", "me", "documents"}) {
            assertThat(reader.get(path, Duration.ofSeconds(2)))
                    .as("GET %s while the worker is stalled", path)
                    .succeedsWithin(Duration.ofSeconds(3))
                    .extracting(HttpResponse::statusCode).isEqualTo(200);
        }
    }

    @Test
    void stalledWorkerLeavesDatabaseConnectionsForReadsWhileManyNotesSave() throws Exception {
        var ids = IntStream.range(0, 14).mapToObj(i -> store.create("alice", "Note " + i, "y1:base").id()).toList();
        var alice = new Session("alice");
        var eve = new Session("eve");
        worker.stall = new CountDownLatch(1);
        var saves = new ArrayList<CompletableFuture<HttpResponse<String>>>();
        for (UUID id : ids) saves.add(alice.save(id, "y1:edit"));
        await().until(() -> worker.active.get() >= 2);
        Thread.sleep(400); // Let every save get as far as it can before reading.
        assertReadsStayFast(eve);
        worker.stall.countDown();
        for (var save : saves) assertThat(save.get().statusCode()).isIn(200, 503);
        for (UUID id : ids) assertThat(version(alice.save(id, "y1:later").get())).isIn(2L, 3L);
    }

    @Test
    void stalledSnapshotValidationLeavesDatabaseConnectionsForReads() throws Exception {
        var alice = new Session("alice");
        var eve = new Session("eve");
        worker.stall = new CountDownLatch(1);
        var writes = new ArrayList<CompletableFuture<HttpResponse<String>>>();
        for (int i = 0; i < 14; i++) {
            writes.add(alice.send("POST", "documents", Map.of("title", "Copy", "content", "y1:copy")));
        }
        await().until(() -> worker.active.get() >= 2);
        Thread.sleep(400);
        assertReadsStayFast(eve);
        worker.stall.countDown();
        for (var write : writes) assertThat(write.get().statusCode()).isIn(201, 503);
    }

    @Test
    void savesWaitingOnOneNoteDoNotUseUpRequestThreadsAndAllCommitOnce() throws Exception {
        var id = store.create("alice", "Busy", "y1:base").id();
        var alice = new Session("alice");
        var eve = new Session("eve");
        worker.stall = new CountDownLatch(1);
        var saves = new ArrayList<CompletableFuture<HttpResponse<String>>>();
        for (int i = 0; i < 230; i++) saves.add(alice.save(id, "y1:edit" + i));
        await().until(() -> worker.active.get() == 1);
        Thread.sleep(800);
        assertReadsStayFast(eve);
        worker.stall.countDown();
        var versions = new ArrayList<Long>();
        for (var save : saves) versions.add(version(save.get()));
        assertThat(versions).containsExactlyInAnyOrderElementsOf(LongStream.rangeClosed(2, 231).boxed().toList());
        assertThat(store.find("alice", id).orElseThrow().version()).isEqualTo(231);
    }

    @Test
    void aViewerRebuildingManyRevisionsCannotStopAnEditorFromSaving() throws Exception {
        worker.close();
        app.close();
        worker = new FakeWorker(1);
        boot(worker.url());
        var id = store.create("alice", "Long history", "y1:base").id();
        var sam = new Session("sam");
        var eve = new Session("eve");
        assertThat(version(sam.save(id, "y1:first").get())).isEqualTo(2);
        worker.delayMs = 120;
        var reads = new ArrayList<CompletableFuture<HttpResponse<String>>>();
        for (int i = 0; i < 60; i++) reads.add(eve.get("documents/" + id + "/revisions/2", Duration.ofSeconds(30)));
        await().until(() -> worker.active.get() == 1);
        Thread.sleep(300);
        assertThat(version(sam.save(id, "y1:second").get())).isEqualTo(3);
        for (var read : reads) assertThat(read.get().statusCode()).isIn(200, 429, 503);
        assertThat(reads).anyMatch(r -> r.join().statusCode() == 200);
        assertThat(eve.get("documents/" + id + "/revisions/2", Duration.ofSeconds(5)).get().statusCode()).isEqualTo(200);
    }

    /** Force the overload path, where a request finishes on a second dispatch. */
    private void bootWithOnlyAsyncSaves() {
        app.close();
        System.setProperty("relay.saves.blocking-requests", "0");
        try {
            boot(worker.url());
        } finally {
            System.clearProperty("relay.saves.blocking-requests");
        }
    }

    @Test
    void anAsyncSaveStillChecksTheWriterAndReportsACommitAfterSigningOut() throws Exception {
        bootWithOnlyAsyncSaves();
        var id = store.create("alice", "Signed out", "y1:base").id();
        var eve = new Session("eve");
        assertThat(eve.save(id, "y1:forbidden").get().statusCode()).isEqualTo(403);
        assertThat(store.find("alice", id).orElseThrow().version()).isEqualTo(1);

        var sam = new Session("sam");
        worker.stall = new CountDownLatch(1);
        var pending = sam.save(id, "y1:last");
        await().until(() -> worker.active.get() == 1);
        assertThat(sam.send("POST", "logout", Map.of()).get().statusCode()).isEqualTo(204);
        assertThat(sam.get("me", Duration.ofSeconds(5)).get().statusCode()).isEqualTo(401);
        worker.stall.countDown();
        assertThat(version(pending.get())).isEqualTo(2);
        sam.csrf();
        assertThat(sam.save(id, "y1:after").get().statusCode()).isEqualTo(401);
        assertThat(store.find("alice", id).orElseThrow().version()).isEqualTo(2);
    }

    @Test
    void basicDemoRequestsKeepTheirIdentityAcrossAnAsyncSave() throws Exception {
        bootWithOnlyAsyncSaves();
        var id = store.create("alice", "Basic", "y1:base").id();
        try (var client = HttpClient.newBuilder().cookieHandler(new CookieManager()).build()) {
            for (var expected : Map.of("sam", 200, "eve", 403, "bob", 403).entrySet()) {
                String basic = "Basic " + java.util.Base64.getEncoder().encodeToString(
                        (expected.getKey() + ":" + expected.getKey() + "-local-only").getBytes());
                var csrf = JSON.readTree(client.send(HttpRequest.newBuilder(api.resolve("csrf"))
                        .header("Authorization", basic).build(), HttpResponse.BodyHandlers.ofString()).body());
                var response = client.send(HttpRequest.newBuilder(api.resolve("documents/" + id + "/updates"))
                        .header("Authorization", basic).header("Content-Type", "application/json")
                        .header(csrf.required("headerName").asText(), csrf.required("token").asText())
                        .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(
                                Map.of("operationId", UUID.randomUUID(), "update", "y1:edit")))).build(),
                        HttpResponse.BodyHandlers.discarding());
                assertThat(response.statusCode()).as(expected.getKey()).isEqualTo(expected.getValue());
            }
        }
        assertThat(store.revisions("alice", id, null)).extracting(DocumentStore.Revision::author)
                .containsExactly("sam", "alice");
    }

    @Test
    void oneMemberCannotUseEveryLiveTicket() throws Exception {
        var id = store.create("alice", "Room", "y1:base").id();
        var eve = new Session("eve");
        var sam = new Session("sam");
        String path = "documents/" + id + "/live-ticket";
        for (int i = 0; i < 520; i++) eve.get(path, Duration.ofSeconds(5)).get();
        assertThat(sam.get(path, Duration.ofSeconds(5)).get().statusCode()).isEqualTo(200);
    }
}
