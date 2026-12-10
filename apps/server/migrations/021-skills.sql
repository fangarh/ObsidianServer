CREATE TABLE skill_versions (
    skill_id text NOT NULL,
    version text NOT NULL,
    manifest_hash text NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
    manifest jsonb NOT NULL,
    PRIMARY KEY (skill_id, version),
    UNIQUE (skill_id, version, manifest_hash)
);

CREATE TABLE skill_installations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES projects (id),
    skill_id text NOT NULL,
    version text NOT NULL,
    manifest_hash text NOT NULL,
    permissions jsonb NOT NULL CHECK (jsonb_typeof(permissions) = 'array'),
    base_id uuid,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'active', 'superseded', 'revoked')),
    requested_by uuid NOT NULL REFERENCES app_users (id),
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    approved_by uuid REFERENCES app_users (id),
    approved_at timestamptz,
    activated_at timestamptz,
    revoked_at timestamptz,
    revoked_by uuid REFERENCES app_users (id),
    UNIQUE (project_id, skill_id, id),
    UNIQUE (project_id, id),
    FOREIGN KEY (skill_id, version, manifest_hash) REFERENCES skill_versions (skill_id, version, manifest_hash),
    FOREIGN KEY (project_id, skill_id, base_id) REFERENCES skill_installations (project_id, skill_id, id),
    CHECK ((approved_at IS NULL) = (approved_by IS NULL)),
    CHECK (state NOT IN ('approved', 'active', 'superseded') OR approved_at IS NOT NULL),
    CHECK (state NOT IN ('active', 'superseded') OR activated_at IS NOT NULL),
    CHECK ((state = 'revoked') = (revoked_at IS NOT NULL AND revoked_by IS NOT NULL))
);

CREATE UNIQUE INDEX one_active_skill ON skill_installations (project_id, skill_id) WHERE state = 'active';
CREATE UNIQUE INDEX one_skill_review ON skill_installations (project_id, skill_id, version, base_id) NULLS NOT DISTINCT
    WHERE state IN ('pending', 'approved');

CREATE TABLE skill_ci_grants (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL,
    installation_id uuid NOT NULL,
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    profile text NOT NULL,
    document_key text,
    issued_by uuid NOT NULL REFERENCES app_users (id),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    FOREIGN KEY (project_id, installation_id) REFERENCES skill_installations (project_id, id)
);
