CREATE TABLE workspace_members (
    workspace_id bigint NOT NULL REFERENCES workspaces (id),
    username text NOT NULL,
    PRIMARY KEY (workspace_id, username)
);

INSERT INTO workspaces (id, name) VALUES (2, 'Second workspace');
INSERT INTO workspace_members (workspace_id, username) VALUES (1, 'alice'), (2, 'bob');
