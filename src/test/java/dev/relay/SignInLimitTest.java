package dev.relay;

import java.net.URI;
import java.util.UUID;
import org.junit.jupiter.api.Test;

class SignInLimitTest {
    @Test
    void repeatedWrongPasswordsAreRefusedWithoutBlockingOtherAccountsOrOpenSessions() throws Exception {
        String password = UUID.randomUUID().toString(), other = UUID.randomUUID().toString();
        try (var db = LocalRelay.database(); var app = LocalRelay.start(db, 0, password)) {
            var accounts = app.getBean(Accounts.class);
            accounts.accept(accounts.invite("alice", "casey", "viewer").token(), other);
            var api = URI.create("http://127.0.0.1:" + app.getWebServer().getPort() + "/api/");
            try (var signedIn = new AccountTest.Browser(api); var guesser = new AccountTest.Browser(api);
                 var casey = new AccountTest.Browser(api)) {
                signedIn.login("alice", password, 204);
                for (int i = 0; i < 10; i++) guesser.login("alice", "wrong-password-" + i, 401);
                guesser.login("alice", "wrong-password-again", 429);
                guesser.login("alice", password, 429);
                casey.login("casey", other, 204);
                signedIn.get("me", 200);
            }
        }
    }
}
