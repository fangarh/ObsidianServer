CREATE TABLE project_sections (
    project_id uuid NOT NULL REFERENCES projects (id),
    key text COLLATE "C" NOT NULL
        CHECK (char_length(key) <= 200 AND key ~ '^[a-z0-9]+([./-][a-z0-9]+)*$'),
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120 AND btrim(title) <> ''),
    position integer NOT NULL CHECK (position >= 0),
    archived_at timestamptz,
    PRIMARY KEY (project_id, key),
    UNIQUE (project_id, position) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE document_section_bindings (
    project_id uuid NOT NULL,
    document_key text COLLATE "C" NOT NULL,
    section_key text COLLATE "C" NOT NULL,
    PRIMARY KEY (project_id, document_key),
    FOREIGN KEY (project_id, document_key) REFERENCES documents (project_id, key) ON DELETE CASCADE,
    FOREIGN KEY (project_id, section_key) REFERENCES project_sections (project_id, key)
);

CREATE INDEX document_section_bindings_section ON document_section_bindings (project_id, section_key);

CREATE FUNCTION install_standard_project_sections(target_project_id uuid) RETURNS void
    LANGUAGE sql
    AS $$
        INSERT INTO project_sections (project_id, key, title, position)
        VALUES (target_project_id, 'documentation', 'Документация', 0),
               (target_project_id, 'description', 'Описание', 1),
               (target_project_id, 'architecture', 'Архитектура', 2)
        ON CONFLICT (project_id, key) DO NOTHING;
    $$;

CREATE FUNCTION standard_document_section(published_kind text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT
    AS $$
        SELECT CASE published_kind
            WHEN 'overview' THEN 'description'
            WHEN 'architecture' THEN 'architecture'
            ELSE 'documentation'
        END;
    $$;

SELECT install_standard_project_sections(id) FROM projects;

INSERT INTO document_section_bindings (project_id, document_key, section_key)
    SELECT project_id, key, standard_document_section(published_kind) FROM documents
    WHERE published_revision_id IS NOT NULL AND archived_at IS NULL;

CREATE FUNCTION install_sections_for_new_project() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
        PERFORM install_standard_project_sections(NEW.id);
        RETURN NEW;
    END;
    $$;

CREATE TRIGGER projects_install_sections
    AFTER INSERT ON projects
    FOR EACH ROW EXECUTE FUNCTION install_sections_for_new_project();

CREATE FUNCTION bind_first_publication_to_section() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
        INSERT INTO document_section_bindings (project_id, document_key, section_key)
        VALUES (NEW.project_id, NEW.key, standard_document_section(NEW.published_kind))
        ON CONFLICT (project_id, document_key) DO NOTHING;
        RETURN NEW;
    END;
    $$;

CREATE TRIGGER documents_bind_first_publication
    AFTER UPDATE OF published_revision_id ON documents
    FOR EACH ROW
    WHEN (OLD.published_revision_id IS NULL AND NEW.published_revision_id IS NOT NULL)
    EXECUTE FUNCTION bind_first_publication_to_section();
