ALTER TABLE workspace_members
    ADD COLUMN role text NOT NULL DEFAULT 'viewer'
    CHECK (role IN ('owner', 'editor', 'viewer'));

UPDATE workspace_members SET role = 'owner' WHERE workspace_id = 1 AND username = 'alice';
INSERT INTO workspace_members (workspace_id, username, role)
VALUES (1, 'sam', 'editor'), (1, 'eve', 'viewer');

ALTER TABLE documents
    ADD COLUMN version bigint NOT NULL DEFAULT 1 CHECK (version > 0);

CREATE INDEX documents_workspace_created_idx ON documents (workspace_id, created_at DESC, id);
