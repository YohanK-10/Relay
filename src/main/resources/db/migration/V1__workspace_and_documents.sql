CREATE TABLE workspaces (
    id bigint PRIMARY KEY,
    name text NOT NULL
);

INSERT INTO workspaces (id, name) VALUES (1, 'Local workspace');

CREATE TABLE documents (
    id uuid PRIMARY KEY,
    workspace_id bigint NOT NULL REFERENCES workspaces (id),
    title varchar(200) NOT NULL CHECK (length(trim(title)) > 0),
    content text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
