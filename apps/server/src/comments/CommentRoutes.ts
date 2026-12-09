import { ProjectId } from "@project-memory/contracts/ids";
import { DocumentCommentCreate, DocumentCommentReopen, DocumentCommentResolve, DocumentKey, RevisionId } from "@project-memory/contracts/knowledge";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ProjectError, projectNotFound } from "../access/ProjectAccessPolicy.ts";
import type { ProjectActor } from "../access/ProjectAccessPolicy.ts";
import { documentNotFound } from "../documents/DocumentService.ts";
import type { DocumentProjectAccess, DocumentService } from "../documents/DocumentService.ts";
import { commentNotFound } from "./CommentService.ts";
import type { CommentService } from "./CommentService.ts";

type DocumentParams = { projectId: string; key: string };
type CommentParams = DocumentParams & { commentId: string };
type ResolveSession = (request: FastifyRequest) => Promise<ProjectActor | null> | ProjectActor | null;

const revisionQuery = z.strictObject({ revisionId: RevisionId.optional() });
const commentId = z.uuid();

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ProjectError(400, "Invalid request");
  return parsed.data;
}

function threadId(input: string): string {
  const parsed = commentId.safeParse(input);
  if (!parsed.success) throw commentNotFound();
  return parsed.data;
}

export function registerCommentRoutes(
  app: FastifyInstance, documents: DocumentService, comments: CommentService, resolve: ResolveSession, origin: string,
): void {
  async function withProject<Result>(
    request: FastifyRequest<{ Params: DocumentParams }>,
    operation: (access: DocumentProjectAccess, key: DocumentKey) => Promise<Result>,
    mutation = false,
  ) {
    const actor = await resolve(request);
    if (!actor) throw new ProjectError(401, "Unauthorized");
    const projectId = ProjectId.safeParse(request.params.projectId);
    if (!projectId.success) throw projectNotFound();
    return documents.withAccess(actor, projectId.data, (access) => {
      if (mutation && request.headers.origin !== origin) throw new ProjectError(403, "Forbidden");
      const key = DocumentKey.safeParse(request.params.key);
      if (!key.success) throw documentNotFound();
      return operation(access, key.data);
    });
  }

  app.register(async (routes) => {
    routes.addHook("onRequest", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });

    const path = "/api/v1/projects/:projectId/documents/:key/comments";
    routes.get<{ Params: DocumentParams }>(path, (request) => withProject(request, (access, key) =>
      comments.list(access, key, parse(revisionQuery, request.query).revisionId)));

    routes.get<{ Params: CommentParams }>(`${path}/:commentId`, (request) => withProject(request, (access, key) =>
      comments.get(access, key, threadId(request.params.commentId))));

    routes.post<{ Params: DocumentParams }>(path, async (request, reply) => {
      const result = await withProject(request, (access, key) =>
        comments.add(access, key, parse(DocumentCommentCreate, request.body)), true);
      return reply.code(201).send(result);
    });

    routes.post<{ Params: CommentParams }>(`${path}/:commentId/resolve`, (request) => withProject(request, (access, key) =>
      comments.transition(access, key, threadId(request.params.commentId), parse(DocumentCommentResolve, request.body)), true));

    routes.post<{ Params: CommentParams }>(`${path}/:commentId/reopen`, (request) => withProject(request, (access, key) =>
      comments.transition(access, key, threadId(request.params.commentId), parse(DocumentCommentReopen, request.body)), true));
  });
}
