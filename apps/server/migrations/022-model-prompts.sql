ALTER TABLE prompts
    ADD COLUMN purpose text UNIQUE,
    ALTER COLUMN created_by DROP NOT NULL,
    ADD CONSTRAINT prompts_model_purpose CHECK (
        (purpose IS NULL AND created_by IS NOT NULL)
        OR (purpose IS NOT NULL AND project_id IS NULL AND kind = 'system' AND created_by IS NULL
            AND purpose IN ('repository-bootstrap-v1', 'repository-refresh-v1', 'repository-bootstrap',
                'repository-refresh', 'pr-review', 'section-generation'))
    );

ALTER TABLE prompt_versions
    ALTER COLUMN author_user_id DROP NOT NULL,
    ADD CONSTRAINT prompt_versions_seed_author CHECK (author_user_id IS NOT NULL OR number = 1),
    ADD CONSTRAINT prompt_versions_version_id UNIQUE (id);

ALTER TABLE prompt_activation_events
    ALTER COLUMN actor_user_id DROP NOT NULL,
    ADD CONSTRAINT prompt_activations_seed_actor CHECK (
        actor_user_id IS NOT NULL OR (state_version = 1 AND previous_version_id IS NULL)
    );

CREATE TRIGGER prompt_purpose_immutable BEFORE UPDATE OF purpose ON prompts
    FOR EACH ROW WHEN (OLD.purpose IS DISTINCT FROM NEW.purpose)
    EXECUTE FUNCTION reject_prompt_history_mutation();

ALTER TABLE ci_runs ADD COLUMN model_prompt_version_id uuid REFERENCES prompt_versions (id);
ALTER TABLE ci_pr_runs ADD COLUMN model_prompt_version_id uuid REFERENCES prompt_versions (id);
