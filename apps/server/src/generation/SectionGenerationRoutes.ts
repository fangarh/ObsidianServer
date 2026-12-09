import { ProjectId } from "@project-memory/contracts/ids";
import { DocumentKey, RevisionId } from "@project-memory/contracts/knowledge";
import { SectionGenerationRequest, SectionPromptBinding, SectionPrompts, SystemSection } from "@project-memory/contracts/sections";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { z } from "zod";
import { ProjectError, projectNotFound } from "../access/ProjectAccessPolicy.ts";
import type { ProjectActor } from "../access/ProjectAccessPolicy.ts";
import type { DocumentService } from "../documents/DocumentService.ts";
import type { PromptService } from "../prompts/PromptService.ts";
import type { SectionGeneration } from "./SectionGeneration.ts";

type ResolveSession = (request: FastifyRequest, client: PoolClient) => Promise<ProjectActor | null>;
type Scope = { projectId?: string };
type Run = Awaited<ReturnType<SectionGeneration["status"]>>;
const change = z.strictObject({ expectedBindingId: z.uuid().nullable(), binding: SectionPrompts.nullable() });
const projectChange = change.extend({ binding: SectionPromptBinding.nullable() });
const publishBody = z.strictObject({ expectedRevisionId: RevisionId });

function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ProjectError(400, "Invalid request");
  return parsed.data;
}

function parseProjectId(input: string) {
  const id = ProjectId.safeParse(input.toLowerCase());
  if (!id.success) throw projectNotFound();
  return id.data;
}

function receipt(projectId: string, run: Run) {
  const proposalHref = run.proposalRevisionId
    ? `/api/v1/projects/${projectId}/documents/${encodeURIComponent(run.documentKey)}?${new URLSearchParams({ revisionId: run.proposalRevisionId })}`
    : null;
  return { ...run, proposalHref };
}

export function registerSectionGenerationRoutes(
  app: FastifyInstance, generation: SectionGeneration, documents: DocumentService, prompts: PromptService,
  resolve: ResolveSession, origin: string,
) {
  const platform = "/api/v1/platform/section-generation";
  const project = "/api/v1/projects/:projectId/section-generation";
  const session = (request: FastifyRequest) => async (client: PoolClient) => {
    const actor = await resolve(request, client);
    if (!actor) throw new ProjectError(401, "Unauthorized");
    if (request.method !== "GET" && request.headers.origin !== origin) throw new ProjectError(403, "Forbidden");
    return actor;
  };
  const scope = (params: Scope) => params.projectId === undefined ? { scope: "platform" as const }
    : { scope: "project" as const, projectId: parseProjectId(params.projectId) };

  app.register(async (routes) => {
    routes.addHook("onRequest", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });

    for (const path of [platform, project]) {
      routes.get<{ Params: Scope }>(path, (request) =>
        prompts.withSession(scope(request.params), session(request), (access) => generation.settings(access)));
      routes.put<{ Params: Scope & { sectionKey: string } }>(`${path}/bindings/:sectionKey`, async (request, reply) => {
        const area = scope(request.params);
        await prompts.withSession(area, session(request), (access) => {
          if (area.scope === "platform") parse(SystemSection, request.params.sectionKey);
          const input = parse(area.scope === "project" ? projectChange : change, request.body);
          return generation.bind(access, parse(DocumentKey, request.params.sectionKey), input);
        });
        return reply.code(204).send();
      });
    }

    routes.get<{ Params: { projectId: string; sectionKey: string; key: string } }>(
      `${project}/bindings/:sectionKey/targets/:key`, (request) =>
        documents.withReadSession(parseProjectId(request.params.projectId), session(request), (access) =>
          generation.targets(access, parse(DocumentKey, request.params.sectionKey), parse(DocumentKey, request.params.key))));

    const runs = `${project}/runs`;
    routes.post<{ Params: { projectId: string } }>(runs, async (request, reply) => {
      const id = parseProjectId(request.params.projectId);
      const input = parse(SectionGenerationRequest, request.body);
      if (id !== input.projectId.toLowerCase()) throw projectNotFound();
      const { run, existing } = await generation.run((operation) => documents.withReadSession(id, session(request), operation),
        { ...input, projectId: id }, (error) => request.log.warn({
          runId: input.runId, failure: error instanceof Error ? error.name : typeof error,
        }, "Section generation task did not finish normally"));
      const body = receipt(id, run);
      if (existing) return reply.code(200).send(body);
      if (body.proposalHref) reply.header("Location", body.proposalHref);
      return reply.code({ proposed: 201, conflict: 409, failed: 422, running: 202 }[run.status]).send(body);
    });

    type RunParams = { projectId: string; runId: string };
    routes.get<{ Params: RunParams }>(`${runs}/:runId`, async (request) => {
      const id = parseProjectId(request.params.projectId);
      const run = await documents.withReadSession(id, session(request), (access) =>
        generation.status(access, parse(z.uuid(), request.params.runId)));
      return receipt(id, run);
    });
    routes.post<{ Params: RunParams }>(`${runs}/:runId/publish`, async (request, reply) => {
      const result = await documents.withReadSession(parseProjectId(request.params.projectId), session(request), (access) =>
        generation.publish(access, parse(z.uuid(), request.params.runId), parse(publishBody, request.body).expectedRevisionId));
      return reply.code({ accepted: 201, unchanged: 200, conflict: 409 }[result.status]).send(result);
    });
  });
}
