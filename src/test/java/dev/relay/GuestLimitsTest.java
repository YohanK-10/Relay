package dev.relay;

import static org.assertj.core.api.Assertions.assertThat;

import jakarta.servlet.DispatcherType;
import java.time.Instant;
import java.util.List;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;

class GuestLimitsTest {
    private static final int LARGEST_WRITE = (int) GuestLimits.CHARS_PER_WORKSPACE - GuestLimits.ROW_COST;

    // Starts near overflow because System.nanoTime may do the same.
    private final AtomicLong clock = new AtomicLong(Long.MAX_VALUE - 5);
    private final GuestLimits limits = limits(true);

    private GuestLimits limits(boolean enabled) {
        return new GuestLimits(enabled, new SignInLimits("", clock::get), clock::get);
    }

    @AfterEach void signOut() {
        SecurityContextHolder.clearContext();
    }

    @Test void startsAreLimitedPerAddressUntilTheWindowEnds() {
        for (int i = 0; i < 10; i++) assertThat(limits.start("a")).isTrue();
        assertThat(limits.start("a")).isFalse();
        assertThat(limits.start("b")).isTrue();

        clock.addAndGet(GuestLimits.START_WINDOW - 1);
        assertThat(limits.start("a")).isFalse();
        clock.incrementAndGet();
        assertThat(limits.start("a")).isTrue();
    }

    @Test void aDemoThatWasNotCreatedGivesItsStartBack() {
        limits.notStarted("a");
        for (int i = 0; i < 10; i++) assertThat(limits.start("a")).isTrue();
        limits.notStarted("a");
        assertThat(limits.start("a")).isTrue();
        assertThat(limits.start("a")).isFalse();
    }

    @Test void requestsAreLimitedPerAddressUntilTheMinuteEnds() {
        assertThat(allowed("a", null, 2_400)).isEqualTo(2_400);
        assertThat(limits.request("a", null)).isFalse();
        assertThat(limits.request("b", null)).isTrue();

        clock.addAndGet(GuestLimits.REQUEST_WINDOW - 1);
        assertThat(limits.request("a", null)).isFalse();
        clock.incrementAndGet();
        assertThat(limits.request("a", null)).isTrue();
    }

    @Test void requestsAreLimitedPerWorkspaceOverAllAddresses() {
        assertThat(allowed("a", 1L, 600) + allowed("b", 1L, 600)).isEqualTo(1_200);
        assertThat(limits.request("a", 1L)).isFalse();
        assertThat(limits.request("c", 1L)).isFalse();
        assertThat(limits.request("a", 2L)).isTrue();

        clock.addAndGet(GuestLimits.REQUEST_WINDOW);
        assertThat(limits.request("a", 1L)).isTrue();
    }

    @Test void aWorkspaceRefusalDoesNotChargeTheAddress() {
        assertThat(allowed("a", 1L, 2_000)).isEqualTo(1_200);
        assertThat(allowed("a", null, 2_000)).isEqualTo(1_200);
    }

    @Test void anAddressRefusalDoesNotChargeTheWorkspace() {
        allowed("a", null, 2_400);
        assertThat(allowed("a", 1L, 500)).isZero();
        assertThat(allowed("b", 1L, 2_000)).isEqualTo(1_200);
    }

    @Test void aWorkspaceCanStoreExactlyItsBudget() {
        assertThat(limits.spend(1, LARGEST_WRITE)).isTrue();
        assertThat(limits.spend(1, 0)).isFalse();
        assertThat(limits.spend(2, 0)).isTrue();

        clock.addAndGet(GuestLimits.SPEND_WINDOW - 1);
        assertThat(limits.spend(1, 0)).isFalse();
        clock.incrementAndGet();
        assertThat(limits.spend(1, 0)).isTrue();
    }

    @Test void evenAnEmptyWriteCostsARow() {
        int writes = 0;
        while (limits.spend(1, 0)) writes++;
        assertThat(writes).isEqualTo(20_000_000 / 300);
    }

    @Test void aRefusedWriteCostsNothing() {
        assertThat(limits.spend(1, LARGEST_WRITE + 1)).isFalse();
        assertThat(limits.spend(1, Integer.MAX_VALUE)).isFalse();
        assertThat(limits.spend(1, LARGEST_WRITE)).isTrue();
    }

    @Test void floodingWithAddressesDoesNotResetAWorkspace() {
        limits.spend(1, LARGEST_WRITE);
        allowed("a", 1L, 1_200);
        for (int i = 0; i <= GuestLimits.MAX_TRACKED; i++) {
            limits.start("flood" + i);
            limits.request("flood" + i, null);
        }
        assertThat(limits.spend(1, 0)).isFalse();
        assertThat(limits.request("b", 1L)).isFalse();
    }

    @Test void aFullBudgetMapRefusesNewWorkspacesInsteadOfForgettingOldOnes() {
        limits.spend(0, LARGEST_WRITE);
        for (int i = 1; i < GuestLimits.MAX_TRACKED; i++) assertThat(limits.spend(i, 0)).isTrue();
        assertThat(limits.spend(GuestLimits.MAX_TRACKED, 0)).isFalse();
        assertThat(limits.spend(0, 0)).isFalse();
        assertThat(limits.spend(1, 0)).isTrue();

        clock.addAndGet(GuestLimits.SPEND_WINDOW);
        assertThat(limits.spend(GuestLimits.MAX_TRACKED, 0)).isTrue();
    }

    @Test void theFilterRefusesWithRetryAfterAndStopsTheChain() throws Exception {
        signInToDemo(1);
        allowed("elsewhere", 1L, 1_199);
        assertThat(send(limits, "/api/documents").passed()).isTrue();

        var refused = send(limits, "/api/documents");
        assertThat(refused.passed()).isFalse();
        assertThat(refused.response().getStatus()).isEqualTo(429);
        assertThat(refused.response().getHeader("Retry-After")).isEqualTo("60");

        signInToDemo(2);
        assertThat(send(limits, "/api/documents").passed()).isTrue();
    }

    @Test void theFilterCountsVisitorsWithoutADemoByAddressOnly() throws Exception {
        allowed("127.0.0.1", null, 2_399);
        assertThat(send(limits, "/api/session").passed()).isTrue();
        assertThat(send(limits, "/api/session").passed()).isFalse();
        // The same path to a controller, so it must be the same path to the limit.
        assertThat(send(limits, "/%61pi/session").passed()).isFalse();
    }

    @Test void theFilterIgnoresPathsOutsideTheApi() throws Exception {
        allowed("127.0.0.1", null, 2_400);
        for (String path : List.of("/", "/index.html", "/apis", "/assets/api/x")) {
            assertThat(send(limits, path).passed()).as(path).isTrue();
        }
    }

    @Test void theFilterDoesNothingWhenGuestsAreDisabled() throws Exception {
        var disabled = limits(false);
        signInToDemo(1);
        for (int i = 0; i < 2_500; i++) assertThat(send(disabled, "/api/documents").passed()).isTrue();
        // Nothing was counted either.
        assertThat(disabled.request("127.0.0.1", 1L)).isTrue();
    }

    @Test void anAsyncDispatchIsNotCountedAgain() throws Exception {
        allowed("127.0.0.1", null, 2_400);
        var request = new MockHttpServletRequest("POST", "/api/documents");
        request.setDispatcherType(DispatcherType.ASYNC);
        var chain = new MockFilterChain();
        limits.filter().doFilter(request, new MockHttpServletResponse(), chain);
        assertThat(chain.getRequest()).isNotNull();
    }

    @Test void slowRequestsCannotHoldEveryThread() {
        for (int i = 0; i < 16; i++) assertThat(limits.enter("a", 1L)).isTrue();
        assertThat(limits.enter("b", 1L)).isFalse();
        for (int i = 0; i < 16; i++) assertThat(limits.enter("a", null)).isTrue();
        assertThat(limits.enter("a", 2L)).isFalse();
        limits.leave("a", 1L);
        assertThat(limits.enter("a", 1L)).isTrue();
        // The refusals above took nothing.
        assertThat(limits.enter("b", 2L)).isTrue();
    }

    @Test void aRequestGivesItsPlaceBackWhenItFailsOrCompletesLater() throws Exception {
        for (int i = 0; i < 40; i++) {
            try {
                limits.filter().doFilter(new MockHttpServletRequest("GET", "/api/me"), new MockHttpServletResponse(),
                        (req, res) -> { throw new java.io.IOException("lost"); });
            } catch (java.io.IOException expected) { /* Only the place matters. */ }
        }
        var waiting = new java.util.ArrayList<MockHttpServletRequest>();
        for (int i = 0; i < 32; i++) {
            var request = new MockHttpServletRequest("POST", "/api/documents");
            request.setAsyncSupported(true);
            limits.filter().doFilter(request, new MockHttpServletResponse(), (req, res) -> req.startAsync());
            waiting.add(request);
        }
        assertThat(limits.enter("127.0.0.1", null)).isFalse();
        waiting.getFirst().getAsyncContext().complete();
        assertThat(limits.enter("127.0.0.1", null)).isTrue();
    }

    @Test void invitedPeopleAreNotLimitedByVisitorsBehindTheSameAddress() throws Exception {
        allowed("127.0.0.1", null, 2_400);
        SecurityContextHolder.getContext().setAuthentication(
                UsernamePasswordAuthenticationToken.authenticated("casey", null, List.of()));
        assertThat(send(limits, "/api/documents").passed()).isTrue();
    }

    @Test void aPostOutsideTheApiCreatesNoSession() throws Exception {
        var request = new MockHttpServletRequest("POST", "/x");
        var response = new MockHttpServletResponse();
        limits.filter().doFilter(request, response, (req, res) -> ((MockHttpServletRequest) req).getSession());
        assertThat(response.getStatus()).isEqualTo(403);
        assertThat(request.getSession(false)).isNull();
    }

    @Test void anAnonymousSessionIsForgottenSoon() throws Exception {
        var request = new MockHttpServletRequest("GET", "/api/csrf");
        limits.filter().doFilter(request, new MockHttpServletResponse(),
                (req, res) -> ((MockHttpServletRequest) req).getSession());
        assertThat(request.getSession(false).getMaxInactiveInterval()).isEqualTo(300);
    }

    @Test void oneIpv6NetworkCountsAsOneAddress() {
        assertThat(SignInLimits.network("2001:db8:1:2::1")).isEqualTo(SignInLimits.network("2001:db8:1:2:ffff:1:2:3"))
                .isNotEqualTo(SignInLimits.network("2001:db8:1:3::1"));
        assertThat(SignInLimits.network("::ffff:192.0.2.7")).isEqualTo("192.0.2.7");
        assertThat(SignInLimits.network("192.0.2.7")).isEqualTo("192.0.2.7");
        assertThat(SignInLimits.network("not:an:address")).isEqualTo("not:an:address");
    }

    private int allowed(String address, Long workspace, int tries) {
        int passed = 0;
        for (int i = 0; i < tries; i++) if (limits.request(address, workspace)) passed++;
        return passed;
    }

    private static void signInToDemo(long workspace) {
        var seat = new GuestSeat("ada", "ben", workspace, Instant.EPOCH);
        SecurityContextHolder.getContext().setAuthentication(
                UsernamePasswordAuthenticationToken.authenticated(seat, null, List.of()));
    }

    private record Sent(MockHttpServletResponse response, boolean passed) {}

    private static Sent send(GuestLimits limits, String uri) throws Exception {
        var response = new MockHttpServletResponse();
        var chain = new MockFilterChain();
        limits.filter().doFilter(new MockHttpServletRequest("GET", uri), response, chain);
        return new Sent(response, chain.getRequest() != null);
    }
}
