ALTER TABLE section_generation_runs
    ADD COLUMN hermes_call_id uuid,
    ADD COLUMN hermes_completion_id text,
    ADD CONSTRAINT section_generation_hermes_receipt CHECK (
        hermes_completion_id IS NULL OR
        (hermes_call_id IS NOT NULL AND hermes_completion_id ~ '^chatcmpl-[a-zA-Z0-9_-]{1,80}$')
    );
