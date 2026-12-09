ALTER TABLE projects
    DROP CONSTRAINT projects_repository_provider_check,
    ADD CONSTRAINT projects_repository_provider_check CHECK (repository_provider IN ('github', 'gitlab', 'gitea'));
