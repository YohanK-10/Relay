package dev.relay;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.List;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

@Component
class YjsWorker implements AutoCloseable {
    private final HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1)
            .connectTimeout(Duration.ofSeconds(2)).build();
    private final URI endpoint;
    private final ObjectMapper json;
    // Merges run one at a time in the worker. Keep checks and history rebuilds from
    // filling its queue or its 64 connections ahead of saves, which SaveQueue bounds.
    private final WorkerSlots checks = new WorkerSlots(2, 64, Integer.MAX_VALUE, 3000);
    private final WorkerSlots rebuilds = new WorkerSlots(2, 32, 8, 3000);
    // Demo guests queue among themselves, so they cannot keep invited people waiting.
    private final WorkerSlots guestChecks = new WorkerSlots(1, 16, 3, 3000);
    private final WorkerSlots guestRebuilds = new WorkerSlots(1, 16, 3, 3000);
    record Input(String snapshot, List<String> updates, int checkpointAt) {}
    record Result(String title, String content, List<String> titles, String checkpoint) {}

    YjsWorker(ObjectMapper json, @Value("${relay.worker.url:}") String url) {
        this.json = json;
        endpoint = url.isBlank() ? null : URI.create(url + "/merge");
    }

    boolean enabled() { return endpoint != null; }

    /** Checks a complete state. Call before opening a transaction. */
    Result check(String user, String snapshot) {
        return (Guests.isGuest(user) ? guestChecks : checks).run(user, () -> merge(snapshot, List.of()));
    }

    Result rebuild(String user, String snapshot, List<String> updates) {
        return (Guests.isGuest(user) ? guestRebuilds : rebuilds).run(user, () -> merge(snapshot, updates));
    }

    private Result merge(String snapshot, List<String> updates) {
        return request(java.util.Map.of("snapshot", snapshot, "updates", updates));
    }

    Result batch(String snapshot, List<String> updates, int checkpointAt) {
        var result = request(new Input(snapshot, updates, checkpointAt));
        if (result.titles() == null || result.titles().size() != updates.size()
                || !result.title().equals(result.titles().getLast())
                || (checkpointAt > 0 && (result.checkpoint() == null || !result.checkpoint().startsWith("y1:")))) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Incomplete merge result");
        }
        return result;
    }

    private Result request(Object input) {
        if (enabled()) {
            try {
                var request = HttpRequest.newBuilder(endpoint).timeout(Duration.ofSeconds(4))
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(input)))
                        .build();
                var response = client.send(request, HttpResponse.BodyHandlers.ofByteArray());
                if (response.statusCode() == 400 || response.statusCode() == 413) {
                    throw new ResponseStatusException(HttpStatus.valueOf(response.statusCode()), "Invalid update");
                }
                if (response.statusCode() == 200) {
                    var result = json.readValue(response.body(), Result.class);
                    if (result.title() != null && result.content() != null && result.content().startsWith("y1:")) {
                        return result;
                    }
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            } catch (IOException unavailable) {
                // A failed worker request cannot authorize a partial commit.
            }
        }
        throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Merge service unavailable");
    }

    @Override public void close() { client.close(); }
}
