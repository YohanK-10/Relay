package dev.relay;

import java.io.IOException;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.web.socket.TextMessage;

import static org.assertj.core.api.Assertions.assertThat;

@Timeout(10)
class LatestFrameTest {
    @Test
    void blockedWriterCoalescesTenThousandHintsWithoutBlockingOtherPeers() throws Exception {
        var entered = new CountDownLatch(1);
        var releasable = new CountDownLatch(1);
        var caughtUp = new CountDownLatch(1);
        var fast = new CountDownLatch(1);
        var failed = new AtomicBoolean();
        var delivered = new CopyOnWriteArrayList<String>();
        var slow = new LatestFrame(frame -> {
            delivered.add(frame.getPayload());
            entered.countDown();
            try {
                if (!releasable.await(5, TimeUnit.SECONDS)) throw new IOException("send timed out");
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IOException(interrupted);
            }
            if (frame.getPayload().equals("10000")) caughtUp.countDown();
        }, () -> true, () -> failed.set(true));
        var independent = new LatestFrame(frame -> fast.countDown(), () -> true, () -> failed.set(true));
        slow.offer(new TextMessage("0"));
        try {
            assertThat(entered.await(2, TimeUnit.SECONDS)).isTrue();
            for (int i = 1; i <= 10000; i++) slow.offer(new TextMessage(String.valueOf(i)));
            independent.offer(new TextMessage("ready"));
            assertThat(fast.await(2, TimeUnit.SECONDS)).isTrue();
            assertThat(delivered).containsExactly("0");
            assertThat(slow.overdue(System.nanoTime() + TimeUnit.SECONDS.toNanos(6))).isTrue();
        } finally {
            releasable.countDown();
        }
        assertThat(caughtUp.await(2, TimeUnit.SECONDS)).isTrue();
        assertThat(delivered).containsExactly("0", "10000");
        assertThat(failed.get()).isFalse();
    }

    @Test
    void leaseIsCheckedBeforeWritingAndFailedTransportIsRetired() throws Exception {
        for (boolean valid : new boolean[]{true, false}) {
            var failed = new CountDownLatch(1);
            var attempted = new CopyOnWriteArrayList<String>();
            var channel = new LatestFrame(frame -> {
                attempted.add(frame.getPayload());
                throw new IOException("disconnected");
            }, () -> valid, failed::countDown);
            channel.offer(new TextMessage("first"));
            assertThat(failed.await(2, TimeUnit.SECONDS)).isTrue();
            channel.offer(new TextMessage("later"));
            if (valid) assertThat(attempted).containsExactly("first");
            else assertThat(attempted).isEmpty();
        }
    }
}
