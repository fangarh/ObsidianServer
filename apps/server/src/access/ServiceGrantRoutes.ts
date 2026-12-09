import { ProjectId } from "@project-memory/contracts/ids";
import { DocumentKey, DocumentKind } from "@project-memory/contracts/knowledge";
import { MAX_IMPORT_ITEMS } from "@project-memory/contracts/vault-import";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { z } from "zod";
import { countSessionCookies } from "./Identity.ts";
import { McpWriteError } from "./McpWriteError.ts";
import { ProjectError, projectNotFound } from "./ProjectAccessPolicy.ts";
import type { ProjectActor } from "./ProjectAccessPolicy.ts";
import type { ServiceActorResolver, ServiceGrantService } from "./ServiceGrantService.ts";

const issueFields = {
  label: z.string().refine((value) => value.length <= 120 && !value.includes("\0")).trim().min(1),
  expiresInSeconds: z.number().int().min(1).max(86400).default(3600),
};
const issueInput = z.union([
  z.strictObject({ ...issueFields, action: z.literal("read").default("read") }),
  z.strictObject({ ...issueFields, action: z.literal("import:preview") }),
  z.strictObject({
    ...issueFields,
    action: z.literal("import:apply"),
    publicationGrantIds: z.array(z.uuid().transform((id) => id.toLowerCase())).max(MAX_IMPORT_ITEMS)
      .refine((ids) => new Set(ids).size === ids.length),
  }),
  z.strictObject({
    ...issueFields,
    action: z.enum(["document:propose", "document:publish"]),
    kind: DocumentKind,
    origin: z.literal("manual"),
    key: DocumentKey,
    sectionId: z.string().min(1).optional(),
  }).refine(({ action, kind }) => action !== "document:publish" || kind === "architecture"),
]);
const grantId = z.uuid();

export function registerServiceGrantRoutes(
  app: FastifyInstance, grants: ServiceGrantService,
  resolve: (request: FastifyRequest, client?: PoolClient) => Promise<ProjectActor | null>, origin: string,
): void {
  async function requireActor(request: FastifyRequest, mutation = false): Promise<ServiceActorResolver> {
    const actor = request.headers.authorization === undefined && countSessionCookies(request) === 1 ? await resolve(request) : null;
    if (!actor) throw new ProjectError(401, "Unauthorized");
    if (mutation && request.headers.origin !== origin) throw new ProjectError(403, "Forbidden");
    return async (client) => {
      const current = await resolve(request, client);
      if (!current || current.userId !== actor.userId) throw new ProjectError(401, "Unauthorized");
      return current;
    };
  }

  function parseProjectId(id: string) {
    const parsed = ProjectId.safeParse(id);
    if (!parsed.success) throw projectNotFound();
    return parsed.data;
  }

  app.register(async (routes) => {
    routes.addHook("onRequest", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });

    const path = "/api/v1/projects/:projectId/service-grants";
    routes.post<{ Params: { projectId: string } }>(path, async (request, reply) => {
      const actor = await requireActor(request, true);
      const projectId = parseProjectId(request.params.projectId);
      const input = issueInput.safeParse(request.body);
      if (!input.success) throw new ProjectError(400, "Invalid request");
      const { label, expiresInSeconds, ...scope } = input.data;
      if ("sectionId" in scope && scope.sectionId !== undefined) {
        const error = new McpWriteError("SECTION_SCOPE_UNSUPPORTED");
        return reply.code(error.statusCode).send({ error: error.message, code: error.code });
      }
      return reply.code(201).send(await grants.issue(actor, projectId, label, expiresInSeconds, scope));
    });

    routes.get<{ Params: { projectId: string } }>(path, async (request) => {
      const actor = await requireActor(request);
      return grants.list(actor, parseProjectId(request.params.projectId));
    });

    routes.delete<{ Params: { projectId: string; grantId: string } }>(`${path}/:grantId`, async (request, reply) => {
      const actor = await requireActor(request, true);
      const id = grantId.safeParse(request.params.grantId);
      await grants.revoke(actor, parseProjectId(request.params.projectId), id.success ? id.data : undefined);
      return reply.code(204).send();
    });
  });
}
