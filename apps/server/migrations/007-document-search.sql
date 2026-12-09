CREATE TABLE document_search (
    project_id uuid NOT NULL,
    key text COLLATE "C" NOT NULL,
    revision_id uuid NOT NULL,
    title text NOT NULL,
    prose text NOT NULL,
    display_text text NOT NULL,
    identifiers text[] COLLATE "C" NOT NULL,
    long_prose_lexemes text[] COLLATE "C",
    -- Large documents can exceed PostgreSQL's one-megabyte tsvector limit.
    search_vector tsvector GENERATED ALWAYS AS (
        CASE WHEN long_prose_lexemes IS NULL THEN to_tsvector('pg_catalog.russian', prose) END
    ) STORED,
    PRIMARY KEY (project_id, key),
    FOREIGN KEY (project_id, key, revision_id) REFERENCES document_revisions (project_id, key, id)
);

CREATE INDEX document_search_prose ON document_search USING gin (search_vector);
CREATE INDEX document_search_identifiers ON document_search USING gin (identifiers);
CREATE INDEX document_search_long_prose ON document_search USING gin (long_prose_lexemes)
    WHERE long_prose_lexemes IS NOT NULL;

CREATE TABLE document_links (
    project_id uuid NOT NULL,
    source_key text COLLATE "C" NOT NULL,
    target_key text COLLATE "C" NOT NULL,
    PRIMARY KEY (project_id, source_key, target_key),
    FOREIGN KEY (project_id, source_key) REFERENCES document_search (project_id, key) ON DELETE CASCADE,
    CHECK (source_key <> target_key)
);

CREATE INDEX document_links_by_target ON document_links (project_id, target_key, source_key);
