import { ProjectId } from "@project-memory/contracts/ids";
import { SkillCiGrantRequest, SkillCiRunRequest, SkillHash, SkillVersionRef } from "@project-memory/contracts/skills";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { z } from "zod";
import { countSessionCookies } from "../access/Identity.ts";
import { ProjectError } from "../access/ProjectAccessPolicy.ts";
import type { ProjectActor } from "../access/ProjectAccessPolicy.ts";
import type { SkillAccess, SkillInstallationService } from "./SkillInstallationService.ts";

type Params = { projectId: string; id: string };
const approval = z.strictObject({ manifestHash: SkillHash });

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ProjectError(400, "Invalid request");
  return parsed.data;
}

export function registerSkillRoutes(
  app: FastifyInstance, service: SkillInstallationService, origin: string,
  resolve: (request: FastifyRequest, client: PoolClient) => Promise<ProjectActor | null>,
) {
  const path = "/api/v1/projects/:projectId/skills";

  function withSession<Result>(request: FastifyRequest<{ Params: Params }>, action: (access: SkillAccess) => Promise<Result>) {
    if (request.headers.authorization !== undefined || countSessionCookies(request) !== 1) {
      throw new ProjectError(401, "Unauthorized");
    }
    const write = request.method !== "GET";
    if (write && request.headers.origin !== origin) throw new ProjectError(403, "Forbidden");
    return service.withSession(parse(ProjectId, request.params.projectId), write, (client) => resolve(request, client), action);
  }

  app.register(async (routes) => {
    routes.addHook("onRequest", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });

    routes.get<{ Params: Params }>(path, (request) => withSession(request, (access) => service.list(access)));
    routes.post<{ Params: Params }>(`${path}/preview`, (request) => withSession(request, (access) => {
      const { skillId, version } = parse(SkillVersionRef, request.body);
      return service.preview(access, skillId, version);
    }));
    routes.put<{ Params: Params }>(`${path}/installations/:id/approval`, (request) =>
      withSession(request, (access) => service.approve(access, parse(z.uuid(), request.params.id),
        parse(approval, request.body).manifestHash)));
    routes.put<{ Params: Params }>(`${path}/installations/:id/activation`, (request) =>
      withSession(request, (access) => service.activate(access, parse(z.uuid(), request.params.id))));
    routes.delete<{ Params: Params }>(`${path}/installations/:id`, async (request, reply) => {
      await withSession(request, (access) => service.revoke(access, parse(z.uuid(), request.params.id)));
      return reply.code(204).send();
    });
    routes.post<{ Params: Params }>(`${path}/ci-grants`, async (request, reply) => {
      const grant = await withSession(request, (access) => service.issueGrant(access, parse(SkillCiGrantRequest, request.body)));
      return reply.code(201).send(grant);
    });
    routes.delete<{ Params: Params }>(`${path}/ci-grants/:id`, async (request, reply) => {
      await withSession(request, (access) => service.revokeGrant(access, parse(z.uuid(), request.params.id)));
      return reply.code(204).send();
    });

    routes.post("/api/v1/ci/skills/run", (request) => {
      const match = /^Bearer (pmsci_[A-Za-z0-9_-]{43})$/u.exec(request.headers.authorization ?? "");
      if (!match || request.headers.cookie !== undefined) throw new ProjectError(401, "Unauthorized");
      return service.run(parse(SkillCiRunRequest, request.body), match[1]);
    });
  });
}
