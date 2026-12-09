import { randomUUID } from "node:crypto";
import type { DocumentKey } from "@project-memory/contracts/knowledge";
import { ProjectAccessPolicy, ProjectError } from "../access/ProjectAccessPolicy.ts";
import { documentNotFound } from "../documents/DocumentService.ts";
import type { DocumentProjectAccess } from "../documents/DocumentService.ts";

type Section = { key: DocumentKey; title: string; archived: boolean; documentKeys: DocumentKey[] };

function sectionNotFound() {
  return new ProjectError(404, "Section not found");
}

async function lockSections({ client, projectId, role }: DocumentProjectAccess) {
  ProjectAccessPolicy.assertMaintainsProject(role);
  // Keep the membership read lock and serialize section changes without upgrading the project row lock.
  await client.query("SELECT pg_advisory_xact_lock(150241, hashtext($1::text))", [projectId]);
}

export const ProjectSections = {
  lockChanges: lockSections,

  async list({ client, projectId, role }: DocumentProjectAccess) {
    const canManage = ProjectAccessPolicy.canMaintainProject(role);
    const { rows: sections } = await client.query<Section>(`
      SELECT s.key, s.title, s.archived_at IS NOT NULL AS archived,
             COALESCE(array_agg(d.key ORDER BY d.key) FILTER (WHERE d.key IS NOT NULL), '{}') AS "documentKeys"
      FROM project_sections s
      LEFT JOIN document_section_bindings b ON b.project_id = s.project_id AND b.section_key = s.key
      LEFT JOIN documents d ON d.project_id = b.project_id AND d.key = b.document_key
        AND d.published_revision_id IS NOT NULL AND d.archived_at IS NULL
      WHERE s.project_id = $1 AND ($2 OR s.archived_at IS NULL)
      GROUP BY s.project_id, s.key
      ORDER BY s.position
    `, [projectId, canManage]);
    return { canManage, sections };
  },

  async create(access: DocumentProjectAccess, title: string) {
    await lockSections(access);
    const { client, projectId } = access;
    const key = randomUUID();
    await client.query(`
      INSERT INTO project_sections (project_id, key, title, position)
      SELECT $1, $2, $3, COALESCE(max(position) + 1, 0) FROM project_sections WHERE project_id = $1
    `, [projectId, key, title]);
    return { key };
  },

  async rename(access: DocumentProjectAccess, key: DocumentKey, title: string) {
    await lockSections(access);
    const { client, projectId } = access;
    const result = await client.query(`
      UPDATE project_sections SET title = $3 WHERE project_id = $1 AND key = $2 AND archived_at IS NULL
    `, [projectId, key, title]);
    if (!result.rowCount) throw sectionNotFound();
  },

  async reorder(access: DocumentProjectAccess, keys: DocumentKey[]) {
    await lockSections(access);
    const { client, projectId } = access;
    const { rows } = await client.query<{ key: DocumentKey; position: number }>(`
      SELECT key, position FROM project_sections WHERE project_id = $1 AND archived_at IS NULL ORDER BY position
    `, [projectId]);
    const current = new Set(rows.map(({ key }) => key));
    const requested = new Set(keys);
    if (requested.size !== keys.length || requested.size !== current.size || keys.some((key) => !current.has(key))) {
      throw new ProjectError(409, "Active sections changed");
    }

    await client.query(`
      UPDATE project_sections s SET position = slots.position
      FROM unnest($2::text[], $3::integer[]) AS slots(key, position)
      WHERE s.project_id = $1 AND s.key = slots.key
    `, [projectId, keys, rows.map(({ position }) => position)]);
  },

  async bind(access: DocumentProjectAccess, documentKey: DocumentKey, sectionKey: DocumentKey | null) {
    await lockSections(access);
    const { client, projectId } = access;
    if (sectionKey !== null) {
      const section = await client.query(`
        SELECT 1 FROM project_sections WHERE project_id = $1 AND key = $2 AND archived_at IS NULL
      `, [projectId, sectionKey]);
      if (!section.rowCount) throw sectionNotFound();
    }
    const document = await client.query(`
      SELECT 1 FROM documents
      WHERE project_id = $1 AND key = $2 AND published_revision_id IS NOT NULL AND archived_at IS NULL
      FOR SHARE
    `, [projectId, documentKey]);
    if (!document.rowCount) throw documentNotFound();

    if (sectionKey === null) {
      await client.query("DELETE FROM document_section_bindings WHERE project_id = $1 AND document_key = $2", [projectId, documentKey]);
    } else {
      await client.query(`
        INSERT INTO document_section_bindings (project_id, document_key, section_key)
        VALUES ($1, $2, $3) ON CONFLICT (project_id, document_key) DO UPDATE SET section_key = EXCLUDED.section_key
      `, [projectId, documentKey, sectionKey]);
    }
  },

  async archive(access: DocumentProjectAccess, key: DocumentKey) {
    await lockSections(access);
    const { client, projectId } = access;
    const result = await client.query(`
      UPDATE project_sections SET archived_at = COALESCE(archived_at, statement_timestamp())
      WHERE project_id = $1 AND key = $2
    `, [projectId, key]);
    if (!result.rowCount) throw sectionNotFound();
  },
};
