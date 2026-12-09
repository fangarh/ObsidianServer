-- Bind the projection version to the revision that was indexed with these rules.
ALTER TABLE document_search
    ADD COLUMN projection_version smallint NOT NULL DEFAULT 1,
    ADD COLUMN projection_version_revision_id uuid;
