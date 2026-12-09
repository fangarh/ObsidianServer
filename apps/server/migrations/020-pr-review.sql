CREATE TABLE ci_pr_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    attempt bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    project_id uuid NOT NULL REFERENCES projects (id),
    binding_version integer NOT NULL CHECK (binding_version > 0),
    profile_version text NOT NULL,
    pull_request_id text NOT NULL CHECK (pull_request_id ~ '^[1-9][0-9]{0,18}$'),
    base_sha text NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
    head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
    job text NOT NULL,
    external_id text NOT NULL,
    request jsonb NOT NULL,
    diff jsonb NOT NULL,
    registration_grant_id uuid NOT NULL,
    worker_grant_id uuid,
    lease_id uuid,
    lease_until timestamptz,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    completion jsonb,
    result jsonb,
    UNIQUE (project_id, job, external_id),
    FOREIGN KEY (project_id, registration_grant_id) REFERENCES ci_grants (project_id, id),
    FOREIGN KEY (project_id, worker_grant_id) REFERENCES ci_grants (project_id, id),
    CHECK ((status IN ('succeeded', 'failed')) = (result IS NOT NULL)),
    CHECK ((lease_id IS NULL) = (lease_until IS NULL))
);

CREATE INDEX ci_pr_runs_queue ON ci_pr_runs (project_id, profile_version, attempt)
    WHERE status IN ('queued', 'running');

CREATE INDEX ci_pr_runs_reports ON ci_pr_runs (project_id, binding_version, profile_version, job, pull_request_id,
    base_sha, head_sha, attempt DESC)
    WHERE status = 'succeeded' AND result ->> 'atCompletion' = 'current';
