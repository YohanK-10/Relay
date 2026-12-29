package dev.relay;

import java.util.UUID;

public record Document(UUID id, String title, String content, long version) {}
