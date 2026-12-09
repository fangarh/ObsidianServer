CREATE TABLE projects (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (name <> ''),
    description text NOT NULL,
    status text NOT NULL CHECK (status = 'active'),
    repository_provider text NOT NULL CHECK (repository_provider IN ('github', 'gitlab')),
    repository_id text NOT NULL CHECK (repository_id <> ''),
    repository_name text NOT NULL CHECK (repository_name <> ''),
    repository_url text NOT NULL,
    default_branch text NOT NULL CHECK (default_branch <> ''),
    binding_version integer NOT NULL DEFAULT 1 CHECK (binding_version > 0),
    UNIQUE (repository_provider, repository_id)
);

CREATE TABLE project_memberships (
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES app_users (id),
    role text NOT NULL CHECK (role IN ('reader', 'commenter', 'maintainer')),
    PRIMARY KEY (project_id, user_id)
);

CREATE UNIQUE INDEX project_memberships_one_maintainer
    ON project_memberships (project_id) WHERE role = 'maintainer';
CREATE INDEX project_memberships_by_user ON project_memberships (user_id, project_id);
