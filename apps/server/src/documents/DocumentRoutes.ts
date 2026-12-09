import { ProjectId } from "@project-memory/contracts/ids";
import { CodeLinkSymbol } from "@project-memory/contracts/code-links";
import { DocumentKey, DocumentWrite, RevisionId } from "@project-memory/contracts/knowledge";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { ProjectAccessPolicy, ProjectError, projectNotFound } from "../access/ProjectAccessPolicy.ts";
import type { ProjectActor } from "../access/ProjectAccessPolicy.ts";
import type { ArchitectureDocumentService } from "../architecture/ArchitectureDocumentService.ts";
import type { CodeLinkResolver } from "../code/CodeLinkResolver.ts";
import { ProjectSections } from "../projects/ProjectSections.ts";
import type { RevisionStatus } from "./DocumentRepository.ts";
import { documentNotFound } from "./DocumentService.ts";
import type { DocumentProjectAccess, DocumentService, WriteResult } from "./DocumentService.ts";
import { MAX_SEARCH_QUERY_LENGTH } from "./ProjectSearch.ts";

const writeBody = DocumentWrite.omit({ projectId: true, key: true }).extend({
  authorUserId: z.uuid().optional(),
});
const archiveBody = DocumentWrite.pick({ expectedRevisionId: true });
const sectionTitle = z.strictObject({
  title: z.string().trim().min(1).max(120).refine((value) => !value.includes("\0") && value.isWellFormed()),
});
const sectionOrder = z.strictObject({ keys: z.array(DocumentKey) });
const sectionBinding = z.strictObject({ sectionKey: DocumentKey.nullable() });
const revisionQuery = z.strictObject({ revisionId: RevisionId.optional() });
const codeLinkQuery = z.strictObject({ revisionId: RevisionId, symbol: CodeLinkSymbol });
const searchQuery = z.strictObject({ q: z.string().max(MAX_SEARCH_QUERY_LENGTH)
  .refine((value) => !value.includes("\0") && value.trim().length > 0).transform((value) => value.trim()) });

type ResolveSession = (request: FastifyRequest) => Promise<ProjectActor | null> | ProjectActor | null;
type ProjectParams = { projectId: string };
type DocumentParams = ProjectParams & { key: string };
type SectionParams = ProjectParams & { sectionKey: string };

function parse<Schema extends z.ZodType>(schema: Schema, input: unknown): z.output<Schema> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ProjectError(400, "Invalid request");
  return parsed.data;
}

function documentKey(input: string): DocumentKey {
  const parsed = DocumentKey.safeParse(input);
  if (!parsed.success) throw documentNotFound();
  return parsed.data;
}

function sendWrite(reply: FastifyReply, result: WriteResult) {
  const statusCodes = { accepted: 201, unchanged: 200, conflict: 409 };
  return reply.code(statusCodes[result.status]).send(result);
}

export function registerDocumentRoutes(
  app: FastifyInstance, service: DocumentService, resolve: ResolveSession, origin: string, architecture: ArchitectureDocumentService,
  codeLinks: CodeLinkResolver,
): void {
  async function withProject<Result>(
    request: FastifyRequest<{ Params: ProjectParams }>,
    operation: (access: DocumentProjectAccess) => Promise<Result>,
    mutation = false,
  ): Promise<Result> {
    const actor = await resolve(request);
    if (!actor) throw new ProjectError(401, "Unauthorized");
    const projectId = ProjectId.safeParse(request.params.projectId);
    if (!projectId.success) throw projectNotFound();
    return service.withAccess(actor, projectId.data, (access) => {
      if (mutation) {
        if (request.headers.origin !== origin) throw new ProjectError(403, "Forbidden");
        ProjectAccessPolicy.assertMaintainsProject(access.role);
      }
      return operation(access);
    });
  }

  app.register(async (routes) => {
    routes.addHook("onRequest", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });

    const projectPath = "/api/v1/projects/:projectId";
    const sections = `${projectPath}/sections`;
    routes.get<{ Params: ProjectParams }>(sections, (request) => withProject(request, ProjectSections.list));

    routes.post<{ Params: ProjectParams }>(sections, async (request, reply) => {
      const section = await withProject(request, (access) => ProjectSections.create(access, parse(sectionTitle, request.body).title), true);
      return reply.code(201).send(section);
    });

    routes.patch<{ Params: SectionParams }>(`${sections}/:sectionKey`, async (request, reply) => {
      await withProject(request, (access) =>
        ProjectSections.rename(access, parse(DocumentKey, request.params.sectionKey), parse(sectionTitle, request.body).title), true);
      return reply.code(204).send();
    });

    routes.put<{ Params: ProjectParams }>(`${sections}/order`, async (request, reply) => {
      await withProject(request, (access) => ProjectSections.reorder(access, parse(sectionOrder, request.body).keys), true);
      return reply.code(204).send();
    });

    routes.put<{ Params: DocumentParams }>(`${sections}/bindings/:key`, async (request, reply) => {
      await withProject(request, (access) =>
        ProjectSections.bind(access, documentKey(request.params.key), parse(sectionBinding, request.body).sectionKey), true);
      return reply.code(204).send();
    });

    routes.post<{ Params: SectionParams }>(`${sections}/:sectionKey/archive`, async (request, reply) => {
      await withProject(request, (access) => ProjectSections.archive(access, parse(DocumentKey, request.params.sectionKey)), true);
      return reply.code(204).send();
    });

    const path = `${projectPath}/documents`;
    routes.get<{ Params: ProjectParams }>(`${projectPath}/search`, (request) =>
      withProject(request, (access) => service.search(access, parse(searchQuery, request.query).q)));

    routes.get<{ Params: ProjectParams }>(path, (request) =>
      withProject(request, (access) => service.list(access)));

    routes.get<{ Params: DocumentParams }>(`${path}/:key`, (request) =>
      withProject(request, (access) =>
        service.get(access, documentKey(request.params.key), parse(revisionQuery, request.query).revisionId)));

    routes.get<{ Params: DocumentParams }>(`${path}/:key/history`, (request) =>
      withProject(request, (access) => service.history(access, documentKey(request.params.key))));

    routes.get<{ Params: DocumentParams }>(`${path}/:key/navigation`, (request) =>
      withProject(request, (access) =>
        service.navigation(access, documentKey(request.params.key), parse(revisionQuery, request.query).revisionId)));

    routes.get<{ Params: DocumentParams }>(`${path}/:key/architecture`, (request) =>
      withProject(request, (access) =>
        architecture.get(access, documentKey(request.params.key), parse(revisionQuery, request.query).revisionId)));

    routes.get<{ Params: DocumentParams }>(`${path}/:key/code-links`, (request) =>
      withProject(request, (access) =>
        codeLinks.list(access, documentKey(request.params.key), parse(revisionQuery, request.query).revisionId)));

    routes.get<{ Params: DocumentParams }>(`${path}/:key/code-links/open`, async (request, reply) => {
      const location = await withProject(request, (access) => {
        const key = documentKey(request.params.key);
        const { revisionId, symbol } = parse(codeLinkQuery, request.query);
        return codeLinks.open(access, key, revisionId, symbol);
      });
      return reply.header("Referrer-Policy", "no-referrer").header("Location", location).code(303).send();
    });

    const write = (request: FastifyRequest<{ Params: DocumentParams }>, status: RevisionStatus) =>
      withProject(request, (access) =>
        service.write(access, documentKey(request.params.key), parse(writeBody, request.body), status), true);

    routes.put<{ Params: DocumentParams }>(`${path}/:key`, async (request, reply) => {
      const result = await write(request, "published");
      return sendWrite(reply, result);
    });

    routes.post<{ Params: DocumentParams }>(`${path}/:key/proposals`, async (request, reply) => {
      const result = await write(request, "proposed");
      return sendWrite(reply, result);
    });

    routes.post<{ Params: DocumentParams }>(`${path}/:key/archive`, async (request, reply) => {
      const result = await withProject(request, (access) =>
        service.archive(access, documentKey(request.params.key), parse(archiveBody, request.body).expectedRevisionId), true);
      return sendWrite(reply, result);
    });
  });
}
