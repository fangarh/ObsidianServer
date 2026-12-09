import type { ProjectId } from "@project-memory/contracts/ids";
import type { DocumentCommentThread, DocumentKey, DocumentRevision } from "@project-memory/contracts/knowledge";
import type { McpDocumentHead } from "@project-memory/contracts/memory-mcp";
import type { VaultImportApply, VaultImportPreview, VaultImportResult, VaultImportReview } from "@project-memory/contracts/vault-import";
import type { FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import type { CommentService } from "../comments/CommentService.ts";
import type { DocumentService, McpDocumentWriteAccess, ProposeInput, PublishInput, WriteReceipt } from "../documents/DocumentService.ts";
import { ProjectImportService } from "../imports/ProjectImportService.ts";
import type { ProjectSummary } from "../projects/Project.ts";
import type { ProjectService } from "../projects/ProjectService.ts";
import { countSessionCookies } from "./Identity.ts";
import { ProjectError } from "./ProjectAccessPolicy.ts";
import type { ProjectActor } from "./ProjectAccessPolicy.ts";
import type { ServiceGrantScope, ServiceGrantService } from "./ServiceGrantService.ts";

export type { ProposeInput, PublishInput, WriteReceipt } from "../documents/DocumentService.ts";

export type McpReadPrincipal =
  | { kind: "user"; userId: string }
  | { kind: "service"; grantId: string; projectId: ProjectId; action: ServiceGrantScope["action"] };

export type WriteToolName = "document_propose" | "document_publish";
type AdditionalToolName = WriteToolName | "import_preview" | "import_apply";
export type ProjectListInput = { q?: string };
export type SearchInput = { projectId: ProjectId; q: string };
export type ReadInput = { projectId: ProjectId; key: DocumentKey; revisionId?: DocumentRevision["id"] };
export type SearchResult = {
  key: DocumentKey;
  kind: DocumentRevision["kind"];
  revisionId: DocumentRevision["id"];
  title: string;
  snippet: string;
  match: "text" | "identifier";
};

export interface McpReadContext {
  readonly principal: McpReadPrincipal;
  projectList(input: ProjectListInput): Promise<{ projects: ProjectSummary[] }>;
  documentSearch(input: SearchInput): Promise<{ total: number; results: SearchResult[] }>;
  documentRead(input: ReadInput): Promise<DocumentRevision>;
  documentHead(input: Pick<ReadInput, "projectId" | "key">): Promise<McpDocumentHead>;
  commentList(input: ReadInput): Promise<{ comments: DocumentCommentThread[] }>;
  listWriteTools(): Promise<AdditionalToolName[]>;
  propose(input: ProposeInput): Promise<WriteReceipt>;
  publish(input: PublishInput): Promise<WriteReceipt>;
  previewImport(input: VaultImportPreview): Promise<VaultImportReview>;
  applyImport(input: VaultImportApply): Promise<{ items: VaultImportResult[] }>;
}

export interface McpReadAccess {
  authenticate(request: FastifyRequest): Promise<McpReadContext | null>;
}

type Options = {
  documents: DocumentService;
  comments: CommentService;
  projects: ProjectService;
  grants: ServiceGrantService;
  resolveSession: (request: FastifyRequest, client?: PoolClient) => Promise<ProjectActor | null>;
  origin: string;
};

export function createMcpReadAccess({ documents, comments, projects, grants, resolveSession, origin }: Options): McpReadAccess {
  const imports = new ProjectImportService(documents);
  return {
    async authenticate(request) {
      const { authorization, origin: suppliedOrigin } = request.headers;
      const sessionCookies = countSessionCookies(request);
      const hasSession = sessionCookies > 0;
      if (sessionCookies > 1 || (hasSession && authorization !== undefined) ||
          (request.raw.headersDistinct?.authorization?.length ?? 0) > 1) return null;
      if ((hasSession || suppliedOrigin !== undefined) && suppliedOrigin !== origin) {
        throw new ProjectError(403, "Forbidden");
      }

      if (hasSession) {
        const actor = await resolveSession(request);
        if (!actor) return null;
        const { userId } = actor;
        async function resolve(client: PoolClient) {
          const current = await resolveSession(request, client);
          if (!current || current.userId !== userId) throw new ProjectError(401, "Unauthorized");
          return current;
        }

        function write(projectId: ProjectId, operation: (access: McpDocumentWriteAccess) => Promise<WriteReceipt>) {
          return documents.withReadSession(projectId, resolve, (access) => operation({
            ...access, kind: "user", recheck: async () => { await resolve(access.client); },
          }));
        }

        return {
          principal: { kind: "user", userId },
          async projectList({ q }) {
            return { projects: await projects.listWithSession(resolve, q?.trim() ?? "") };
          },
          documentSearch({ projectId, q }) {
            return documents.withReadSession(projectId, resolve, (access) => documents.search(access, q.trim()));
          },
          documentRead({ projectId, key, revisionId }) {
            return documents.withReadSession(projectId, resolve, (access) => documents.get(access, key, revisionId));
          },
          documentHead({ projectId, key }) {
            return documents.withReadSession(projectId, resolve, (access) => documents.readHead(access, key));
          },
          commentList({ projectId, key, revisionId }) {
            return documents.withReadSession(projectId, resolve, async (access) => ({
              comments: await comments.listPublished(access, key, revisionId),
            }));
          },
          async listWriteTools() {
            return await projects.hasMaintainedProject(resolve)
              ? ["document_propose", "document_publish", "import_preview", "import_apply"] : ["import_preview"];
          },
          propose(input) {
            return write(input.projectId, (access) => documents.mcpPropose(access, input));
          },
          publish(input) {
            return write(input.projectId, (access) => documents.mcpPublish(access, input));
          },
          previewImport(input) {
            return documents.withReadSession(input.projectId, resolve, async (access) => {
              const review = await imports.preview(access, input);
              await resolve(access.client);
              return review;
            });
          },
          applyImport(input) {
            return documents.withReadSession(input.manifest.projectId, resolve, (access) => imports.apply({
              kind: "user", access, recheck: async () => { await resolve(access.client); },
            }, input));
          },
        };
      }

      const bearer = /^Bearer (\S+)$/i.exec(authorization ?? "");
      if (!bearer) return null;
      const proof = await grants.authenticate(bearer[1]);
      if (!proof) return null;
      return {
        principal: { kind: "service", grantId: proof.grantId, projectId: proof.projectId, action: proof.action },
        projectList({ q }) {
          return grants.withRead(proof, undefined, async ({ client, projectId }) => ({
            projects: await projects.listGranted(client, projectId, q?.trim() ?? ""),
          }));
        },
        documentSearch({ projectId, q }) {
          return grants.withRead(proof, projectId, (access) => documents.search(access, q.trim()));
        },
        documentRead({ projectId, key, revisionId }) {
          return grants.withRead(proof, projectId, (access) => documents.getPublished(access, key, revisionId));
        },
        documentHead({ projectId, key }) {
          return grants.withRead(proof, projectId, (access) => documents.readHead(access, key));
        },
        commentList({ projectId, key, revisionId }) {
          return grants.withRead(proof, projectId, async (access) => ({
            comments: await comments.listPublished(access, key, revisionId),
          }));
        },
        async listWriteTools() {
          switch (await grants.currentAction(proof)) {
            case "document:propose": return ["document_propose"];
            case "document:publish": return ["document_publish"];
            case "import:preview": return ["import_preview"];
            case "import:apply": return ["import_apply"];
            case "read": return [];
          }
        },
        propose(input) {
          return grants.withWrite(proof, input.projectId, "document:propose", input.key, (access, scope, recheck) =>
            documents.mcpPropose({ ...access, kind: "service", grantId: proof.grantId, scope, recheck }, input));
        },
        publish(input) {
          return grants.withWrite(proof, input.projectId, "document:publish", input.key, (access, scope, recheck) =>
            documents.mcpPublish({ ...access, kind: "service", grantId: proof.grantId, scope, recheck }, input));
        },
        previewImport(input) {
          return grants.withImportPreview(proof, input.projectId, (access) => imports.preview(access, input));
        },
        applyImport(input) {
          return grants.withImportApply(proof, input.manifest.projectId, (access, publications) =>
            imports.apply({ kind: "service", access, grantId: proof.grantId, publications }, input));
        },
      };
    },
  };
}
