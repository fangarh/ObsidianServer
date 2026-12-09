-- Historical authorship survives a change in project membership.
ALTER TABLE document_revisions
    ADD COLUMN author_user_id uuid REFERENCES app_users (id);

CREATE INDEX document_revisions_author_user_id
    ON document_revisions (author_user_id) WHERE author_user_id IS NOT NULL;
