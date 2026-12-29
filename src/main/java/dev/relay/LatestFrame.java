package dev.relay;

import java.io.IOException;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import org.springframework.web.socket.TextMessage;

/** A notification describes the entire current state. Only the newest unsent
 * frame is useful, even if a socket is blocked across thousands of commits. */
final class LatestFrame {
    @FunctionalInterface interface Sender { void send(TextMessage frame) throws IOException; }

    private final Sender sender;
    private final BooleanSupplier valid;
    private final Runnable failed;
    private TextMessage pending;
    private boolean running;
    private boolean stopped;
    private long started;

    LatestFrame(Sender sender, BooleanSupplier valid, Runnable failed) {
        this.sender = sender;
        this.valid = valid;
        this.failed = failed;
    }

    synchronized void offer(TextMessage frame) {
        if (stopped) return;
        pending = frame;
        if (!running) {
            running = true;
            Thread.startVirtualThread(this::drain);
        }
    }

    synchronized boolean overdue(long now) {
        return started != 0 && now - started >= TimeUnit.SECONDS.toNanos(5);
    }

    synchronized void stop() {
        stopped = true;
        pending = null;
    }

    private void drain() {
        while (true) {
            TextMessage frame;
            synchronized (this) {
                if (pending == null || stopped) {
                    running = false;
                    started = 0;
                    return;
                }
                frame = pending;
                pending = null;
                started = System.nanoTime();
            }
            try {
                if (!valid.getAsBoolean()) {
                    stop();
                    failed.run();
                    return;
                }
                sender.send(frame);
            } catch (IOException | RuntimeException error) {
                stop();
                failed.run();
                return;
            }
        }
    }
}
