ALTER TABLE document_revisions
    DROP CONSTRAINT document_revisions_kind_check,
    ADD CONSTRAINT document_revisions_kind_check
        CHECK (kind IN ('overview', 'requirements', 'architecture', 'decision', 'roadmap', 'documentation'));

ALTER TABLE mcp_service_grants
    DROP CONSTRAINT mcp_service_grants_action_scope,
    ADD CONSTRAINT mcp_service_grants_action_scope CHECK (
        (action IN ('read', 'import:preview', 'import:apply')
            AND scope_kind IS NULL AND scope_origin IS NULL AND scope_key IS NULL)
        OR (
            action IN ('document:propose', 'document:publish')
            AND scope_kind IS NOT NULL AND scope_kind IN ('overview', 'requirements', 'architecture', 'decision', 'roadmap', 'documentation')
            AND scope_origin IS NOT NULL AND scope_origin = 'manual'
            AND scope_key IS NOT NULL AND char_length(scope_key) <= 200
            AND scope_key ~ '^[a-z0-9]+([./-][a-z0-9]+)*$'
            AND (action <> 'document:publish' OR scope_kind = 'architecture')
        )
    );
