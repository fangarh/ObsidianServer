CREATE TABLE ci_documentation_plans (
    run_id uuid PRIMARY KEY REFERENCES ci_runs (id),
    target jsonb NOT NULL CHECK (jsonb_typeof(target) = 'object'),
    steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) BETWEEN 1 AND 4),
    retry_after timestamptz NOT NULL DEFAULT '-infinity'
);

CREATE TABLE ci_documentation_attempts (
    run_id uuid NOT NULL REFERENCES ci_documentation_plans (run_id),
    lease_id uuid NOT NULL,
    worker_grant_id uuid NOT NULL REFERENCES ci_grants (id),
    position integer NOT NULL CHECK (position BETWEEN 0 AND 3),
    completion jsonb NOT NULL CHECK (jsonb_typeof(completion) = 'object'),
    candidate jsonb CHECK (jsonb_typeof(candidate) = 'object'),
    receipt jsonb NOT NULL CHECK (jsonb_typeof(receipt) = 'object'),
    finished_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (run_id, lease_id)
);

CREATE UNIQUE INDEX ci_documentation_step_once ON ci_documentation_attempts (run_id, position)
    WHERE candidate IS NOT NULL;
