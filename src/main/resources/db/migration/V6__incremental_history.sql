-- V1 snapshots remain readable. A checkpoint may carry both the original
-- update (for incremental readers) and the compacted state (for fast replay).
ALTER TABLE document_revisions
    ALTER COLUMN content DROP NOT NULL,
    ADD COLUMN operation_id uuid,
    ADD COLUMN y_update text,
    ADD CONSTRAINT revision_encoding CHECK (
        (operation_id IS NULL AND y_update IS NULL AND content IS NOT NULL)
        OR (operation_id IS NOT NULL AND y_update IS NOT NULL AND length(y_update) BETWEEN 4 AND 100000)
    );

CREATE UNIQUE INDEX revision_operation ON document_revisions(document_id, operation_id)
    WHERE operation_id IS NOT NULL;
CREATE INDEX revision_checkpoint ON document_revisions(document_id, version DESC)
    WHERE content IS NOT NULL;
