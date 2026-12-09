CREATE TABLE ci_grants (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES projects (id),
    issued_by uuid NOT NULL REFERENCES app_users (id),
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    binding_version integer NOT NULL CHECK (binding_version > 0),
    profile_version text NOT NULL,
    action text NOT NULL CHECK (action IN ('register', 'work')),
    scope jsonb NOT NULL CHECK (jsonb_typeof(scope) = 'object'),
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    UNIQUE (project_id, id),
    CHECK (expires_at > issued_at)
);

CREATE TABLE ci_repository_heads (
    project_id uuid PRIMARY KEY REFERENCES projects (id),
    binding_version integer NOT NULL,
    commit_sha text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
    generation integer NOT NULL CHECK (generation > 0)
);

CREATE TABLE ci_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES projects (id),
    binding_version integer NOT NULL,
    generation integer NOT NULL,
    commit_sha text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
    profile_version text NOT NULL,
    mode text NOT NULL CHECK (mode IN ('refresh', 'bootstrap')),
    request jsonb NOT NULL,
    registration_grant_id uuid NOT NULL,
    job text NOT NULL,
    external_id text NOT NULL,
    worker_grant_id uuid,
    lease_id uuid,
    lease_until timestamptz,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    bases jsonb,
    result jsonb,
    completion jsonb,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (project_id, id),
    UNIQUE (project_id, mode, commit_sha, profile_version),
    UNIQUE (project_id, job, external_id),
    FOREIGN KEY (project_id, registration_grant_id) REFERENCES ci_grants (project_id, id),
    FOREIGN KEY (project_id, worker_grant_id) REFERENCES ci_grants (project_id, id),
    CHECK ((status IN ('succeeded', 'failed')) = (result IS NOT NULL)),
    CHECK ((lease_id IS NULL) = (lease_until IS NULL))
);

CREATE INDEX ci_runs_queue ON ci_runs (project_id, profile_version, created_at, id)
    WHERE status IN ('queued', 'running');

CREATE TABLE ci_document_checks (
    project_id uuid NOT NULL,
    key text COLLATE "C" NOT NULL,
    revision_id uuid NOT NULL,
    run_id uuid NOT NULL,
    commit_sha text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
    checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    state text NOT NULL CHECK (state IN ('verified', 'stale')),
    sources jsonb NOT NULL CHECK (jsonb_typeof(sources) = 'array'),
    PRIMARY KEY (project_id, key),
    FOREIGN KEY (project_id, key, revision_id) REFERENCES document_revisions (project_id, key, id),
    FOREIGN KEY (project_id, run_id) REFERENCES ci_runs (project_id, id)
);

ALTER TABLE document_revisions DROP CONSTRAINT document_revisions_one_recorder;
ALTER TABLE document_revisions
    ADD COLUMN recorded_by_ci_run_id uuid,
    ADD CONSTRAINT document_revisions_recorder CHECK (
        num_nonnulls(recorded_by, recorded_by_service_grant_id, recorded_by_ci_run_id) = 1
        AND (recorded_by_ci_run_id IS NULL OR origin = 'repository-analysis')
    ),
    ADD FOREIGN KEY (project_id, recorded_by_ci_run_id) REFERENCES ci_runs (project_id, id);
