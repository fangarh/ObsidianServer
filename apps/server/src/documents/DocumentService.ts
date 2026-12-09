import { createHash } from "node:crypto";
import type { ProjectRole } from "@project-memory/contracts/access";
import type { ProjectId } from "@project-memory/contracts/ids";
import { RevisionId as RevisionIdSchema } from "@project-memory/contracts/knowledge";
import type { DocumentKey, DocumentRevision, DocumentWrite, DocumentWriteResult } from "@project-memory/contracts/knowledge";
import type { McpDocumentHead } from "@project-memory/contracts/memory-mcp";
import { publicationRole } from "@project-memory/contracts/vault-import";
import type { VaultImportPosition, VaultImportResult } from "@project-memory/contracts/vault-import";
import { DatabaseError } from "pg";
import type { PoolClient } from "pg";
import type { z } from "zod";
import { McpWriteError } from "../access/McpWriteError.ts";
import { ProjectAccessPolicy, ProjectError, projectNotFound } from "../access/ProjectAccessPolicy.ts";
import type { ProjectActor } from "../access/ProjectAccessPolicy.ts";
import type { ServiceWriteScope, WriteGrantAction } from "../access/ServiceGrantService.ts";
import { isServicePublicationTarget } from "./DocumentRepository.ts";
import type { DocumentRepository, PublishedMetadata, RevisionRecorder, RevisionStatus } from "./DocumentRepository.ts";
import { ProjectSearch } from "./ProjectSearch.ts";
import { MarkdownParser } from "./MarkdownParser.ts";

type RevisionId = DocumentRevision["id"];
export type WriteResult = z.infer<typeof DocumentWriteResult>;
export type DocumentReadAccess = { client: PoolClient; projectId: ProjectId };
export type DocumentProjectAccess = DocumentReadAccess & { userId: string; role: ProjectRole };
type WriteAddress = Pick<DocumentWrite, "projectId" | "key" | "expectedRevisionId">;
export type ProposeInput = WriteAddress & Pick<DocumentWrite, "kind" | "markdown"> & { authorUserId?: string };
export type PublishInput = WriteAddress & { proposalRevisionId: RevisionId };
export type WriteReceipt = { status: "accepted" | "unchanged"; revisionId: RevisionId; revisionStatus: RevisionStatus };
export type McpDocumentWriteAccess = { recheck: () => Promise<void>; importId?: string } & (
  ({ kind: "user" } & DocumentProjectAccess)
  | ({ kind: "service"; grantId: string; scope: ServiceWriteScope } & DocumentReadAccess)
);

function normalizedRevision(id: RevisionId | null): RevisionId | null {
  return id === null ? null : RevisionIdSchema.parse(id.toLowerCase());
}

function fingerprintOf(fields: unknown[]): Buffer {
  return createHash("sha256").update(JSON.stringify(fields)).digest();
}

function unverifiedSymbols(symbols: DocumentRevision["codeSymbols"]): DocumentRevision["codeSymbols"] {
  return symbols.map(({ symbol, source }) => ({ symbol, source, verification: { status: "unverified" } }));
}

const markdownParser = new MarkdownParser();

function retainedProvenance(base: DocumentRevision | undefined, markdown: string) {
  const entries = base?.generationProvenance;
  if (!base || !entries?.length) return;
  const retained = entries.filter(({ headingId }) => {
    const body = markdownParser.sectionBody(base.markdown, headingId);
    return body !== undefined && body === markdownParser.sectionBody(markdown, headingId);
  });
  return retained.length ? retained : undefined;
}

function writeReceipt(status: WriteReceipt["status"], revision: DocumentRevision, revisionStatus: RevisionStatus): WriteReceipt {
  return { status, revisionId: revision.id, revisionStatus };
}

function assertWriteAccess(access: McpDocumentWriteAccess, input: WriteAddress, action: WriteGrantAction) {
  if (access.projectId.toLowerCase() !== input.projectId.toLowerCase()) throw projectNotFound();
  if (access.kind === "user") {
    ProjectAccessPolicy.assertMaintainsProject(access.role);
  } else if (access.scope.action !== action || access.scope.key !== input.key) {
    throw new ProjectError(403, "Forbidden");
  }
}

function canUseBase(access: McpDocumentWriteAccess, base: PublishedMetadata | undefined): boolean {
  return access.kind === "user" || (
    base?.kind === access.scope.kind && base.origin === access.scope.origin &&
    (access.scope.action !== "document:publish" || isServicePublicationTarget(base))
  );
}

export function compareImport(
  current: DocumentRevision | undefined, position: Pick<VaultImportPosition, "kind" | "origin" | "purpose">, markdown: string,
): VaultImportPosition["comparison"] {
  if (!current) return "new";
  return current.kind === position.kind && current.origin === position.origin &&
    current.state.role === position.purpose && current.markdown === markdown ? "identical" : "different";
}

function revisionConflict(access: McpDocumentWriteAccess, current: PublishedMetadata | undefined): McpWriteError {
  return new McpWriteError("REVISION_CONFLICT", canUseBase(access, current) ? current?.id ?? null : null);
}

export function documentNotFound(): ProjectError {
  return new ProjectError(404, "Document not found");
}

export class DocumentService {
  readonly #repository: DocumentRepository;
  readonly #search = new ProjectSearch();

  constructor(repository: DocumentRepository) {
    this.#repository = repository;
  }

  withAccess<Result>(actor: ProjectActor, projectId: ProjectId, operation: (access: DocumentProjectAccess) => Promise<Result>) {
    return this.withReadSession(projectId, async () => actor, operation);
  }

  withReadSession<Result>(
    projectId: ProjectId, resolve: (client: PoolClient) => Promise<ProjectActor>,
    operation: (access: DocumentProjectAccess) => Promise<Result>,
  ) {
    return this.#repository.transaction(async (client) => {
      const exists = await this.#repository.lockProject(client, projectId);
      const { userId } = ProjectAccessPolicy.scopeFor(await resolve(client));
      const membership = exists ? await this.#repository.lockMemberRole(client, projectId, userId) : undefined;
      const role = ProjectAccessPolicy.assertProjectMember(membership);
      return operation({ client, projectId, userId, role });
    });
  }

  list({ client, projectId }: DocumentProjectAccess) {
    return this.#repository.listCurrent(client, projectId);
  }

  backfillSearch() {
    return this.#search.backfill(this.#repository);
  }

  search({ client, projectId }: DocumentReadAccess, query: string) {
    return this.#search.query(client, projectId, query);
  }

  async navigation(access: DocumentProjectAccess, key: DocumentKey, id?: RevisionId) {
    const revision = await this.get(access, key, id);
    return this.#search.navigation(access.client, revision);
  }

  get(access: DocumentProjectAccess, key: DocumentKey, id?: RevisionId) {
    return this.#readRevision(access, key, id, ProjectAccessPolicy.canMaintainProject(access.role));
  }

  getPublished(access: DocumentReadAccess, key: DocumentKey, id?: RevisionId) {
    return this.#readRevision(access, key, id, false);
  }

  async readHead({ client, projectId }: DocumentReadAccess, key: DocumentKey): Promise<McpDocumentHead> {
    const head = await this.#repository.readHead(client, projectId, key);
    if (head?.archived) return { state: "archived", currentRevisionId: null };
    if (head?.revisionId) return { state: "published", currentRevisionId: head.revisionId };
    return { state: "absent", currentRevisionId: null };
  }

  currentForImport({ client, projectId }: DocumentReadAccess, key: DocumentKey) {
    return this.#repository.getRevision(client, projectId, key, undefined, false);
  }

  async lockImportTarget(access: McpDocumentWriteAccess, position: VaultImportPosition, create: boolean) {
    assertWriteAccess(access, { ...position, projectId: access.projectId }, "document:publish");
    const { client, projectId } = access;
    const { key, kind, origin, purpose, expectedRevisionId } = position;
    const head = await this.#repository.lockHead(client, projectId, key, create && expectedRevisionId === null && access.kind === "user");
    if (access.kind === "service") {
      if (kind !== access.scope.kind || origin !== access.scope.origin || purpose !== "fact" || !expectedRevisionId ||
          !head?.revisionId || head.archived) throw new ProjectError(403, "Forbidden");
      const base = await this.#repository.getPublishedMetadata(client, projectId, key, expectedRevisionId);
      const current = head.revisionId === expectedRevisionId ? base :
        await this.#repository.getPublishedMetadata(client, projectId, key, head.revisionId);
      if (!canUseBase(access, base) || !canUseBase(access, current)) throw new ProjectError(403, "Forbidden");
    }
    return head;
  }

  async applyImport(
    access: McpDocumentWriteAccess & { importId: string }, position: VaultImportPosition, markdown: string,
    head: Awaited<ReturnType<DocumentRepository["lockHead"]>>,
  ): Promise<VaultImportResult> {
    const { client, projectId, importId } = access;
    const { path, key, expectedRevisionId, kind, origin, purpose, disposition } = position;
    if (!head || head.archived) return { path, key, outcome: "conflict", revisionId: null, conflict: true };
    const conflict = expectedRevisionId !== head.revisionId;
    const current = await this.currentForImport(access, key);
    if (!conflict && current && compareImport(current, position, markdown) === "identical") {
      return { path, key, outcome: "unchanged", revisionId: current.id, conflict };
    }

    const publish = !conflict && disposition === "publish";
    const status = publish && access.kind === "user" ? "published" : "proposed";
    const content = { markdown, sources: [{ type: "vault" as const, path }], codeSymbols: [] };
    const revision = await this.#saveRevision(client, {
      ...content, projectId, key, expectedRevisionId, kind, origin,
      state: { role: status === "published" ? purpose : "proposal", verification: "unverified" },
    }, status, JSON.stringify(content), fingerprintOf(["vault-import/v1", importId]), null, access);
    if (publish && access.kind === "service") {
      const receipt = await this.mcpPublish(access, { projectId, key, expectedRevisionId, proposalRevisionId: revision.id });
      return { path, key, outcome: "published", revisionId: receipt.revisionId, conflict };
    }
    return { path, key, outcome: status, revisionId: revision.id, conflict };
  }

  async #readRevision({ client, projectId }: DocumentReadAccess, key: DocumentKey, id: RevisionId | undefined, canReadProposals: boolean) {
    const revision = await this.#repository.getRevision(client, projectId, key, id, canReadProposals);
    if (!revision) throw documentNotFound();
    return revision;
  }

  async history({ client, projectId, role }: DocumentProjectAccess, key: DocumentKey) {
    const revisions = await this.#repository.listHistory(client, projectId, key, role === "maintainer");
    if (revisions.length === 0) throw documentNotFound();
    return revisions;
  }

  async write(
    { client, projectId, userId, role }: DocumentProjectAccess, key: DocumentKey,
    body: Omit<DocumentWrite, "projectId" | "key"> & {
      authorUserId?: string; generationProvenance?: DocumentRevision["generationProvenance"];
    }, status: RevisionStatus,
  ): Promise<WriteResult> {
    ProjectAccessPolicy.assertMaintainsProject(role);
    const { expectedRevisionId, kind, origin, state, markdown, sources, codeSymbols } = body;
    const expected = normalizedRevision(expectedRevisionId);
    const authorUserId = body.authorUserId?.toLowerCase() ?? null;
    const fingerprintFields = [kind, origin, state, JSON.stringify({
      markdown, sources, codeSymbols, generationProvenance: body.generationProvenance,
    })];
    // Keep the 005 fingerprint for requests without an explicit author.
    if (authorUserId !== null) fingerprintFields.push(authorUserId);
    const fingerprint = fingerprintOf(fingerprintFields);
    const head = await this.#repository.lockHead(client, projectId, key, expected === null);
    const currentRevisionId = head?.archived ? null : head?.revisionId ?? null;
    if (!head) return { status: "conflict", currentRevisionId };

    const retry = await this.#repository.findReplay(client, projectId, key, expected, status, fingerprint);
    if (retry) return { status: "unchanged", revision: retry };
    if (head.archived || expected !== currentRevisionId) return { status: "conflict", currentRevisionId };
    if (authorUserId !== null && !(await this.#repository.lockMemberRole(client, projectId, authorUserId))) {
      throw new ProjectError(422, "Author must be a project member");
    }

    const base = expected === null || body.generationProvenance !== undefined ? undefined
      : await this.#repository.getRevision(client, projectId, key, expected, false);
    const content = JSON.stringify({
      markdown, sources, codeSymbols, generationProvenance: body.generationProvenance ?? retainedProvenance(base, markdown),
    });
    const revision = await this.#saveRevision(
      client, { projectId, key, expectedRevisionId: expected, kind, origin, state, markdown, sources, codeSymbols },
      status, content, fingerprint, authorUserId, { kind: "user", userId },
    );
    return { status: "accepted", revision };
  }

  async writeRepositoryAnalysis(
    { client, projectId }: DocumentReadAccess, runId: string,
    body: Pick<DocumentWrite, "key" | "expectedRevisionId" | "kind" | "markdown" | "sources">, status: RevisionStatus,
  ): Promise<WriteResult> {
    const { key, expectedRevisionId } = body;
    const head = await this.#repository.lockHead(client, projectId, key, expectedRevisionId === null);
    const currentRevisionId = head?.archived ? null : head?.revisionId ?? null;
    if (!head || head.archived || expectedRevisionId !== currentRevisionId) return { status: "conflict", currentRevisionId };
    const content = { markdown: body.markdown, sources: body.sources, codeSymbols: [] };
    const state: DocumentRevision["state"] = status === "published"
      ? { role: "fact", verification: "verified" } : { role: "proposal", verification: "unverified" };
    const revision = await this.#saveRevision(client, { ...body, ...content, projectId, origin: "repository-analysis", state },
      status, JSON.stringify(content), fingerprintOf(["repository-analysis/v1", runId, content]), null, { kind: "ci", runId });
    return { status: "accepted", revision };
  }

  async mcpPropose(access: McpDocumentWriteAccess, input: ProposeInput): Promise<WriteReceipt> {
    assertWriteAccess(access, input, "document:propose");
    const { client, projectId } = access;
    const { key, kind, markdown } = input;
    if (!markdown.isWellFormed() || markdown.includes("\0") || (access.kind === "service" && input.authorUserId !== undefined)) {
      throw new McpWriteError("INVALID_ARGUMENT");
    }
    if (access.kind === "service" && access.scope.kind !== kind) throw new ProjectError(403, "Forbidden");

    const expected = normalizedRevision(input.expectedRevisionId);
    const authorUserId = input.authorUserId?.toLowerCase() ?? null;
    const subjectId = access.kind === "user" ? access.userId : access.grantId;
    const fingerprint = fingerprintOf(["mcp-propose/v1", access.kind, subjectId, kind, "manual", markdown, authorUserId]);
    const head = await this.#repository.lockHead(client, projectId, key, expected === null);
    await access.recheck();
    const retry = await this.#repository.findReplay(client, projectId, key, expected, "proposed", fingerprint);
    if (retry) {
      await this.#assertReplayBase(access, key, expected);
      return writeReceipt("unchanged", retry, "proposed");
    }

    const current = head?.revisionId && !head.archived
      ? await this.#repository.getPublishedMetadata(client, projectId, key, head.revisionId) : undefined;
    if (!head || head.archived || expected !== (current?.id ?? null)) throw revisionConflict(access, current);
    if (current && !canUseBase(access, current)) throw new ProjectError(403, "Forbidden");
    if (authorUserId !== null && !(await this.#repository.lockMemberRole(client, projectId, authorUserId))) {
      throw new ProjectError(422, "Author must be a project member");
    }

    const base = current && await this.#repository.getRevision(client, projectId, key, current.id, false);
    const content = {
      markdown, sources: base?.sources ?? [], codeSymbols: unverifiedSymbols(base?.codeSymbols ?? []),
      generationProvenance: retainedProvenance(base, markdown),
    };
    const revision = await this.#saveRevision(client, {
      ...content, projectId, key, expectedRevisionId: expected, kind, origin: "manual",
      state: { role: "proposal", verification: "unverified" },
    }, "proposed", JSON.stringify(content), fingerprint, authorUserId, access);
    return writeReceipt("accepted", revision, "proposed");
  }

  mcpPublish(access: McpDocumentWriteAccess, input: PublishInput): Promise<WriteReceipt> {
    return this.#publishProposal(access, input, false);
  }

  publishGenerated(access: DocumentProjectAccess, input: PublishInput): Promise<WriteReceipt> {
    return this.#publishProposal({ ...access, kind: "user", recheck: async () => {} }, input, true);
  }

  async #publishProposal(access: McpDocumentWriteAccess, input: PublishInput, generated: boolean): Promise<WriteReceipt> {
    assertWriteAccess(access, input, "document:publish");
    const { client, projectId } = access;
    const { key } = input;
    const expected = normalizedRevision(input.expectedRevisionId);
    const proposalId = RevisionIdSchema.parse(input.proposalRevisionId.toLowerCase());
    const head = await this.#repository.lockHead(client, projectId, key);
    await access.recheck();
    const proposal = await this.#repository.findProposal(client, projectId, key, proposalId,
      access.kind === "service" ? access.scope.kind : undefined, generated);
    if (!proposal || !head) throw documentNotFound();

    const fingerprint = fingerprintOf(["mcp-publish/v1", proposal.id]);
    const retry = await this.#repository.findReplay(client, projectId, key, expected, "published", fingerprint);
    if (retry) {
      await this.#assertReplayBase(access, key, expected);
      return writeReceipt("unchanged", retry, "published");
    }

    const current = head.revisionId && !head.archived
      ? await this.#repository.getPublishedMetadata(client, projectId, key, head.revisionId) : undefined;
    if (head.archived || expected !== (current?.id ?? null) || proposal.previousRevisionId !== expected) {
      throw revisionConflict(access, current);
    }
    if (!canUseBase(access, current)) throw new ProjectError(403, "Forbidden");

    const { kind, origin, markdown, sources, generationProvenance } = proposal;
    const role = publicationRole(kind);
    const content = {
      markdown, sources, generationProvenance,
      codeSymbols: generated ? proposal.codeSymbols : unverifiedSymbols(proposal.codeSymbols),
    };
    const revision = await this.#saveRevision(client, {
      ...content, projectId, key, expectedRevisionId: expected, kind, origin,
      state: { role, verification: "unverified" },
    }, "published", JSON.stringify(content), fingerprint, proposal.authorUserId ?? null, access, proposal.id);
    return writeReceipt("accepted", revision, "published");
  }

  async #assertReplayBase(access: McpDocumentWriteAccess, key: DocumentKey, expected: RevisionId | null) {
    if (access.kind !== "service" || expected === null) return;
    const base = await this.#repository.getPublishedMetadata(access.client, access.projectId, key, expected);
    if (!canUseBase(access, base)) throw new ProjectError(403, "Forbidden");
  }

  async #saveRevision(
    client: PoolClient, input: DocumentWrite, status: RevisionStatus, content: string, fingerprint: Buffer,
    authorUserId: string | null, recorder: RevisionRecorder, publishedFromProposalId?: RevisionId,
  ) {
    const revision = await this.#repository.appendRevision(
      client, input, status, content, fingerprint, authorUserId, recorder, publishedFromProposalId,
    );
    if (status === "published") {
      try {
        await this.#repository.publish(client, revision);
      } catch (error) {
        if (error instanceof DatabaseError && error.code === "23505" && error.constraint === "documents_one_current_overview") {
          throw new ProjectError(422, "Project already has a current overview");
        }
        throw error;
      }
      await this.#search.indexRevision(client, revision);
    }
    return revision;
  }

  async archive(
    access: DocumentProjectAccess, key: DocumentKey, expectedRevisionId: RevisionId | null,
  ): Promise<WriteResult> {
    const { client, projectId, role } = access;
    ProjectAccessPolicy.assertMaintainsProject(role);
    const head = await this.#repository.lockHead(client, projectId, key);
    if (!head?.revisionId) throw documentNotFound();
    if (expectedRevisionId?.toLowerCase() !== head.revisionId) {
      return { status: "conflict", currentRevisionId: head.archived ? null : head.revisionId };
    }

    const revision = await this.get(access, key, head.revisionId);
    if (head.archived) return { status: "unchanged", revision };
    await this.#repository.archive(client, projectId, key);
    await this.#search.remove(client, projectId, key);
    return { status: "accepted", revision };
  }
}
