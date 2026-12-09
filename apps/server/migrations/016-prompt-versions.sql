CREATE TABLE prompts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid REFERENCES projects (id),
    scope text GENERATED ALWAYS AS (CASE WHEN project_id IS NULL THEN 'platform' ELSE 'project' END) STORED,
    kind text NOT NULL CHECK (kind IN ('system', 'user')),
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120 AND btrim(title) <> ''),
    created_by uuid NOT NULL REFERENCES app_users (id),
    state_version integer NOT NULL DEFAULT 1 CHECK (state_version > 0),
    active_version_id uuid,
    UNIQUE (id, scope)
);

CREATE INDEX prompts_by_scope ON prompts (project_id, created_by);

CREATE TABLE prompt_versions (
    prompt_id uuid NOT NULL REFERENCES prompts (id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    number integer NOT NULL CHECK (number > 0),
    body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 100000 AND btrim(body) <> ''),
    author_user_id uuid NOT NULL REFERENCES app_users (id),
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (prompt_id, id),
    UNIQUE (prompt_id, number)
);

ALTER TABLE prompts ADD CONSTRAINT prompts_active_version
    FOREIGN KEY (id, active_version_id) REFERENCES prompt_versions (prompt_id, id);

CREATE TABLE prompt_activation_events (
    prompt_id uuid NOT NULL,
    state_version integer NOT NULL,
    previous_version_id uuid,
    version_id uuid NOT NULL,
    actor_user_id uuid NOT NULL REFERENCES app_users (id),
    recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (prompt_id, state_version),
    FOREIGN KEY (prompt_id, version_id) REFERENCES prompt_versions (prompt_id, id),
    FOREIGN KEY (prompt_id, previous_version_id) REFERENCES prompt_versions (prompt_id, id)
);

CREATE FUNCTION reject_prompt_history_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
        RAISE EXCEPTION 'Prompt history is immutable' USING ERRCODE = '55000';
    END;
    $$;

CREATE TRIGGER prompt_versions_immutable BEFORE UPDATE OR DELETE ON prompt_versions
    FOR EACH ROW EXECUTE FUNCTION reject_prompt_history_mutation();
CREATE TRIGGER prompt_activations_immutable BEFORE UPDATE OR DELETE ON prompt_activation_events
    FOR EACH ROW EXECUTE FUNCTION reject_prompt_history_mutation();

CREATE TABLE prompt_preparers (
    project_id uuid,
    user_id uuid NOT NULL REFERENCES app_users (id),
    granted_by uuid NOT NULL REFERENCES app_users (id),
    granted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    UNIQUE NULLS NOT DISTINCT (project_id, user_id),
    FOREIGN KEY (project_id, user_id) REFERENCES project_memberships (project_id, user_id) ON DELETE CASCADE
);

CREATE TABLE prompt_project_assignments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    prompt_id uuid NOT NULL,
    version_id uuid NOT NULL,
    project_id uuid NOT NULL REFERENCES projects (id),
    scope text GENERATED ALWAYS AS ('platform'::text) STORED,
    granted_by uuid NOT NULL REFERENCES app_users (id),
    granted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    revoked_by uuid REFERENCES app_users (id),
    revoked_at timestamptz,
    CHECK ((revoked_by IS NULL) = (revoked_at IS NULL)),
    FOREIGN KEY (prompt_id, scope) REFERENCES prompts (id, scope),
    FOREIGN KEY (prompt_id, version_id) REFERENCES prompt_versions (prompt_id, id)
);

CREATE UNIQUE INDEX prompt_project_assignments_active
    ON prompt_project_assignments (project_id, prompt_id, version_id) WHERE revoked_at IS NULL;
CREATE INDEX prompt_project_assignments_history
    ON prompt_project_assignments (prompt_id, version_id, granted_at);
