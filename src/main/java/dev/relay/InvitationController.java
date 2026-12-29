package dev.relay;

import java.security.Principal;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api")
class InvitationController {
    private final Accounts accounts;

    InvitationController(Accounts accounts) {
        this.accounts = accounts;
    }

    record Invite(String username, String role) {}
    record Accept(String token, String password) {}
    record RoleChange(String expectedRole, String role) {}
    record Removal(String expectedRole) {}

    @GetMapping("/members")
    List<Accounts.RosterMember> members(Principal principal) {
        return accounts.members(principal.getName());
    }

    @PostMapping("/members/{username}/role")
    DocumentStore.Member role(Principal principal, @PathVariable String username, @RequestBody RoleChange request) {
        return accounts.changeRole(principal.getName(), username, request.expectedRole(), request.role());
    }

    @PostMapping("/members/{username}/remove")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void remove(Principal principal, @PathVariable String username, @RequestBody Removal request) {
        accounts.removeMember(principal.getName(), username, request.expectedRole());
    }

    @PostMapping("/invitations")
    @ResponseStatus(HttpStatus.CREATED)
    Accounts.Invitation invite(Principal principal, @RequestBody Invite request) {
        return accounts.invite(principal.getName(), request.username(), request.role());
    }

    @PostMapping("/invitations/accept")
    @ResponseStatus(HttpStatus.CREATED)
    DocumentStore.Member accept(@RequestBody Accept request) {
        return accounts.accept(request.token(), request.password());
    }
}
