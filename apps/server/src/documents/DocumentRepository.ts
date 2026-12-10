import type { ProjectRole } from "@project-memory/contracts/access";
import type { ProjectId } from "@project-memory/contracts/ids";
import { DocumentRevision } from "@project-memory/contracts/knowledge";
import type { DocumentKey, DocumentWrite } from "@project-memory/contracts/knowledge";
import type { Pool, PoolClient } from "pg";
import { inTransaction } from "../db/Pool.ts";
import { lockProjectForRead, lockProjectMemberRole } from "../projects/ProjectRepository.ts";

type RevisionId = DocumentRevision["id"];
export type RevisionStatus = "published" | "proposed";
type DocumentContent = Pick<DocumentRevision, "markdown" | "sources" | "codeSymbols" | "generationProvenance">;
type RevisionSummary = Pick<DocumentRevision, "id" | "previousRevisionId" | "kind" | "origin" | "state"> & {
  status: RevisionStatus;
  createdAt: Date;
  authorUserId: string | null;
  recordedByUserId?: string;
};
type SummaryRow = Omit<RevisionSummary, "recordedByUserId"> & { recordedByUserId: string | null };
type RevisionRow = SummaryRow & { projectId: ProjectId; key: DocumentKey; content: DocumentContent };
export type PublishedHead = { revisionId: RevisionId | null; archived: boolean };
export type PublishedMetadata = Pick<DocumentRevision, "id" | "kind" | "origin"> & { role: DocumentRevision["state"]["role"] };
export type RevisionRecorder = ({ kind: "user"; userId: string } | { kind: "service"; grantId: string } |
  { kind: "ci"; runId: string }) & {
  importId?: string;
};
type CurrentDocument = { key: DocumentKey; kind: DocumentRevision["kind"]; currentRevisionId: RevisionId };

const summaryColumns = `
  r.id, r.previous_revision_id AS "previousRevisionId", r.kind, r.origin, r.status, r.created_at AS "createdAt",
  json_build_object('role', r.role, 'verification', r.verification) AS state,
  r.author_user_id AS "authorUserId", r.recorded_by AS "recordedByUserId"
`;
const revisionColumns = `r.project_id AS "projectId", r.key, ${summaryColumns}, r.content`;

export function isServicePublicationTarget(revision: PublishedMetadata | undefined): boolean {
  return revision?.kind === "architecture" && revision.origin === "manual" && revision.role === "fact";
}

function withRecorder<T extends { recordedByUserId: string | null }>({ recordedByUserId, ...row }: T) {
  return { ...row, ...(recordedByUserId === null ? {} : { recordedByUserId }) };
}

function parseRevision({ content, status: _status, createdAt: _createdAt, ...metadata }: RevisionRow): DocumentRevision {
  return DocumentRevision.parse({ ...content, ...withRecorder(metadata) });
}

export class DocumentRepository {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  transaction<Result>(operation: (client: PoolClient) => Promise<Result>): Promise<Result> {
    return inTransaction(this.#pool, operation);
  }

  lockProject(client: PoolClient, projectId: ProjectId): Promise<boolean> {
    return lockProjectForRead(client, projectId);
  }

  lockMemberRole(client: PoolClient, projectId: ProjectId, userId: string): Promise<ProjectRole | undefined> {
    return lockProjectMemberRole(client, projectId, userId);
  }

  async listCurrent(client: PoolClient, projectId: ProjectId, limit?: number): Promise<CurrentDocument[]> {
    const { rows } = await client.query<CurrentDocument>(`
      SELECT key, published_kind AS kind, published_revision_id AS "currentRevisionId"
      FROM documents WHERE project_id = $1 AND published_revision_id IS NOT NULL AND archived_at IS NULL
      ORDER BY key LIMIT $2
    `, [projectId, limit ?? null]);
    return rows;
  }

  async getRevision(
    client: PoolClient, projectId: ProjectId, key: DocumentKey, id: RevisionId | undefined, canReadProposals: boolean,
  ): Promise<DocumentRevision | undefined> {
    const { rows: [row] } = await client.query<RevisionRow>(`
      SELECT ${revisionColumns}
      FROM documents d JOIN document_revisions r
        ON (r.project_id, r.key, r.id) = (d.project_id, d.key, COALESCE($3::uuid, d.published_revision_id))
      WHERE d.project_id = $1 AND d.key = $2 AND ($3 IS NOT NULL OR d.archived_at IS NULL)
        AND (r.status = 'published' OR $4)
    `, [projectId, key, id ?? null, canReadProposals]);
    return row && parseRevision(row);
  }

  async listHistory(
    client: PoolClient, projectId: ProjectId, key: DocumentKey, canReadProposals: boolean,
  ): Promise<RevisionSummary[]> {
    const { rows } = await client.query<SummaryRow>(`
      SELECT ${summaryColumns} FROM document_revisions r
      WHERE r.project_id = $1 AND r.key = $2 AND (r.status = 'published' OR $3)
      ORDER BY r.created_at DESC, r.id DESC
    `, [projectId, key, canReadProposals]);
    return rows.map(withRecorder);
  }

  async getPublishedMetadata(client: PoolClient, projectId: ProjectId, key: DocumentKey, id: RevisionId) {
    const { rows: [revision] } = await client.query<PublishedMetadata>(`
      SELECT id, kind, origin, role FROM document_revisions
      WHERE project_id = $1 AND key = $2 AND id = $3 AND status = 'published'
    `, [projectId, key, id]);
    return revision;
  }

  async findProposal(
    client: PoolClient, projectId: ProjectId, key: DocumentKey, id: RevisionId,
    serviceKind?: DocumentRevision["kind"], generated = false,
  ): Promise<DocumentRevision | undefined> {
    const { rows: [row] } = await client.query<RevisionRow>(`
      SELECT ${revisionColumns} FROM document_revisions r
      WHERE r.project_id = $1 AND r.key = $2 AND r.id = $3 AND r.status = 'proposed'
        AND ($5::boolean OR r.origin = 'manual'
          OR ($4::text IS NULL AND ((r.origin = 'vault-import' AND r.vault_import_id IS NOT NULL)
            OR (r.origin = 'repository-analysis' AND r.recorded_by_ci_run_id IS NOT NULL))))
        AND ($4::text IS NULL OR (r.kind = $4 AND r.role = 'proposal'))
        AND $5::boolean = EXISTS (
          SELECT 1 FROM section_generation_runs g
          WHERE (g.project_id, g.document_key, g.proposal_revision_id) = (r.project_id, r.key, r.id)
        )
    `, [projectId, key, id, serviceKind ?? null, generated]);
    return row && parseRevision(row);
  }

  async lockHead(
    client: PoolClient, projectId: ProjectId, key: DocumentKey, create = false,
  ): Promise<PublishedHead | undefined> {
    if (create) {
      await client.query(`
        INSERT INTO documents (project_id, key) VALUES ($1, $2)
        ON CONFLICT (project_id, key) DO NOTHING
      `, [projectId, key]);
    }

    return this.#findHead(client, projectId, key, true);
  }

  readHead(client: PoolClient, projectId: ProjectId, key: DocumentKey) {
    return this.#findHead(client, projectId, key, false);
  }

  async #findHead(client: PoolClient, projectId: ProjectId, key: DocumentKey, lock: boolean) {
    const { rows: [head] } = await client.query<PublishedHead>(`
      SELECT published_revision_id AS "revisionId", archived_at IS NOT NULL AS archived
      FROM documents WHERE project_id = $1 AND key = $2 ${lock ? "FOR NO KEY UPDATE" : ""}
    `, [projectId, key]);
    return head;
  }

  async findReplay(
    client: PoolClient, projectId: ProjectId, key: DocumentKey, expected: RevisionId | null,
    status: RevisionStatus, fingerprint: Buffer,
  ): Promise<DocumentRevision | undefined> {
    const previous = expected === null ? "r.previous_revision_id IS NULL" : "r.previous_revision_id = $5";
    const { rows: [row] } = await client.query<RevisionRow>(`
      SELECT ${revisionColumns} FROM document_revisions r
      WHERE r.project_id = $1 AND r.key = $2 AND r.status = $3 AND r.fingerprint = $4 AND ${previous}
    `, expected === null ? [projectId, key, status, fingerprint] : [projectId, key, status, fingerprint, expected]);
    return row && parseRevision(row);
  }

  async appendRevision(
    client: PoolClient, input: DocumentWrite, status: RevisionStatus, content: string, fingerprint: Buffer,
    authorUserId: string | null, recorder: RevisionRecorder, publishedFromProposalId?: RevisionId,
  ): Promise<DocumentRevision> {
    const mcpAttribution = recorder.kind === "service" || publishedFromProposalId !== undefined;
    const columns = [
      "project_id", "key", "previous_revision_id", "status", "kind", "origin", "role", "verification",
      "content", "fingerprint", "author_user_id", "recorded_by",
    ];
    const values: unknown[] = [
      input.projectId, input.key, input.expectedRevisionId, status, input.kind, input.origin,
      input.state.role, input.state.verification, content, fingerprint, authorUserId,
      recorder.kind === "user" ? recorder.userId : null,
    ];
    if (mcpAttribution) {
      columns.push("recorded_by_service_grant_id", "published_from_proposal_id");
      values.push(recorder.kind === "service" ? recorder.grantId : null, publishedFromProposalId ?? null);
    }
    if (recorder.importId !== undefined) {
      columns.push("vault_import_id");
      values.push(recorder.importId);
    }
    if (recorder.kind === "ci") {
      columns.push("recorded_by_ci_run_id");
      values.push(recorder.runId);
    }
    const { rows: [row] } = await client.query<RevisionRow>(`
      INSERT INTO document_revisions AS r (${columns.join(", ")})
      VALUES (${values.map((_, index) => `$${index + 1}`).join(", ")})
      RETURNING ${revisionColumns}
    `, values);
    return parseRevision(row);
  }

  async publish(client: PoolClient, { projectId, key, id, kind }: DocumentRevision): Promise<void> {
    await client.query(`
      UPDATE documents SET published_revision_id = $3, published_kind = $4 WHERE project_id = $1 AND key = $2
    `, [projectId, key, id, kind]);
  }

  async archive(client: PoolClient, projectId: ProjectId, key: DocumentKey): Promise<void> {
    await client.query(`
      UPDATE documents SET archived_at = statement_timestamp() WHERE project_id = $1 AND key = $2
    `, [projectId, key]);
  }
}
