package dev.relay;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.web.server.ResponseStatusException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

@Timeout(20)
class LimitRulesTest {
    private final AtomicLong now = new AtomicLong();
    private final SignInLimits signIn = new SignInLimits("X-Forwarded-For", now::get);

    @Test
    void signInCountsParallelGuessesPerAddressAndExpires() {
        for (int i = 0; i < SignInLimits.PER_ACCOUNT; i++) assertThat(signIn.begin("one", "alice")).isTrue();
        assertThat(signIn.begin("one", "alice")).isFalse();
        assertThat(signIn.begin("two", "alice")).as("the owner elsewhere is not locked out").isTrue();
        assertThat(signIn.begin("one", "sam")).isTrue();
        now.addAndGet(SignInLimits.WINDOW - 1);
        assertThat(signIn.begin("one", "alice")).isFalse();
        now.incrementAndGet();
        assertThat(signIn.begin("one", "alice")).isTrue();
    }

    @Test
    void oneAddressCannotGuessAcrossAccountsAndItsOwnSignInsDoNotResetThat() {
        int allowed = 0;
        for (int i = 0; i < 300; i++) {
            if (signIn.begin("one", "user" + i)) allowed++;
            if (signIn.begin("one", "own")) signIn.succeeded("one", "own");
        }
        assertThat(allowed).isEqualTo(SignInLimits.PER_ADDRESS);
        assertThat(signIn.begin("two", "alice")).isTrue();
    }

    @Test
    void successfulAndUncheckedAttemptsDoNotUseUpTheAllowance() {
        for (int i = 0; i < 500; i++) {
            assertThat(signIn.begin("one", "alice")).isTrue();
            signIn.succeeded("one", "alice");
            assertThat(signIn.begin("one", "sam")).isTrue();
            signIn.notChecked("one", "sam");
        }
    }

    @Test
    void aClientCannotChooseItsAddressThroughTheProxyHeader() {
        var request = new MockHttpServletRequest();
        request.setRemoteAddr("10.0.0.9");
        assertThat(signIn.address(request)).isEqualTo("10.0.0.9");
        request.addHeader("X-Forwarded-For", "1.1.1.1, 192.0.2.7");
        assertThat(signIn.address(request)).isEqualTo("192.0.2.7");
        assertThat(new SignInLimits("", now::get).address(request)).isEqualTo("10.0.0.9");
    }

    private static UpdateLog.Edit edit(String delta) {
        return new UpdateLog.Edit("alice", UUID.randomUUID(), delta);
    }

    @Test
    void queueLimitsRejectOnlyTheExcessAndFreeTheirSpaceAfterwards() throws Exception {
        var log = mock(UpdateLog.class);
        var release = new CountDownLatch(1);
        var started = new CountDownLatch(1);
        when(log.append(any(), anyList())).thenAnswer(call -> {
            started.countDown();
            release.await();
            List<?> edits = call.getArgument(1);
            return edits.stream().map(e -> new UpdateLog.Receipt(2)).toList();
        });
        var queue = new SaveQueue(log, new SaveQueue.Limits(1, 3, 100, 150, TimeUnit.SECONDS.toNanos(30)));
        UUID busy = UUID.randomUUID(), other = UUID.randomUUID();
        var accepted = new ArrayList<CompletableFuture<UpdateLog.Receipt>>();
        accepted.add(queue.enqueue(busy, edit("x")));
        started.await();
        for (int i = 0; i < 3; i++) accepted.add(queue.enqueue(busy, edit("x")));
        assertThatThrownBy(() -> queue.enqueue(busy, edit("x"))).isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> queue.enqueue(other, edit("x".repeat(101)))).isInstanceOf(ResponseStatusException.class);
        accepted.add(queue.enqueue(other, edit("x".repeat(100))));
        assertThatThrownBy(() -> queue.enqueue(UUID.randomUUID(), edit("x".repeat(48))))
                .isInstanceOf(ResponseStatusException.class);
        release.countDown();
        for (var receipt : accepted) assertThat(receipt.get().version()).isEqualTo(2);
        assertThat(queue.submit(other, edit("x".repeat(100))).version()).isEqualTo(2);
        queue.close();
    }

    @Test
    void aBusyNoteTakesTurnsWithOthersAndExpiredSavesNeverReachTheDatabase() throws Exception {
        var log = mock(UpdateLog.class);
        var order = new ArrayList<UUID>();
        var gate = new CountDownLatch(1);
        var started = new CountDownLatch(1);
        when(log.append(any(), anyList())).thenAnswer(call -> {
            order.add(call.getArgument(0));
            started.countDown();
            gate.await();
            List<?> edits = call.getArgument(1);
            return edits.stream().map(e -> new UpdateLog.Receipt(2)).toList();
        });
        var queue = new SaveQueue(log, new SaveQueue.Limits(1, 200, 10_000, 10_000, TimeUnit.SECONDS.toNanos(30)));
        UUID busy = UUID.randomUUID(), quiet = UUID.randomUUID();
        var all = new ArrayList<CompletableFuture<UpdateLog.Receipt>>();
        all.add(queue.enqueue(busy, edit("x")));
        started.await();
        for (int i = 0; i < 100; i++) all.add(queue.enqueue(busy, edit("x")));
        all.add(queue.enqueue(quiet, edit("x")));
        gate.countDown();
        for (var receipt : all) receipt.get();
        assertThat(order.indexOf(quiet)).as("%s", order).isLessThanOrEqualTo(2);
        queue.close();

        var untouched = mock(UpdateLog.class);
        var expired = new SaveQueue(untouched, new SaveQueue.Limits(1, 10, 100, 100, -1));
        assertThatThrownBy(() -> expired.submit(busy, edit("x"))).isInstanceOf(ResponseStatusException.class)
                .hasMessageContaining("503");
        org.mockito.Mockito.verifyNoInteractions(untouched);
        expired.close();
        assertThatThrownBy(() -> expired.submit(busy, edit("x"))).isInstanceOf(ResponseStatusException.class);
    }
}
