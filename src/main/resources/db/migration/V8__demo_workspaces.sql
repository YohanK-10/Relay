-- A public demo visitor gets a private workspace that is deleted when it expires.
-- The code names both of its people, so a username leads to one workspace.
CREATE TABLE demo_workspaces (
    workspace_id bigint PRIMARY KEY REFERENCES workspaces (id),
    code text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9]{6}$'),
    expires_at timestamptz NOT NULL
);

CREATE INDEX demo_workspaces_expiry_idx ON demo_workspaces (expires_at);

-- Permanent workspaces keep the low ids.
CREATE SEQUENCE demo_workspace_ids START WITH 1000;
