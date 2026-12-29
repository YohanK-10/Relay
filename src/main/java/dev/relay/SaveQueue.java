package dev.relay;

import jakarta.annotation.PreDestroy;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

/**
 * One local writer per busy document. PostgreSQL still orders the replicas.
 * A small pool does the writing, so a waiting request holds no database
 * connection, and only a bounded number hold a request thread. The merge
 * runs without a database transaction. A short version check orders commits.
 */
@Service
class SaveQueue {
    /** Characters bound memory. A full batch of small edits costs little, a few large ones do not. */
    record Limits(int writers, int notePending, int noteChars, int totalChars, long maxWaitNanos) {}

    // At most six concurrent incremental commits out of Hikari's ten connections.
    private static final Limits DEFAULTS =
            new Limits(6, 2048, 8_000_000, 32_000_000, TimeUnit.SECONDS.toNanos(60));

    private record Job(UpdateLog.Edit edit, long queued, CompletableFuture<UpdateLog.Receipt> receipt) {}

    private static final class Room {
        final ArrayDeque<Job> pending = new ArrayDeque<>();
        int chars;
    }

    // Guarded by rooms. A room exists exactly while one pool task owns it.
    private final Map<UUID, Room> rooms = new HashMap<>();
    private int totalChars;
    private final UpdateLog log;
    private final Limits limits;
    private final ThreadPoolExecutor writers;
    private final Semaphore blocking;

    @Autowired
    SaveQueue(UpdateLog log, @Value("${relay.saves.blocking-requests:80}") int blockingRequests) {
        this(log, DEFAULTS, blockingRequests);
    }

    SaveQueue(UpdateLog log) {
        this(log, DEFAULTS);
    }

    SaveQueue(UpdateLog log, Limits limits) {
        this(log, limits, 80);
    }

    private SaveQueue(UpdateLog log, Limits limits, int blockingRequests) {
        blocking = new Semaphore(blockingRequests);
        this.log = log;
        this.limits = limits;
        writers = new ThreadPoolExecutor(limits.writers(), limits.writers(), 30, TimeUnit.SECONDS,
                new LinkedBlockingQueue<>(), Thread.ofPlatform().daemon().name("relay-save-", 0).factory());
        writers.allowCoreThreadTimeOut(true);
    }

    /**
     * Returns a Receipt, or a future of one when too many requests already wait.
     * Finishing a request asynchronously costs a second pass through Spring's
     * filters, so an ordinary room waits on its request thread. The limit keeps
     * more than half of Tomcat's 200 threads free for everything else.
     */
    Object respond(UUID id, UpdateLog.Edit edit) {
        if (!blocking.tryAcquire()) return enqueue(id, edit);
        try {
            return submit(id, edit);
        } finally {
            blocking.release();
        }
    }

    /** Completes only after the edit commits, or with the reason it did not. */
    CompletableFuture<UpdateLog.Receipt> enqueue(UUID id, UpdateLog.Edit edit) {
        var job = new Job(edit, System.nanoTime(), new CompletableFuture<>());
        int size = edit.delta().length();
        boolean idle;
        synchronized (rooms) {
            Room room = rooms.get(id);
            idle = room == null;
            if (idle) room = new Room();
            if (room.pending.size() >= limits.notePending() || room.chars + size > limits.noteChars()
                    || totalChars + size > limits.totalChars()) {
                throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Save queue full");
            }
            rooms.put(id, room);
            room.pending.addLast(job);
            room.chars += size;
            totalChars += size;
        }
        if (idle) schedule(id);
        return job.receipt();
    }

    UpdateLog.Receipt submit(UUID id, UpdateLog.Edit edit) {
        try {
            return enqueue(id, edit).join();
        } catch (CompletionException failure) {
            if (failure.getCause() instanceof RuntimeException cause) throw cause;
            throw failure;
        }
    }

    private void schedule(UUID id) {
        try {
            writers.execute(() -> writeNext(id));
        } catch (RejectedExecutionException stopping) {
            var unavailable = unavailable("Server stopping");
            for (var group = take(id); !group.isEmpty(); group = take(id)) fail(group, unavailable);
        }
    }

    /** Takes the next group in arrival order. An empty result has released the room. */
    private List<Job> take(UUID id) {
        var group = new ArrayList<Job>();
        synchronized (rooms) {
            Room room = rooms.get(id);
            if (room == null) return group; // Only during shutdown.
            while (!room.pending.isEmpty() && group.size() < UpdateLog.CHECKPOINT) {
                Job job = room.pending.removeFirst();
                room.chars -= job.edit().delta().length();
                totalChars -= job.edit().delta().length();
                group.add(job);
            }
            if (group.isEmpty()) rooms.remove(id);
        }
        return group;
    }

    private void writeNext(UUID id) {
        var group = take(id);
        if (group.isEmpty()) return;
        try {
            // The caller has stopped waiting. It keeps its draft and operation ID.
            var expired = group.stream()
                    .filter(job -> System.nanoTime() - job.queued() > limits.maxWaitNanos()).toList();
            fail(expired, unavailable("Save waited too long"));
            group.removeAll(expired);
            if (!group.isEmpty()) persist(id, group);
        } catch (Throwable failure) {
            fail(group, failure);
        } finally {
            // Rejoin the end of the pool queue so one busy document cannot
            // keep a writer while others wait.
            schedule(id);
        }
    }

    private void persist(UUID id, List<Job> group) {
        try {
            // append commits before this method can publish even the first receipt.
            var result = log.append(id, group.stream().map(Job::edit).toList());
            for (int i=0; i<group.size(); i++) group.get(i).receipt().complete(result.get(i));
        } catch (RuntimeException failure) {
            // An invalid edit must not reject an unrelated writer. Only split
            // on a client error after rollback, never retry a service outage.
            boolean isolate = failure instanceof AccessDeniedException ||
                    (failure instanceof ResponseStatusException status && status.getStatusCode().is4xxClientError()
                            && status.getStatusCode().value() != 404);
            if (isolate && group.size() > 1) {
                int middle = group.size()/2;
                persist(id, group.subList(0, middle));
                persist(id, group.subList(middle, group.size()));
            } else {
                fail(group, failure);
            }
        }
    }

    private static void fail(List<Job> group, Throwable failure) {
        group.forEach(item -> item.receipt().completeExceptionally(failure));
    }

    private static ResponseStatusException unavailable(String reason) {
        return new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, reason);
    }

    @PreDestroy
    void close() throws InterruptedException {
        // Finish the groups already running. Later ones fail and keep their drafts.
        writers.shutdown();
        if (writers.awaitTermination(5, TimeUnit.SECONDS)) return;
        writers.shutdownNow();
        List<UUID> waiting;
        synchronized (rooms) { waiting = List.copyOf(rooms.keySet()); }
        waiting.forEach(this::schedule);
    }
}
