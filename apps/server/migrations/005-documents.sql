CREATE TABLE documents (
    project_id uuid NOT NULL REFERENCES projects (id),
    key text COLLATE "C" NOT NULL
        CHECK (char_length(key) <= 200 AND key ~ '^[a-z0-9]+([./-][a-z0-9]+)*$'),
    published_revision_id uuid,
    published_kind text,
    published_status text GENERATED ALWAYS AS ('published'::text) STORED,
    archived_at timestamptz,
    PRIMARY KEY (project_id, key),
    CHECK ((published_revision_id IS NULL) = (published_kind IS NULL)),
    CHECK (archived_at IS NULL OR published_revision_id IS NOT NULL)
);

CREATE UNIQUE INDEX documents_one_current_overview
    ON documents (project_id)
    WHERE published_kind = 'overview' AND archived_at IS NULL;

CREATE TABLE document_revisions (
    project_id uuid NOT NULL,
    key text COLLATE "C" NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    previous_revision_id uuid CHECK (previous_revision_id <> id),
    status text NOT NULL CHECK (status IN ('published', 'proposed')),
    kind text NOT NULL CHECK (kind IN ('overview', 'requirements', 'architecture', 'decision', 'roadmap')),
    origin text NOT NULL CHECK (origin IN ('manual', 'vault-import', 'repository-analysis')),
    role text NOT NULL CHECK (role IN ('fact', 'decision', 'proposal')),
    verification text NOT NULL CHECK (verification IN ('unverified', 'verified', 'stale')),
    content json NOT NULL CHECK (json_typeof(content) = 'object'),
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    recorded_by uuid NOT NULL REFERENCES app_users (id),
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (project_id, key, id),
    UNIQUE (project_id, key, id, kind, status),
    UNIQUE NULLS NOT DISTINCT (project_id, key, previous_revision_id, status, fingerprint),
    FOREIGN KEY (project_id, key) REFERENCES documents (project_id, key),
    FOREIGN KEY (project_id, key, previous_revision_id) REFERENCES document_revisions (project_id, key, id)
);

CREATE INDEX document_revisions_history
    ON document_revisions (project_id, key, created_at DESC, id DESC);
CREATE INDEX document_revisions_recorded_by
    ON document_revisions (recorded_by);

ALTER TABLE documents ADD CONSTRAINT documents_published_revision
    FOREIGN KEY (project_id, key, published_revision_id, published_kind, published_status)
    REFERENCES document_revisions (project_id, key, id, kind, status);

CREATE FUNCTION reject_document_revision_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
        RAISE EXCEPTION 'Document revisions are immutable' USING ERRCODE = '55000';
    END;
    $$;

CREATE TRIGGER document_revisions_immutable
    BEFORE UPDATE OR DELETE ON document_revisions
    FOR EACH ROW EXECUTE FUNCTION reject_document_revision_mutation();
