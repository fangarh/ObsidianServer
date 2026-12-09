CREATE TABLE project_membership_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES app_users (id),
    actor_user_id uuid NOT NULL REFERENCES app_users (id),
    previous_role text CHECK (previous_role IN ('reader', 'commenter', 'maintainer')),
    role text CHECK (role IN ('reader', 'commenter', 'maintainer')),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (previous_role IS DISTINCT FROM role)
);

CREATE INDEX project_membership_events_by_project
    ON project_membership_events (project_id, id DESC);
