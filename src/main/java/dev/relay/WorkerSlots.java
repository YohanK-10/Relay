package dev.relay;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

/**
 * Bounds one kind of call to the single merge worker. A caller waits briefly for
 * a slot, and only a limited number may wait, because each one holds a request thread.
 */
final class WorkerSlots {
    private final Semaphore running;
    private final Semaphore admitted;
    private final int perUser;
    private final long waitMs;
    private final Map<String, Integer> users = new HashMap<>();

    WorkerSlots(int running, int waiting, int perUser, long waitMs) {
        this.running = new Semaphore(running, true);
        this.admitted = new Semaphore(running + waiting);
        this.perUser = perUser;
        this.waitMs = waitMs;
    }

    <T> T run(String user, Supplier<T> call) {
        synchronized (users) {
            if (users.getOrDefault(user, 0) >= perUser) {
                throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS, "Too many requests at once");
            }
            users.merge(user, 1, Integer::sum);
        }
        try {
            if (!admitted.tryAcquire()) throw busy();
            try {
                if (!running.tryAcquire(waitMs, TimeUnit.MILLISECONDS)) throw busy();
                try {
                    return call.get();
                } finally {
                    running.release();
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw busy();
            } finally {
                admitted.release();
            }
        } finally {
            synchronized (users) {
                users.computeIfPresent(user, (key, count) -> count == 1 ? null : count - 1);
            }
        }
    }

    private static ResponseStatusException busy() {
        return new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Merge service busy");
    }
}
