CREATE TABLE document_comments (
    project_id uuid NOT NULL,
    key text COLLATE "C" NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    revision_id uuid NOT NULL,
    revision_kind text NOT NULL,
    published_status text GENERATED ALWAYS AS ('published'::text) STORED,
    section_id text CHECK (char_length(section_id) > 0),
    quote text CHECK (char_length(quote) BETWEEN 1 AND 2000),
    body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
    author_user_id uuid NOT NULL REFERENCES app_users (id),
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (project_id, key, id),
    CHECK ((section_id IS NULL) = (quote IS NULL)),
    FOREIGN KEY (project_id, key, revision_id, revision_kind, published_status)
        REFERENCES document_revisions (project_id, key, id, kind, status)
);

CREATE INDEX document_comments_by_document ON document_comments (project_id, key, created_at DESC, id DESC);
CREATE INDEX document_comments_by_revision ON document_comments (project_id, key, revision_id, created_at DESC, id DESC);

CREATE TABLE document_comment_events (
    project_id uuid NOT NULL,
    key text COLLATE "C" NOT NULL,
    comment_id uuid NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    action text NOT NULL,
    actor_user_id uuid NOT NULL REFERENCES app_users (id),
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    resolved_in_revision_id uuid,
    resolved_in_kind text,
    published_status text GENERATED ALWAYS AS ('published'::text) STORED,
    PRIMARY KEY (project_id, key, comment_id, version),
    CHECK ((action = 'resolved' AND resolved_in_revision_id IS NOT NULL AND resolved_in_kind IS NOT NULL)
        OR (action = 'reopened' AND resolved_in_revision_id IS NULL AND resolved_in_kind IS NULL)),
    FOREIGN KEY (project_id, key, comment_id) REFERENCES document_comments (project_id, key, id),
    FOREIGN KEY (project_id, key, resolved_in_revision_id, resolved_in_kind, published_status)
        REFERENCES document_revisions (project_id, key, id, kind, status)
);
