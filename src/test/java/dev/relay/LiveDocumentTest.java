package dev.relay;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.net.http.WebSocketHandshakeException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class LiveDocumentTest {
    @Test
    void onlyCurrentMembersCanSubscribeAndReceiveCommittedVersions() throws Exception {
        try (var db = LocalRelay.database(); var app = LocalRelay.start(db, 0);
             var client = HttpClient.newHttpClient()) {
            var store = app.getBean(DocumentStore.class);
            var first = store.create("alice", "Private", "Original body");
            String host = "127.0.0.1:" + app.getWebServer().getPort();
            URI socket = URI.create("ws://" + host + "/live");
            String document = "http://" + host + "/api/documents/" + first.id();
            String endpoint = document + "/live-ticket";
            var http = new TestRestTemplate();
            var alice = http.withBasicAuth("alice", LocalRelay.ALICE_PASSWORD);
            var sam = http.withBasicAuth("sam", LocalRelay.SAM_PASSWORD);
            var bob = http.withBasicAuth("bob", LocalRelay.BOB_PASSWORD);
            assertThat(http.getForEntity(endpoint, String.class).getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
            assertThat(bob.getForEntity(endpoint, String.class).getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
            rejected(client, socket);

            var owner = new Inbox();
            var peer = new Inbox();
            String ticket = ticket(alice, endpoint);
            WebSocket a = connect(client, socket, owner, ticket);
            try {
                assertThat(a.getSubprotocol()).isEqualTo("relay.v1");
                owner.expect(1, Set.of("alice"));
                rejected(client, socket, ticket); // Already consumed by the first handshake.
                WebSocket s = connect(client, socket, peer, ticket(sam, endpoint));
                try {
                    var both = Set.of("alice", "sam");
                    peer.expect(1, both);
                    owner.expect(1, both);
                    // This call goes through Spring's transactional proxy. The notification
                    // should identify a version that can already be read over HTTP.
                    var second = store.update("alice", first.id(), "Private", "Shared update", 1);
                    peer.expect(2, both);
                    assertThat(sam.getForObject(document, Document.class)).isEqualTo(second);

                    String unused = ticket(sam, endpoint);
                    assertThat(app.getBean(JdbcTemplate.class).update(
                            "DELETE FROM workspace_members WHERE workspace_id=1 AND username='sam'")).isEqualTo(1);
                    rejected(client, socket, unused); // Issued while still authorized.
                    store.update("alice", first.id(), "Private", "After revocation", 2);
                    owner.expect(3, Set.of("alice"));
                    assertThat(peer.closeCode.get(10, TimeUnit.SECONDS)).isEqualTo(1008);
                    for (String remaining : peer.messages) {
                        assertThat(Inbox.state(remaining).required("version").asLong()).isLessThan(3);
                    }
                    assertThat(sam.getForEntity(document, String.class).getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
                    assertThat(sam.getForEntity(endpoint, String.class).getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
                } finally {
                    s.abort();
                }
            } finally {
                a.abort();
            }
        }
    }

    private static String ticket(TestRestTemplate user, String endpoint) {
        String value = user.getForObject(endpoint, JsonNode.class).required("ticket").asText();
        assertThat(value).isNotBlank();
        return "ticket." + value;
    }

    private static WebSocket connect(HttpClient client, URI uri, Inbox listener, String... protocols)
            throws Exception {
        return client.newWebSocketBuilder().connectTimeout(Duration.ofSeconds(5))
                .header("Origin", "http://" + uri.getAuthority())
                .subprotocols("relay.v1", protocols)
                .buildAsync(uri, listener).get(10, TimeUnit.SECONDS);
    }

    private static void rejected(HttpClient client, URI uri, String... protocols) {
        assertThatThrownBy(() -> connect(client, uri, new Inbox(), protocols).abort())
                .isInstanceOf(ExecutionException.class).hasCauseInstanceOf(WebSocketHandshakeException.class);
    }

    private static final class Inbox implements WebSocket.Listener {
        private static final ObjectMapper JSON = new ObjectMapper();
        final LinkedBlockingQueue<String> messages = new LinkedBlockingQueue<>();
        final CompletableFuture<Integer> closeCode = new CompletableFuture<>();
        private final StringBuilder buffer = new StringBuilder();

        @Override public CompletionStage<?> onText(WebSocket socket, CharSequence piece, boolean last) {
            buffer.append(piece);
            if (last) {
                messages.add(buffer.toString());
                buffer.setLength(0);
            }
            socket.request(1);
            return null;
        }

        @Override public CompletionStage<?> onClose(WebSocket socket, int code, String reason) {
            closeCode.complete(code);
            return null;
        }

        @Override public void onError(WebSocket socket, Throwable cause) {
            closeCode.completeExceptionally(cause);
        }

        static JsonNode state(String text) throws Exception {
            var state = JSON.readTree(text);
            assertThat(state.required("type").asText()).isEqualTo("state");
            assertThat(state.has("content") || state.has("title")).isFalse();
            return state;
        }

        void expect(long version, Set<String> members) throws Exception {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
            while (true) {
                String text = messages.poll(deadline - System.nanoTime(), TimeUnit.NANOSECONDS);
                assertThat(text).as("expected revision %d with %s", version, members).isNotNull();
                var state = state(text);
                var people = new ArrayList<String>();
                state.required("people").forEach(user -> people.add(user.asText()));
                if (state.required("version").asLong() == version && people.size() == members.size()
                        && members.containsAll(people)) return;
            }
        }
    }
}
