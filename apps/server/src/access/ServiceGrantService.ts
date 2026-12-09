import { createHash, randomBytes } from "node:crypto";
import type { ProjectId } from "@project-memory/contracts/ids";
import type { DocumentKey, DocumentRevision } from "@project-memory/contracts/knowledge";
import type { Pool, PoolClient } from "pg";
import { inTransaction } from "../db/Pool.ts";
import { DocumentRepository, isServicePublicationTarget } from "../documents/DocumentRepository.ts";
import type { DocumentReadAccess } from "../documents/DocumentService.ts";
import { lockProjectForRead, lockProjectMemberRole } from "../projects/ProjectRepository.ts";
import { ProjectAccessPolicy, ProjectError, projectNotFound } from "./ProjectAccessPolicy.ts";
import type { ProjectActor } from "./ProjectAccessPolicy.ts";

export type WriteGrantAction = "document:propose" | "document:publish";
export type ServiceWriteScope = {
  action: WriteGrantAction;
  kind: DocumentRevision["kind"];
  origin: "manual";
  key: DocumentKey;
};
export type ServiceGrantScope =
  | { action: "read" | "import:preview" }
  | { action: "import:apply"; publicationGrantIds: string[] }
  | ServiceWriteScope;
export type ServiceActorResolver = (client: PoolClient) => Promise<ProjectActor>;

type ScopeRow = {
  action: ServiceGrantScope["action"];
  kind: ServiceWriteScope["kind"] | null;
  origin: ServiceWriteScope["origin"] | null;
  key: ServiceWriteScope["key"] | null;
  publicationGrantIds: string[];
};
type ServiceGrantRow = ScopeRow & {
  id: string;
  projectId: ProjectId;
  label: string;
  issuedByUserId: string;
  issuedAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  revokedByUserId: string | null;
};

type GrantCredential = { grantId: string; projectId: ProjectId };
export type ServiceGrantProof = Readonly<GrantCredential & { action: ServiceGrantScope["action"]; hash: Buffer }>;

const scopeFields = `action, scope_kind AS kind, scope_origin AS origin, scope_key AS key,
  publication_grant_ids AS "publicationGrantIds"`;

const grantFields = `
  id, project_id AS "projectId", ${scopeFields}, label, issued_by_user_id AS "issuedByUserId",
  issued_at AS "issuedAt", expires_at AS "expiresAt", revoked_at AS "revokedAt",
  revoked_by_user_id AS "revokedByUserId"
`;
const grantMissing = () => new ProjectError(404, "Service grant not found");

function grantScope({ action, kind, origin, key, publicationGrantIds }: ScopeRow): ServiceGrantScope {
  if (action === "read" || action === "import:preview") return { action };
  if (action === "import:apply") return { action, publicationGrantIds };
  if (!kind || origin !== "manual" || !key) throw new Error("Invalid stored service grant scope");
  return { action, kind, origin, key };
}

function publicGrant({ action, kind, origin, key, publicationGrantIds, ...metadata }: ServiceGrantRow) {
  return { ...metadata, ...grantScope({ action, kind, origin, key, publicationGrantIds }) };
}

export class ServiceGrantService {
  readonly #pool: Pool;
  readonly #documents: DocumentRepository;

  constructor(pool: Pool) {
    this.#pool = pool;
    this.#documents = new DocumentRepository(pool);
  }

  issue(resolve: ServiceActorResolver, projectId: ProjectId, label: string, expiresInSeconds: number, scope: ServiceGrantScope) {
    return this.#asMaintainer(resolve, projectId, async (client, actor) => {
      if (scope.action === "document:publish") {
        const head = await this.#documents.lockHead(client, projectId, scope.key);
        const target = head?.revisionId && !head.archived
          ? await this.#documents.getPublishedMetadata(client, projectId, scope.key, head.revisionId) : undefined;
        await resolve(client);
        if (!isServicePublicationTarget(target)) throw new ProjectError(422, "Publication key is not eligible");
      }

      const publicationIds = scope.action === "import:apply" ? scope.publicationGrantIds : [];
      if (publicationIds.length) {
        const publications = await this.#lockPublications(client, projectId, publicationIds);
        if (publications.length !== publicationIds.length ||
            new Set(publications.map(({ key }) => key)).size !== publications.length) {
          throw new ProjectError(422, "Invalid publication grants");
        }
        await resolve(client);
      }
      const token = `pmr_${randomBytes(32).toString("base64url")}`;
      const hash = createHash("sha256").update(token).digest();
      const writeScope = "key" in scope ? scope : undefined;
      const { rows: [grant] } = await client.query<ServiceGrantRow>(`
        INSERT INTO mcp_service_grants (
          project_id, action, label, token_hash, issued_by_user_id, issued_at, expires_at, scope_kind, scope_origin, scope_key,
          publication_grant_ids
        )
        VALUES ($1, $2, $3, $4, $5, statement_timestamp(), statement_timestamp() + $6::integer * interval '1 second', $7, $8, $9, $10)
        RETURNING ${grantFields}
      `, [projectId, scope.action, label, hash, actor.userId, expiresInSeconds,
        writeScope?.kind ?? null, writeScope?.origin ?? null, writeScope?.key ?? null, publicationIds,
      ]);
      return { grant: publicGrant(grant), token };
    });
  }

  list(resolve: ServiceActorResolver, projectId: ProjectId) {
    return this.#asMaintainer(resolve, projectId, async (client) => {
      const { rows: grants } = await client.query<ServiceGrantRow>(`
        SELECT ${grantFields} FROM mcp_service_grants
        WHERE project_id = $1 ORDER BY issued_at DESC, id DESC
      `, [projectId]);
      return { grants: grants.map(publicGrant) };
    });
  }

  revoke(resolve: ServiceActorResolver, projectId: ProjectId, grantId: string | undefined) {
    return this.#asMaintainer(resolve, projectId, async (client, actor) => {
      if (!grantId) throw grantMissing();
      const { rows: [grant] } = await client.query<Pick<ServiceGrantRow, "revokedAt">>(`
        SELECT revoked_at AS "revokedAt" FROM mcp_service_grants
        WHERE project_id = $1 AND id = $2 FOR NO KEY UPDATE
      `, [projectId, grantId]);
      await resolve(client);
      if (!grant) throw grantMissing();
      if (grant.revokedAt) return;
      await client.query(`
        UPDATE mcp_service_grants SET revoked_at = statement_timestamp(), revoked_by_user_id = $3
        WHERE project_id = $1 AND id = $2
      `, [projectId, grantId, actor.userId]);
    });
  }

  async authenticate(token: string): Promise<ServiceGrantProof | null> {
    if (!/^pmr_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const hash = createHash("sha256").update(token).digest();
    const { rows: [scope] } = await this.#pool.query<GrantCredential & Pick<ScopeRow, "action">>(`
      SELECT id AS "grantId", project_id AS "projectId", action FROM mcp_service_grants
      WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > statement_timestamp()
    `, [hash]);
    return scope ? { ...scope, hash } : null;
  }

  withRead<Result>(
    proof: ServiceGrantProof, requestedProjectId: ProjectId | undefined,
    operation: (access: DocumentReadAccess) => Promise<Result>,
  ) {
    return this.#withGrant(proof, requestedProjectId, (access, scope) => {
      if (scope.action !== "read") throw new ProjectError(403, "Forbidden");
      return operation(access);
    });
  }

  withWrite<Result>(
    proof: ServiceGrantProof, projectId: ProjectId, action: WriteGrantAction, key: DocumentKey,
    operation: (access: DocumentReadAccess, scope: ServiceWriteScope, recheck: () => Promise<void>) => Promise<Result>,
  ) {
    return this.#withGrant(proof, projectId, (access, scope) => {
      if (scope.action !== action || scope.key !== key) throw new ProjectError(403, "Forbidden");
      return operation(access, scope, async () => { await this.#lockGrant(access.client, proof); });
    });
  }

  currentAction(proof: ServiceGrantProof) {
    return this.#withGrant(proof, undefined, async (_access, scope) => scope.action);
  }

  withImportPreview<Result>(
    proof: ServiceGrantProof, projectId: ProjectId, operation: (access: DocumentReadAccess) => Promise<Result>,
  ) {
    return this.#withGrant(proof, projectId, async (access, scope) => {
      if (scope.action !== "import:preview") throw new ProjectError(403, "Forbidden");
      const result = await operation(access);
      await this.#lockGrant(access.client, proof);
      return result;
    });
  }

  withImportApply<Result>(
    proof: ServiceGrantProof, projectId: ProjectId,
    operation: (access: DocumentReadAccess, publications: () => Promise<(ServiceWriteScope & { id: string })[]>) => Promise<Result>,
  ) {
    return this.#withGrant(proof, projectId, (access, scope) => {
      if (scope.action !== "import:apply") throw new ProjectError(403, "Forbidden");
      return operation(access, async () => {
        await this.#lockGrant(access.client, proof);
        return this.#lockPublications(access.client, access.projectId, scope.publicationGrantIds);
      });
    });
  }

  async #lockPublications(client: PoolClient, projectId: ProjectId, ids: string[]) {
    const { rows } = await client.query<ServiceWriteScope & { id: string }>(`
      WITH locked_grants AS MATERIALIZED (
        SELECT id, ${scopeFields}, revoked_at, expires_at FROM mcp_service_grants
        WHERE project_id = $1 AND id = ANY($2::uuid[]) AND action = 'document:publish'
        ORDER BY id FOR SHARE
      )
      SELECT id, action, kind, origin, key FROM locked_grants
      WHERE revoked_at IS NULL AND expires_at > clock_timestamp()
    `, [projectId, ids]);
    return rows;
  }

  #withGrant<Result>(
    proof: ServiceGrantProof, requestedProjectId: ProjectId | undefined,
    operation: (access: DocumentReadAccess, scope: ServiceGrantScope) => Promise<Result>,
  ) {
    return inTransaction(this.#pool, async (client) => {
      const { projectId } = proof;
      if (!await lockProjectForRead(client, projectId)) throw new ProjectError(401, "Unauthorized");
      const scope = await this.#lockGrant(client, proof);
      if (requestedProjectId !== undefined && requestedProjectId.toLowerCase() !== projectId) throw projectNotFound();
      return operation({ client, projectId }, scope);
    });
  }

  async #lockGrant(client: PoolClient, { grantId, projectId, hash }: ServiceGrantProof) {
    // Test expiry after obtaining the row, including time spent waiting for a revoke.
    const { rows: [row] } = await client.query<ScopeRow>(`
      WITH locked_grant AS MATERIALIZED (
        SELECT ${scopeFields}, revoked_at, expires_at FROM mcp_service_grants
        WHERE id = $1 AND project_id = $2 AND token_hash = $3 FOR SHARE
      )
      SELECT action, kind, origin, key, "publicationGrantIds"
      FROM locked_grant WHERE revoked_at IS NULL AND expires_at > clock_timestamp()
    `, [grantId, projectId, hash]);
    if (!row) throw new ProjectError(401, "Unauthorized");
    return grantScope(row);
  }

  #asMaintainer<Result>(
    resolve: ServiceActorResolver, projectId: ProjectId, operation: (client: PoolClient, actor: ProjectActor) => Promise<Result>,
  ) {
    return inTransaction(this.#pool, async (client) => {
      const exists = await lockProjectForRead(client, projectId);
      const actor = await resolve(client);
      const role = exists ? await lockProjectMemberRole(client, projectId, actor.userId) : undefined;
      ProjectAccessPolicy.assertMaintainsProject(role);
      return operation(client, actor);
    });
  }
}
