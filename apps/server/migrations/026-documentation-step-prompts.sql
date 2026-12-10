ALTER TABLE prompts
    DROP CONSTRAINT prompts_model_purpose,
    ADD CONSTRAINT prompts_model_purpose CHECK (
        (purpose IS NULL AND created_by IS NOT NULL)
        OR (purpose IS NOT NULL AND project_id IS NULL AND kind = 'system' AND created_by IS NULL
            AND purpose IN ('repository-bootstrap-v1', 'repository-refresh-v1', 'repository-bootstrap',
                'repository-refresh', 'pr-review', 'section-generation', 'documentation-workflows',
                'documentation-integrations', 'documentation-workflows-steps', 'documentation-integrations-steps'))
    );
