import { ProjectRole } from "@project-memory/contracts/access";
import { ProjectId } from "@project-memory/contracts/ids";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ProjectAccessPolicy, ProjectError, projectNotFound } from "../access/ProjectAccessPolicy.ts";
import type { ProjectActor } from "../access/ProjectAccessPolicy.ts";
import type { ProjectService } from "./ProjectService.ts";
import { RepositorySelector } from "./RepositoryMetadata.ts";

const userId = z.uuid().transform((value) => value.toLowerCase());
const registration = RepositorySelector.extend({ maintainerUserId: userId });
const memberRole = z.strictObject({ role: ProjectRole.exclude(["maintainer"]) });
const replacement = z.strictObject({ expectedMaintainerUserId: userId, maintainerUserId: userId });
const searchQuery = z.strictObject({ q: z.string().trim().max(512).regex(/^[^\0]*$/).optional() });

type ResolveSession = (request: FastifyRequest) => Promise<ProjectActor | null> | ProjectActor | null;
type ProjectParams = { id: string };
type MemberParams = ProjectParams & { userId: string };

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ProjectError(400, "Invalid request");
  return parsed.data;
}

function projectId(id: string): ProjectId {
  const parsed = ProjectId.safeParse(id);
  if (!parsed.success) throw projectNotFound();
  return parsed.data;
}

export function registerProjectRoutes(
  app: FastifyInstance,
  service: ProjectService,
  resolve: ResolveSession,
  origin: string,
): void {
  async function requireActor(request: FastifyRequest, mutation = false): Promise<ProjectActor> {
    const actor = await resolve(request);
    if (!actor) throw new ProjectError(401, "Unauthorized");
    if (mutation && request.headers.origin !== origin) throw new ProjectError(403, "Forbidden");
    return actor;
  }

  app.register(async (routes) => {
    routes.addHook("onRequest", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });

    const path = "/api/v1/projects";
    routes.get(path, async (request) => {
      const actor = await requireActor(request);
      return service.list(actor, parse(searchQuery, request.query).q ?? "");
    });

    routes.get<{ Params: ProjectParams }>(`${path}/:id`, async (request) => {
      const actor = await requireActor(request);
      return service.get(actor, projectId(request.params.id));
    });

    routes.post(path, async (request, reply) => {
      const actor = await requireActor(request, true);
      const { maintainerUserId, ...selector } = parse(registration, request.body);
      const { project, created } = await service.register(actor, selector, maintainerUserId);
      return reply.code(created ? 201 : 200).send(project);
    });

    routes.get<{ Params: ProjectParams }>(`${path}/:id/permissions`, async (request) => {
      const actor = await requireActor(request);
      return service.memberPermissions(actor, projectId(request.params.id));
    });

    routes.get<{ Params: ProjectParams }>(`${path}/:id/members`, async (request) => {
      const actor = await requireActor(request);
      return service.memberSettings(actor, projectId(request.params.id));
    });

    routes.put<{ Params: MemberParams }>(`${path}/:id/members/:userId`, async (request, reply) => {
      const actor = await requireActor(request, true);
      const id = projectId(request.params.id);
      const { role } = parse(memberRole, request.body);
      await service.setMemberRole(actor, id, parse(userId, request.params.userId), role);
      return reply.code(204).send();
    });

    routes.delete<{ Params: MemberParams }>(`${path}/:id/members/:userId`, async (request, reply) => {
      const actor = await requireActor(request, true);
      await service.setMemberRole(actor, projectId(request.params.id), parse(userId, request.params.userId), null);
      return reply.code(204).send();
    });

    routes.put<{ Params: ProjectParams }>(`${path}/:id/maintainer`, async (request, reply) => {
      const actor = await requireActor(request, true);
      const id = projectId(request.params.id);
      const { expectedMaintainerUserId, maintainerUserId } = parse(replacement, request.body);
      await service.replaceMaintainer(actor, id, expectedMaintainerUserId, maintainerUserId);
      return reply.code(204).send();
    });

    const platformPath = "/api/v1/platform/projects";
    routes.get(platformPath, async (request) => service.listMaintainerAssignments(await requireActor(request)));

    routes.get<{ Params: ProjectParams }>(`${platformPath}/:id/maintainer/history`, async (request) => {
      const actor = await requireActor(request);
      ProjectAccessPolicy.assertPlatformAdmin(actor);
      return service.maintainerHistory(actor, projectId(request.params.id));
    });

    routes.put<{ Params: ProjectParams }>(`${platformPath}/:id/maintainer`, async (request, reply) => {
      const actor = await requireActor(request, true);
      ProjectAccessPolicy.assertPlatformAdmin(actor);
      const { expectedMaintainerUserId, maintainerUserId } = parse(replacement, request.body);
      await service.replaceMaintainer(actor, projectId(request.params.id), expectedMaintainerUserId, maintainerUserId);
      return reply.code(204).send();
    });
  });
}
