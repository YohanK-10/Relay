CREATE TABLE document_revisions (
    document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    version bigint NOT NULL CHECK (version > 0),
    title varchar(200) NOT NULL,
    content text NOT NULL,
    author text NOT NULL,
    saved_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (document_id, version)
);

-- Only the current snapshot exists for legacy documents. The timestamp for
-- imported revisions after version 1 records the import, not an inferred edit.
INSERT INTO document_revisions (document_id, version, title, content, author, saved_at)
SELECT id, version, title, content, 'unknown',
       CASE WHEN version = 1 THEN created_at ELSE statement_timestamp() END
FROM documents;
