ALTER TABLE mcp_service_grants
    ADD COLUMN publication_grant_ids uuid[] NOT NULL DEFAULT '{}',
    DROP CONSTRAINT mcp_service_grants_action_scope;

ALTER TABLE mcp_service_grants ADD CONSTRAINT mcp_service_grants_action_scope CHECK (
    (action IN ('read', 'import:preview', 'import:apply')
        AND scope_kind IS NULL AND scope_origin IS NULL AND scope_key IS NULL)
    OR (
        action IN ('document:propose', 'document:publish')
        AND scope_kind IS NOT NULL AND scope_kind IN ('overview', 'requirements', 'architecture', 'decision', 'roadmap')
        AND scope_origin IS NOT NULL AND scope_origin = 'manual'
        AND scope_key IS NOT NULL AND char_length(scope_key) <= 200
        AND scope_key ~ '^[a-z0-9]+([./-][a-z0-9]+)*$'
        AND (action <> 'document:publish' OR scope_kind = 'architecture')
    )
), ADD CONSTRAINT mcp_service_grants_import_scope CHECK (
    action = 'import:apply' OR cardinality(publication_grant_ids) = 0
), ADD CONSTRAINT mcp_service_grants_project_action UNIQUE (project_id, id, action);

CREATE FUNCTION reject_mcp_import_scope_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
        IF NEW.publication_grant_ids IS DISTINCT FROM OLD.publication_grant_ids THEN
            RAISE EXCEPTION 'Service grant scope is immutable' USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END;
    $$;

CREATE TRIGGER mcp_service_grants_immutable_import_scope
    BEFORE UPDATE OF publication_grant_ids ON mcp_service_grants
    FOR EACH ROW EXECUTE FUNCTION reject_mcp_import_scope_change();

CREATE TABLE vault_import_signing_key (
    singleton boolean PRIMARY KEY CHECK (singleton),
    secret bytea NOT NULL CHECK (octet_length(secret) = 32)
);

INSERT INTO vault_import_signing_key VALUES (true, uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()));

CREATE TABLE vault_import_receipts (
    id uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects (id),
    applied_by_user_id uuid REFERENCES app_users (id),
    applied_by_grant_id uuid,
    grant_action text GENERATED ALWAYS AS ('import:apply'::text) STORED,
    applied_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    result jsonb NOT NULL,
    UNIQUE (project_id, id),
    FOREIGN KEY (project_id, applied_by_grant_id, grant_action) REFERENCES mcp_service_grants (project_id, id, action),
    CHECK ((applied_by_user_id IS NULL) <> (applied_by_grant_id IS NULL))
);

ALTER TABLE document_revisions
    DROP CONSTRAINT document_revisions_mcp_recorder_scope,
    DROP COLUMN recorded_by_grant_action,
    ADD COLUMN vault_import_id uuid;

ALTER TABLE document_revisions ADD COLUMN recorded_by_grant_action text GENERATED ALWAYS AS (
    CASE WHEN recorded_by_service_grant_id IS NOT NULL THEN
        CASE WHEN status = 'published' OR vault_import_id IS NOT NULL
            THEN 'document:publish' ELSE 'document:propose' END
    END
) STORED;

ALTER TABLE document_revisions
    ADD CONSTRAINT document_revisions_mcp_recorder_scope
        FOREIGN KEY (project_id, recorded_by_service_grant_id, recorded_by_grant_action, kind, origin, key)
        REFERENCES mcp_service_grants (project_id, id, action, scope_kind, scope_origin, scope_key),
    ADD CONSTRAINT document_revisions_vault_import
        FOREIGN KEY (project_id, vault_import_id) REFERENCES vault_import_receipts (project_id, id);
