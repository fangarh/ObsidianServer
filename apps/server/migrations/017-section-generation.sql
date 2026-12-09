CREATE TABLE section_prompt_bindings (
    project_id uuid REFERENCES projects (id),
    section_key text COLLATE "C" NOT NULL,
    binding_id uuid NOT NULL DEFAULT gen_random_uuid(),
    system_prompt_id uuid NOT NULL,
    system_version_id uuid NOT NULL,
    user_prompt_id uuid,
    user_version_id uuid,
    document_key text COLLATE "C",
    heading_id text,
    bound_by uuid NOT NULL REFERENCES app_users (id),
    bound_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    UNIQUE NULLS NOT DISTINCT (project_id, section_key),
    CHECK ((user_prompt_id IS NULL) = (user_version_id IS NULL)),
    CHECK ((project_id IS NULL AND document_key IS NULL AND heading_id IS NULL
            AND section_key IN ('documentation', 'description', 'architecture'))
        OR (project_id IS NOT NULL AND document_key IS NOT NULL AND heading_id IS NOT NULL
            AND char_length(heading_id) BETWEEN 1 AND 500)),
    FOREIGN KEY (project_id, section_key) REFERENCES project_sections (project_id, key),
    FOREIGN KEY (project_id, document_key) REFERENCES documents (project_id, key),
    FOREIGN KEY (system_prompt_id, system_version_id) REFERENCES prompt_versions (prompt_id, id),
    FOREIGN KEY (user_prompt_id, user_version_id) REFERENCES prompt_versions (prompt_id, id)
);

CREATE TABLE section_generation_runs (
    project_id uuid NOT NULL,
    id uuid NOT NULL,
    section_key text COLLATE "C" NOT NULL,
    document_key text COLLATE "C" NOT NULL,
    base_revision_id uuid NOT NULL,
    requested_by uuid NOT NULL REFERENCES app_users (id),
    request jsonb NOT NULL,
    provenance jsonb NOT NULL,
    deadline_at timestamptz NOT NULL DEFAULT statement_timestamp() + interval '2 minutes',
    status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'proposed', 'conflict', 'failed')),
    proposal_revision_id uuid,
    error text,
    PRIMARY KEY (project_id, id),
    UNIQUE (project_id, document_key, proposal_revision_id),
    CHECK ((status = 'proposed') = (proposal_revision_id IS NOT NULL)),
    CHECK ((status IN ('conflict', 'failed')) = (error IS NOT NULL)),
    FOREIGN KEY (project_id, section_key) REFERENCES project_sections (project_id, key),
    FOREIGN KEY (project_id, document_key, base_revision_id) REFERENCES document_revisions (project_id, key, id),
    FOREIGN KEY (project_id, document_key, proposal_revision_id) REFERENCES document_revisions (project_id, key, id)
);
