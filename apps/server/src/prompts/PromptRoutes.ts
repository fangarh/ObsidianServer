import { ProjectId } from "@project-memory/contracts/ids";
import { PromptActivate, PromptCreate, PromptId, PromptSave, PromptVersionId } from "@project-memory/contracts/prompts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { z } from "zod";
import { ProjectError, projectNotFound } from "../access/ProjectAccessPolicy.ts";
import type { ProjectActor } from "../access/ProjectAccessPolicy.ts";
import type { PromptAccess, PromptService } from "./PromptService.ts";

type ResolveSession = (request: FastifyRequest, client: PoolClient) => Promise<ProjectActor | null>;
type ScopeParams = { projectId?: string };
type PromptParams = ScopeParams & { promptId: string };
type VersionParams = PromptParams & { versionId: string };
type PreparerParams = ScopeParams & { userId: string };
type AssignmentParams = VersionParams & { targetProjectId: string };
function parse<T extends z.ZodType>(schema: T, value: unknown, status: 400 | 404 = 400): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ProjectError(status, status === 400 ? "Invalid request" : "Prompt not found");
  return parsed.data;
}

function projectId(id: string) {
  const parsed = ProjectId.safeParse(id);
  if (!parsed.success) throw projectNotFound();
  return parsed.data;
}

const userId = z.uuid();
const prompt = (params: PromptParams) => parse(PromptId, params.promptId, 404);
const version = (params: VersionParams) => parse(PromptVersionId, params.versionId, 404);

export function registerPromptRoutes(app: FastifyInstance, service: PromptService, resolve: ResolveSession, origin: string) {
  const platformPath = "/api/v1/platform/prompts";
  const projectPath = "/api/v1/projects/:projectId/prompts";

  function withScope<Result>(request: FastifyRequest<{ Params: ScopeParams }>, operation: (access: PromptAccess) => Promise<Result>) {
    const id = request.params.projectId;
    return service.withSession(id === undefined ? { scope: "platform" } : { scope: "project", projectId: projectId(id) }, async (client) => {
      const actor = await resolve(request, client);
      if (!actor) throw new ProjectError(401, "Unauthorized");
      if (request.method !== "GET" && request.headers.origin !== origin) throw new ProjectError(403, "Forbidden");
      return actor;
    }, operation);
  }

  app.register(async (routes) => {
    routes.addHook("onRequest", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });

    for (const path of [platformPath, projectPath]) {
      routes.get<{ Params: ScopeParams }>(`${path}/permissions`, (request) => withScope(request, async ({ permissions }) => permissions));
      routes.get<{ Params: ScopeParams }>(path, (request) => withScope(request, (access) => service.list(access)));
      routes.post<{ Params: ScopeParams }>(path, async (request, reply) => {
        const result = await withScope(request, (access) => service.create(access, parse(PromptCreate, request.body)));
        return reply.code(201).send(result);
      });

      routes.get<{ Params: PromptParams }>(`${path}/:promptId`, (request) =>
        withScope(request, (access) => service.history(access, prompt(request.params))));
      const versions = `${path}/:promptId/versions`;
      routes.get<{ Params: VersionParams }>(`${versions}/:versionId`, (request) =>
        withScope(request, (access) => service.version(access, prompt(request.params), version(request.params))));
      routes.post<{ Params: PromptParams }>(versions, async (request, reply) => {
        const result = await withScope(request, (access) => service.save(access, prompt(request.params), parse(PromptSave, request.body)));
        return reply.code(201).send(result);
      });
      routes.put<{ Params: PromptParams }>(`${path}/:promptId/active`, async (request, reply) => {
        await withScope(request, (access) => service.activate(access, prompt(request.params), parse(PromptActivate, request.body)));
        return reply.code(204).send();
      });

      routes.get<{ Params: ScopeParams }>(`${path}/preparers`, (request) =>
        withScope(request, (access) => service.preparers(access)));
      routes.route<{ Params: PreparerParams }>({
        method: ["PUT", "DELETE"],
        url: `${path}/preparers/:userId`,
        async handler(request, reply) {
          await withScope(request, (access) => service.setPreparer(access, parse(userId, request.params.userId), request.method === "PUT"));
          return reply.code(204).send();
        },
      });
    }

    const assignments = `${platformPath}/:promptId/versions/:versionId/projects`;
    routes.get<{ Params: VersionParams }>(assignments, (request) =>
      withScope(request, (access) => service.assignments(access, prompt(request.params), version(request.params))));
    routes.route<{ Params: AssignmentParams }>({
      method: ["PUT", "DELETE"],
      url: `${assignments}/:targetProjectId`,
      async handler(request, reply) {
        await withScope(request, (access) => service.setAssignment(access, prompt(request.params), version(request.params),
          projectId(request.params.targetProjectId), request.method === "PUT"));
        return reply.code(204).send();
      },
    });

    routes.get<{ Params: ScopeParams }>(`${projectPath}/available-platform`, (request) =>
      withScope(request, (access) => service.availablePlatformVersions(access)));
    routes.get<{ Params: VersionParams }>(`${projectPath}/application/:promptId/versions/:versionId`, (request) =>
      withScope(request, (access) => service.versionForProject(access, prompt(request.params), version(request.params))));
  });
}
