CREATE TABLE mcp_service_grants (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    action text NOT NULL CHECK (action = 'read'),
    label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 120),
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    issued_by_user_id uuid NOT NULL REFERENCES app_users (id),
    issued_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL CHECK (expires_at > issued_at),
    revoked_at timestamptz CHECK (revoked_at >= issued_at),
    revoked_by_user_id uuid REFERENCES app_users (id),
    CHECK ((revoked_at IS NULL) = (revoked_by_user_id IS NULL))
);

CREATE INDEX mcp_service_grants_by_project
    ON mcp_service_grants (project_id, issued_at, id);
