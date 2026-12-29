package dev.relay;

import io.zonky.test.db.postgres.embedded.EmbeddedPostgres;
import java.net.URI;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.security.access.AccessDeniedException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
@Execution(ExecutionMode.SAME_THREAD)
class MembershipTest {
    private static final Map<String, String> DOWNGRADE = Map.of("expectedRole", "editor", "role", "viewer");
    private static final Map<String, String> PROMOTE = Map.of("expectedRole", "viewer", "role", "editor");
    private EmbeddedPostgres database;
    private ServletWebServerApplicationContext app;
    private AccountTest.Browser owner;
    private URI api;

    @BeforeAll
    void start() throws Exception {
        database = LocalRelay.database();
        app = LocalRelay.start(database, 0);
        api = URI.create("http://127.0.0.1:" + app.getWebServer().getPort() + "/api/");
        owner = new AccountTest.Browser(api);
        owner.login("alice", LocalRelay.ALICE_PASSWORD, 204);
    }

    @AfterAll
    void stop() throws Exception {
        try {
            if (owner != null) owner.close();
            if (app != null) app.close();
        } finally {
            if (database != null) database.close();
        }
    }

    private void enroll(AccountTest.Browser browser, String username, String role) throws Exception {
        var link = owner.post("invitations", Map.of("username", username, "role", role), 201);
        var password = UUID.randomUUID().toString();
        browser.post("invitations/accept", Map.of("token", link.required("token").asText(),
                "password", password), 201);
        browser.login(username, password, 204);
    }

    @Test
    void onlyOwnerMayChangeRegisteredMembersAndCannotGrantOwnership() throws Exception {
        try (var editor = new AccountTest.Browser(api); var viewer = new AccountTest.Browser(api)) {
            enroll(editor, "taylor", "editor");
            enroll(viewer, "river", "viewer");
            for (var member : new AccountTest.Browser[]{editor, viewer}) {
                member.post("members/river/role", PROMOTE, 403);
                member.post("members/taylor/remove", Map.of("expectedRole", "editor"), 403);
                assertThat(member.get("members", 200).findValuesAsText("manageable")).containsOnly("false");
            }
            for (var name : new String[]{"alice", "sam", "eve", "bob"}) {
                owner.post("members/" + name + "/role", DOWNGRADE, 403);
                owner.post("members/" + name + "/remove", Map.of("expectedRole", "editor"), 403);
            }
            owner.post("members/taylor/role", Map.of("expectedRole", "editor", "role", "owner"), 400);
            owner.post("members/taylor/remove", Map.of(), 400);
            owner.post("members/missing/role", DOWNGRADE, 404);
            assertThat(editor.get("me", 200).required("role").asText()).isEqualTo("editor");
            assertThat(viewer.get("me", 200).required("role").asText()).isEqualTo("viewer");
        }
    }

    @Test
    void downgradeRejectsExactRetryAndStaleOwnerDialogsCannotRemoveTheChangedMember() throws Exception {
        try (var member = new AccountTest.Browser(api)) {
            enroll(member, "kendall", "editor");
            var store = app.getBean(DocumentStore.class);
            var id = store.create("alice", "Notes", "First").id();
            var committed = store.update("kendall", id, "Notes", "Second", 1);

            owner.post("members/kendall/role", DOWNGRADE, 200);
            owner.post("members/kendall/remove", Map.of("expectedRole", "editor"), 409);
            owner.post("members/kendall/role", DOWNGRADE, 409);
            assertThat(member.get("me", 200).required("role").asText()).isEqualTo("viewer");
            member.post("documents", Map.of("title", "Denied", "content", "Draft"), 403);
            // Retrying the identical request would normally return the committed result.
            // A changed permission must take precedence over acknowledgement replay.
            assertThatThrownBy(() -> store.update("kendall", id, "Notes", "Second", 1))
                    .isInstanceOf(AccessDeniedException.class);
            assertThat(store.find("kendall", id)).contains(committed);
            assertThat(store.revisions("alice", id, null)).hasSize(2);

            owner.post("members/kendall/role", PROMOTE, 200);
            assertThat(member.get("me", 200).required("role").asText()).isEqualTo("editor");
            member.post("documents", Map.of("title", "Allowed", "content", "Draft"), 201);
        }
    }

    @Test
    void removalEndsReadAndWriteAccessWithoutReleasingTheWritersNameOrHistory() throws Exception {
        try (var member = new AccountTest.Browser(api)) {
            enroll(member, "alex", "editor");
            var note = member.post("documents", Map.of("title", "Field notes", "content", "Saved"), 201);
            var path = "documents/" + note.required("id").asText();
            member.get(path + "/live-ticket", 200);

            owner.post("members/alex/remove", Map.of("expectedRole", "editor"), 204);
            owner.post("members/alex/remove", Map.of("expectedRole", "editor"), 404);
            member.get("me", 403);
            member.get("members", 403);
            member.get("documents", 403);
            member.post("documents", Map.of("title", "Denied", "content", "Draft"), 403);
            for (var suffix : new String[]{"", "/live-ticket", "/revisions", "/revisions/1"}) {
                member.get(path + suffix, 404);
            }
            owner.post("invitations", Map.of("username", "alex", "role", "editor"), 409);
            assertThat(owner.get("members", 200).findValuesAsText("username")).doesNotContain("alex");
            assertThat(owner.get(path + "/revisions", 200).findValuesAsText("author")).containsExactly("alex");
            assertThat(owner.get(path, 200)).isEqualTo(note);
        }
    }
}
