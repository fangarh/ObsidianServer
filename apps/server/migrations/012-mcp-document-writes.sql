ALTER TABLE mcp_service_grants
    DROP CONSTRAINT mcp_service_grants_action_check,
    ADD COLUMN scope_kind text,
    ADD COLUMN scope_origin text,
    ADD COLUMN scope_key text COLLATE "C";

ALTER TABLE mcp_service_grants
    ADD CONSTRAINT mcp_service_grants_action_scope CHECK (
        (action = 'read' AND scope_kind IS NULL AND scope_origin IS NULL AND scope_key IS NULL)
        OR (
            action IN ('document:propose', 'document:publish')
            AND scope_kind IS NOT NULL AND scope_kind IN ('overview', 'requirements', 'architecture', 'decision', 'roadmap')
            AND scope_origin IS NOT NULL AND scope_origin = 'manual'
            AND scope_key IS NOT NULL AND char_length(scope_key) <= 200
            AND scope_key ~ '^[a-z0-9]+([./-][a-z0-9]+)*$'
            AND (action <> 'document:publish' OR scope_kind = 'architecture')
        )
    ),
    ADD CONSTRAINT mcp_service_grants_audit_scope
        UNIQUE (project_id, id, action, scope_kind, scope_origin, scope_key);

CREATE FUNCTION reject_mcp_grant_scope_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
        IF (NEW.id, NEW.project_id, NEW.action, NEW.scope_kind, NEW.scope_origin, NEW.scope_key, NEW.token_hash)
            IS DISTINCT FROM
            (OLD.id, OLD.project_id, OLD.action, OLD.scope_kind, OLD.scope_origin, OLD.scope_key, OLD.token_hash) THEN
            RAISE EXCEPTION 'Service grant scope is immutable' USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END;
    $$;

CREATE TRIGGER mcp_service_grants_immutable_scope
    BEFORE UPDATE OF id, project_id, action, scope_kind, scope_origin, scope_key, token_hash ON mcp_service_grants
    FOR EACH ROW EXECUTE FUNCTION reject_mcp_grant_scope_change();

ALTER TABLE document_revisions
    ALTER COLUMN recorded_by DROP NOT NULL,
    ADD COLUMN recorded_by_service_grant_id uuid,
    ADD COLUMN recorded_by_grant_action text GENERATED ALWAYS AS (
        CASE WHEN recorded_by_service_grant_id IS NOT NULL THEN
            CASE status WHEN 'proposed' THEN 'document:propose' ELSE 'document:publish' END
        END
    ) STORED,
    ADD COLUMN published_from_proposal_id uuid,
    ADD COLUMN published_from_status text GENERATED ALWAYS AS ('proposed'::text) STORED;

ALTER TABLE document_revisions
    ADD CONSTRAINT document_revisions_one_recorder
        CHECK ((recorded_by IS NULL) <> (recorded_by_service_grant_id IS NULL)),
    ADD CONSTRAINT document_revisions_mcp_proposal_link CHECK (
        (published_from_proposal_id IS NULL OR (status = 'published' AND published_from_proposal_id <> id))
        AND (status <> 'published' OR recorded_by_service_grant_id IS NULL OR published_from_proposal_id IS NOT NULL)
    ),
    ADD CONSTRAINT document_revisions_mcp_recorder_scope
        FOREIGN KEY (project_id, recorded_by_service_grant_id, recorded_by_grant_action, kind, origin, key)
        REFERENCES mcp_service_grants (project_id, id, action, scope_kind, scope_origin, scope_key),
    ADD CONSTRAINT document_revisions_mcp_proposal
        FOREIGN KEY (project_id, key, published_from_proposal_id, kind, published_from_status)
        REFERENCES document_revisions (project_id, key, id, kind, status);
