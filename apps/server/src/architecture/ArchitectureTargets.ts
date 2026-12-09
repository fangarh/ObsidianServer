import type { ProjectId } from "@project-memory/contracts/ids";
import type { DocumentKey, DocumentRevision } from "@project-memory/contracts/knowledge";
import type { DocumentProjectAccess } from "../documents/DocumentService.ts";

type TargetAddress = { projectId: ProjectId; key: DocumentKey; revisionId?: DocumentRevision["id"] };
type TargetRow = Required<TargetAddress> & { requestId: string };

export function targetId({ projectId, key, revisionId }: TargetAddress): string {
  return `${projectId.toLowerCase()}:${key}:${revisionId?.toLowerCase() ?? ""}`;
}

export async function publishedArchitectureTargets({ client, userId }: DocumentProjectAccess, targets: Map<string, TargetAddress>) {
  if (!targets.size) return new Map<string, Required<TargetAddress>>();
  const wanted = Array.from(targets, ([requestId, target]) => ({ requestId, ...target }));
  // Each cross-project target needs its own membership, even when the map itself is visible.
  const { rows } = await client.query<TargetRow>(`
    SELECT t."requestId", d.project_id AS "projectId", d.key, r.id AS "revisionId"
    FROM jsonb_to_recordset($2::jsonb) AS t("requestId" text, "projectId" uuid, key text, "revisionId" uuid)
    JOIN project_memberships m ON (m.project_id, m.user_id) = (t."projectId", $1)
    JOIN documents d ON (d.project_id, d.key) = (m.project_id, t.key)
    JOIN document_revisions r ON (r.project_id, r.key, r.id) = (d.project_id, d.key, COALESCE(t."revisionId", d.published_revision_id))
    WHERE r.status = 'published' AND (t."revisionId" IS NOT NULL OR d.archived_at IS NULL)
  `, [userId, JSON.stringify(wanted)]);
  return new Map(rows.map(({ requestId, ...address }) => [requestId, address]));
}
