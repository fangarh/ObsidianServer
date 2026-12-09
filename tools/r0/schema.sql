CREATE TABLE projects (
  id uuid PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE repository_bindings (
  project_id uuid PRIMARY KEY REFERENCES projects(id),
  provider text NOT NULL,
  repository_id text NOT NULL,
  name text NOT NULL,
  url text NOT NULL,
  default_branch text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  UNIQUE (provider, repository_id)
);

CREATE TABLE documents (
  project_id uuid NOT NULL REFERENCES projects(id),
  key text NOT NULL,
  current_revision_id uuid,
  PRIMARY KEY (project_id, key)
);

CREATE TABLE revisions (
  project_id uuid NOT NULL,
  key text NOT NULL,
  id uuid NOT NULL,
  previous_revision_id uuid,
  fingerprint text NOT NULL,
  content jsonb NOT NULL,
  PRIMARY KEY (project_id, key, id),
  UNIQUE NULLS NOT DISTINCT (project_id, key, previous_revision_id, fingerprint),
  FOREIGN KEY (project_id, key) REFERENCES documents(project_id, key),
  FOREIGN KEY (project_id, key, previous_revision_id) REFERENCES revisions(project_id, key, id)
);

ALTER TABLE documents ADD FOREIGN KEY (project_id, key, current_revision_id)
  REFERENCES revisions(project_id, key, id);

CREATE TABLE comments (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  key text NOT NULL,
  revision_id uuid NOT NULL,
  section jsonb,
  body text NOT NULL,
  FOREIGN KEY (project_id, key, revision_id) REFERENCES revisions(project_id, key, id)
);
