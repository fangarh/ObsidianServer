import type { ProjectId } from "@project-memory/contracts/ids";
import { DocumentCommentThread } from "@project-memory/contracts/knowledge";
import type { DocumentCommentCreate, DocumentKey, DocumentRevision } from "@project-memory/contracts/knowledge";
import type { PoolClient } from "pg";
import type { DocumentProjectAccess, DocumentReadAccess } from "../documents/DocumentService.ts";

type RevisionId = DocumentRevision["id"];
type DocumentKind = DocumentRevision["kind"];
type CommentFields = {
  id: string;
  projectId: ProjectId;
  key: DocumentKey;
  revisionId: RevisionId;
  sectionId: string | null;
  quote: string | null;
  body: string;
  authorUserId: string;
  createdAt: Date;
};
type StoredEvent = { version: number; actorUserId: string; createdAt: string; action: string; resolvedInRevisionId: string | null };
type CommentRow = CommentFields & { history: StoredEvent[] };

const fields = `c.id, c.project_id AS "projectId", c.key, c.revision_id AS "revisionId", c.section_id AS "sectionId",
  c.quote, c.body, c.author_user_id AS "authorUserId", c.created_at AS "createdAt"`;
const withHistory = `${fields}, COALESCE((
  SELECT json_agg(json_build_object('version', e.version, 'action', e.action, 'actorUserId', e.actor_user_id,
    'createdAt', e.created_at, 'resolvedInRevisionId', e.resolved_in_revision_id) ORDER BY e.version)
  FROM document_comment_events e WHERE (e.project_id, e.key, e.comment_id) = (c.project_id, c.key, c.id)
), '[]'::json) AS history`;

function snapshot({ projectId, key, revisionId, sectionId, quote, createdAt, history, ...remaining }: CommentRow): DocumentCommentThread {
  const events = history.map(({ resolvedInRevisionId, createdAt, ...event }) => ({
    ...event, createdAt: new Date(createdAt).toISOString(), ...(resolvedInRevisionId ? { resolvedInRevisionId } : {}),
  }));
  const latest = events.at(-1);
  return DocumentCommentThread.parse({
    ...remaining, createdAt: createdAt.toISOString(), history: events, version: latest?.version ?? 0,
    anchor: { projectId, key, revisionId, ...(sectionId ? { section: { id: sectionId, quote } } : {}) },
    ...(latest?.action === "resolved"
      ? { status: "resolved", resolvedInRevisionId: latest.resolvedInRevisionId }
      : { status: "open" }),
  });
}

export class CommentRepository {
  async hasPublishedRevision({ client, projectId }: DocumentReadAccess, key: DocumentKey, revisionId?: RevisionId): Promise<boolean> {
    const { rows: [{ found }] } = await client.query<{ found: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM document_revisions WHERE project_id = $1 AND key = $2 AND status = 'published'
        AND ($3::uuid IS NULL OR id = $3)) AS found
    `, [projectId, key, revisionId ?? null]);
    return found;
  }

  async listByDocument({ client, projectId }: DocumentReadAccess, key: DocumentKey, revisionId?: RevisionId): Promise<DocumentCommentThread[]> {
    const { rows } = await client.query<CommentRow>(`
      SELECT ${withHistory} FROM document_comments c
      WHERE c.project_id = $1 AND c.key = $2 AND ($3::uuid IS NULL OR c.revision_id = $3)
      ORDER BY c.created_at DESC, c.id DESC
    `, [projectId, key, revisionId ?? null]);
    return rows.map(snapshot);
  }

  async get({ client, projectId }: DocumentProjectAccess, key: DocumentKey, id: string): Promise<DocumentCommentThread | undefined> {
    const { rows: [row] } = await client.query<CommentRow>(`
      SELECT ${withHistory} FROM document_comments c WHERE (c.project_id, c.key, c.id) = ($1, $2, $3)
    `, [projectId, key, id]);
    return row && snapshot(row);
  }

  async add(
    { client, projectId, userId }: DocumentProjectAccess, revision: DocumentRevision,
    { body, section }: DocumentCommentCreate,
  ): Promise<DocumentCommentThread> {
    const { rows: [row] } = await client.query<CommentFields>(`
      INSERT INTO document_comments AS c (project_id, key, revision_id, revision_kind, section_id, quote, body, author_user_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${fields}
    `, [projectId, revision.key, revision.id, revision.kind, section?.id ?? null, section?.quote ?? null, body, userId]);
    return snapshot({ ...row, history: [] });
  }

  async lock({ client, projectId }: DocumentProjectAccess, key: DocumentKey, id: string): Promise<boolean> {
    // Read the event history in a subsequent statement so it includes any transition that committed while waiting.
    const { rowCount } = await client.query(`
      SELECT id FROM document_comments WHERE (project_id, key, id) = ($1, $2, $3) FOR NO KEY UPDATE
    `, [projectId, key, id]);
    return rowCount === 1;
  }

  async laterPublishedKind(
    { client, projectId }: DocumentProjectAccess, key: DocumentKey, original: RevisionId, correction: RevisionId,
  ): Promise<DocumentKind | undefined> {
    const { rows: [found] } = await client.query<{ kind: DocumentKind }>(`
      WITH RECURSIVE ancestry AS (
        SELECT id, previous_revision_id, kind FROM document_revisions
        WHERE (project_id, key, id) = ($1, $2, $3) AND status = 'published' AND id <> $4
        UNION
        SELECT r.id, r.previous_revision_id, r.kind
        FROM document_revisions r JOIN ancestry a ON r.id = a.previous_revision_id
        WHERE r.project_id = $1 AND r.key = $2 AND r.status = 'published' AND a.id <> $4
      )
      SELECT kind FROM ancestry WHERE id = $3 AND EXISTS (SELECT 1 FROM ancestry WHERE id = $4)
    `, [projectId, key, correction, original]);
    return found?.kind;
  }

  async transition(
    { client, projectId, userId }: DocumentProjectAccess, comment: DocumentCommentThread,
    correction?: { id: RevisionId; kind: DocumentKind },
  ): Promise<void> {
    await client.query(`
      INSERT INTO document_comment_events
        (project_id, key, comment_id, version, actor_user_id, action, resolved_in_revision_id, resolved_in_kind)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [projectId, comment.anchor.key, comment.id, comment.version + 1, userId, correction ? "resolved" : "reopened",
      correction?.id ?? null, correction?.kind ?? null]);
  }
}
