CREATE TABLE accounts (
    username text PRIMARY KEY CHECK (username ~ '^[a-z][a-z0-9_-]{2,31}$'),
    password_hash text NOT NULL
);

CREATE TABLE workspace_invitations (
    workspace_id bigint NOT NULL REFERENCES workspaces (id),
    username text NOT NULL CHECK (username ~ '^[a-z][a-z0-9_-]{2,31}$'),
    role text NOT NULL CHECK (role IN ('editor', 'viewer')),
    token_hash text NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (workspace_id, username)
);
