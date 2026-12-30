-- Moving a note to Trash retains its id, content and full revision history.
ALTER TABLE documents ADD COLUMN trashed_at timestamptz;

-- Older invitations have no recorded sender. Never guess an identity.
ALTER TABLE workspace_invitations
    ADD COLUMN invited_by text,
    ADD COLUMN invitation_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;
