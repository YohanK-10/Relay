package dev.relay;

import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.Size;
import java.net.URI;
import java.security.Principal;
import java.util.List;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api")
class DocumentController {
    private final DocumentStore store;
    private final UpdateLog updates;
    private final YjsWorker worker;
    private final SaveQueue saves;
    private final GuestLimits limits;
    private final Guests guests;

    DocumentController(DocumentStore store, UpdateLog updates, YjsWorker worker, SaveQueue saves,
                       GuestLimits limits, Guests guests) {
        this.store = store;
        this.updates = updates;
        this.worker = worker;
        this.saves = saves;
        this.limits = limits;
        this.guests = guests;
    }

    /** Content is kept as history, so a demo guest may only store so much of it. */
    private void charge(Principal principal, String... contents) {
        var seat = GuestSeat.of(principal);
        if (seat == null) return;
        for (String content : contents) charge(seat, content.length());
    }

    private void charge(GuestSeat seat, int chars) {
        if (!limits.spend(seat.workspace(), chars)) {
            throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS, "Demo storage limit reached");
        }
    }

    record CreateDocument(@NotBlank @Size(max = 200) String title,
                          @NotNull @Size(max = 100000) String content) {}

    record StarterSet(@NotNull @Size(min = 4, max = 4) List<@NotNull @Valid CreateDocument> documents) {}

    @PostMapping("/documents/initialize")
    List<DocumentStore.Summary> initialize(Principal principal, @Valid @RequestBody StarterSet input) {
        charge(principal, input.documents().stream().map(CreateDocument::content).toArray(String[]::new));
        var samples = input.documents().stream()
                .map(item -> new DocumentStore.Sample(item.title().strip(), item.content())).toList();
        return store.initialize(principal.getName(), samples);
    }

    record UpdateDocument(@NotBlank @Size(max = 200) String title,
                          @NotNull @Size(max = 100000) String content,
                          @Positive long version) {}

    @GetMapping("/me")
    DocumentStore.Member me(Principal principal) {
        return store.member(principal.getName());
    }

    @GetMapping("/documents")
    List<DocumentStore.Summary> list(Principal principal, @RequestParam(defaultValue = "false") boolean trash) {
        return store.list(principal.getName(), trash);
    }

    record TrashChange(@Positive long version, @NotNull Boolean trashed) {}

    @PostMapping("/documents/{id}/trash")
    ResponseEntity<Void> trash(Principal principal, @PathVariable UUID id, @Valid @RequestBody TrashChange input) {
        store.setTrashed(principal.getName(), id, input.version(), input.trashed());
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/documents")
    ResponseEntity<Document> create(Principal principal, @Valid @RequestBody CreateDocument input) {
        charge(principal, input.content());
        Document document = store.create(principal.getName(), input.title().strip(), input.content());
        return ResponseEntity.created(URI.create("/api/documents/" + document.id())).body(document);
    }

    @GetMapping("/documents/{id}")
    ResponseEntity<Document> read(Principal principal, @PathVariable UUID id) {
        return store.find(principal.getName(), id).map(row -> ResponseEntity.ok()
                .header("X-Relay-Sync", worker.enabled() && row.content().startsWith("y1:") ? "updates" : "snapshot")
                .body(row)).orElseGet(() -> ResponseEntity.notFound().build());
    }

    record Edit(@NotNull UUID operationId, @NotBlank @Size(max=100000) String update) {}

    @PostMapping("/documents/{id}/updates")
    Object append(Principal principal, @PathVariable UUID id, @Valid @RequestBody Edit edit) {
        var seat = GuestSeat.of(principal);
        // A small edit still rewrites the document, and every 32nd save keeps a full copy.
        if (seat != null) charge(seat, edit.update().length() + guests.sizeOf(seat, id) / 8);
        return saves.respond(id, new UpdateLog.Edit(principal.getName(), edit.operationId(), edit.update()));
    }

    @GetMapping("/documents/{id}/updates")
    UpdateLog.Changes changes(Principal principal, @PathVariable UUID id, @RequestParam long after) {
        return updates.since(principal.getName(), id, after);
    }

    @GetMapping("/documents/{id}/revisions")
    List<DocumentStore.Revision> revisions(Principal principal, @PathVariable UUID id,
                                            @RequestParam(required = false) Long before) {
        return store.revisions(principal.getName(), id, before);
    }

    @GetMapping("/documents/{id}/revisions/{version}")
    ResponseEntity<Document> revision(Principal principal, @PathVariable UUID id, @PathVariable long version) {
        return ResponseEntity.of(store.revision(principal.getName(), id, version));
    }

    @PutMapping("/documents/{id}")
    Document update(Principal principal, @PathVariable UUID id, @Valid @RequestBody UpdateDocument input) {
        charge(principal, input.content());
        return store.update(principal.getName(), id, input.title().strip(), input.content(), input.version());
    }
}
