package dev.relay;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.util.ArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Speaks the merge protocol without Yjs so a test can stall or slow the worker on demand.
 * Merged content is a counter, never a real document. Every title is "Merged".
 */
final class FakeWorker implements AutoCloseable {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final HttpServer server;
    private final ExecutorService threads;
    private final AtomicInteger merges = new AtomicInteger();
    final AtomicInteger active = new AtomicInteger();
    final AtomicInteger peak = new AtomicInteger();
    volatile CountDownLatch stall = new CountDownLatch(0);
    volatile long delayMs;

    /** The real worker merges one request at a time. Use one thread to model its queue. */
    FakeWorker(int concurrency) throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        threads = Executors.newFixedThreadPool(concurrency);
        server.setExecutor(threads);
        server.createContext("/merge", this::merge);
        server.start();
    }

    String url() {
        return "http://127.0.0.1:" + server.getAddress().getPort();
    }

    private void merge(HttpExchange exchange) throws IOException {
        peak.accumulateAndGet(active.incrementAndGet(), Math::max);
        try (exchange) {
            JsonNode input = JSON.readTree(exchange.getRequestBody());
            stall.await(30, TimeUnit.SECONDS);
            Thread.sleep(delayMs);
            var titles = new ArrayList<String>();
            input.path("updates").forEach(update -> titles.add("Merged"));
            String content = "y1:merged" + merges.incrementAndGet();
            var result = new YjsWorker.Result("Merged", content, input.has("checkpointAt") ? titles : null,
                    input.path("checkpointAt").asInt() > 0 ? content : null);
            byte[] body = JSON.writeValueAsBytes(result);
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
        } catch (InterruptedException stopped) {
            Thread.currentThread().interrupt();
        } finally {
            active.decrementAndGet();
        }
    }

    @Override public void close() {
        stall.countDown();
        server.stop(0);
        threads.shutdownNow();
    }
}
