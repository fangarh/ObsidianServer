import { ProjectId } from "@project-memory/contracts/ids";
import { PrReviewRequest, PullRequestId, ReviewCompletion } from "@project-memory/contracts/pr-review";
import { AnalysisCompletion, RegistrationRequest } from "@project-memory/contracts/repository-analysis";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { countSessionCookies } from "../access/Identity.ts";
import { ProjectError } from "../access/ProjectAccessPolicy.ts";
import type { ProjectActor } from "../access/ProjectAccessPolicy.ts";
import { inTransaction } from "../db/Pool.ts";
import { GrantRequest, forbidden, issueCiGrant, revokeCiGrant } from "./CiGrants.ts";
import type { CiRunService } from "./CiRunService.ts";
import type { PrReviewService } from "./PrReviewService.ts";

const invalid = () => new ProjectError(400, "Invalid request");
const unauthorized = () => new ProjectError(401, "Unauthorized");
const completionBody = z.strictObject({ leaseId: z.uuid(), completion: AnalysisCompletion });
const reviewCompletionBody = z.strictObject({ leaseId: z.uuid(), completion: ReviewCompletion });

function parse<Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalid();
  return parsed.data;
}

function token(request: FastifyRequest) {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/u.exec(request.headers.authorization ?? "");
  if (!match || request.headers.cookie !== undefined) throw unauthorized();
  return match[1];
}

export function registerCiRoutes(
  app: FastifyInstance, pool: Pool, service: CiRunService, pr: PrReviewService, origin: string,
  resolve: (request: FastifyRequest, client?: PoolClient) => Promise<ProjectActor | null>,
) {
  async function asMaintainer<Result>(
    request: FastifyRequest, operation: (client: PoolClient, userId: string) => Promise<Result>, mutation = true,
  ) {
    if (request.headers.authorization !== undefined || countSessionCookies(request) !== 1) throw unauthorized();
    if (mutation && request.headers.origin !== origin) throw forbidden();
    return inTransaction(pool, async (client) => {
      const actor = await resolve(request, client);
      if (!actor) throw unauthorized();
      return operation(client, actor.userId);
    });
  }
  app.register(async (routes) => {
    routes.addHook("onRequest", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });

    routes.post<{ Params: { projectId: string } }>("/api/v1/projects/:projectId/ci-grants", async (request, reply) => {
      const projectId = parse(ProjectId, request.params.projectId);
      const input = parse(GrantRequest, request.body);
      const issued = await asMaintainer(request, (client, userId) => issueCiGrant(client, projectId, userId, input));
      return reply.code(201).send(issued);
    });
    routes.delete<{ Params: { projectId: string; grantId: string } }>(
      "/api/v1/projects/:projectId/ci-grants/:grantId", async (request, reply) => {
        const projectId = parse(ProjectId, request.params.projectId);
        const grantId = parse(z.uuid(), request.params.grantId);
        await asMaintainer(request, (client, userId) => revokeCiGrant(client, projectId, userId, grantId));
        return reply.code(204).send();
      },
    );
    routes.post("/api/v1/ci/runs", async (request, reply) => {
      const result = await service.register(token(request), parse(RegistrationRequest, request.body));
      return reply.code(result.existing ? 200 : 201).send(result.run);
    });
    routes.get<{ Params: { id: string } }>("/api/v1/ci/runs/:id", (request) =>
      service.status(token(request), parse(z.uuid(), request.params.id)));
    routes.get<{ Params: { projectId: string; id: string } }>("/api/v1/projects/:projectId/ci-runs/:id", (request) =>
      asMaintainer(request, (client, userId) => service.review(client, parse(ProjectId, request.params.projectId),
        userId, parse(z.uuid(), request.params.id)), false));
    routes.get<{ Params: { projectId: string } }>("/api/v1/projects/:projectId/documentation/runs", (request) =>
      asMaintainer(request, (client, userId) => service.listDocumentationRuns(client,
        parse(ProjectId, request.params.projectId), userId), false));
    routes.post<{ Params: { projectId: string; id: string } }>("/api/v1/projects/:projectId/documentation/runs/:id/resume", (request) =>
      asMaintainer(request, (client, userId) => service.resumeDocumentationRun(client, parse(ProjectId, request.params.projectId),
        userId, parse(z.uuid(), request.params.id))));
    routes.post("/internal/ci/claim", async (request, reply) => {
      const claim = await service.claim(token(request));
      return claim ?? reply.code(204).send();
    });
    routes.post<{ Params: { id: string } }>("/internal/ci/runs/:id/result", { bodyLimit: 2_500_000 }, async (request) => {
      const { leaseId, completion } = parse(completionBody, request.body);
      return service.finish(token(request), parse(z.uuid(), request.params.id), leaseId, completion);
    });
    routes.post("/api/v1/ci/pr-reviews", async (request, reply) => {
      const { run, existing } = await pr.register(token(request), parse(PrReviewRequest, request.body));
      return reply.code(existing ? 200 : 201).send(run);
    });
    routes.get<{ Params: { id: string } }>("/api/v1/ci/pr-reviews/:id", (request) =>
      pr.status(token(request), parse(z.uuid(), request.params.id)));
    routes.get<{ Params: { pullRequestId: string } }>("/api/v1/ci/pr-reviews/current/:pullRequestId", (request) =>
      pr.current(token(request), parse(PullRequestId, request.params.pullRequestId)));
    routes.get<{ Params: { projectId: string; id: string } }>("/api/v1/projects/:projectId/ci-pr-reviews/:id", (request) =>
      asMaintainer(request, (client, userId) => pr.history(client, parse(ProjectId, request.params.projectId),
        userId, parse(z.uuid(), request.params.id)), false));
    routes.post("/internal/ci/pr-reviews/claim", async (request, reply) => {
      const claim = await pr.claim(token(request));
      return claim ?? reply.code(204).send();
    });
    routes.post<{ Params: { id: string } }>("/internal/ci/pr-reviews/:id/result", { bodyLimit: 32_000 }, async (request) => {
      const { leaseId, completion } = parse(reviewCompletionBody, request.body);
      return pr.finish(token(request), parse(z.uuid(), request.params.id), leaseId, completion);
    });
  });
}
