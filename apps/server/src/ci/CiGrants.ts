import { createHash, randomBytes } from "node:crypto";
import type { ProjectId, RepositoryBinding } from "@project-memory/contracts/ids";
import { ReviewWorkerScope, prReviewProfile } from "@project-memory/contracts/pr-review";
import {
  documentationProfile, ProfileVersion, RegistrationScope, RepositoryRef, usesRepositoryResearch, WorkerScope,
} from "@project-memory/contracts/repository-analysis";
import type { PoolClient } from "pg";
import { z } from "zod";
import { ProjectAccessPolicy, ProjectError } from "../access/ProjectAccessPolicy.ts";
import { lockProjectMemberRole } from "../projects/ProjectRepository.ts";

const fields = { profileVersion: ProfileVersion, expiresInSeconds: z.int().min(1).max(86_400).default(3600) };
export const GrantRequest = z.discriminatedUnion("action", [
  z.strictObject({ ...fields, action: z.literal("register"), scope: RegistrationScope }),
  z.strictObject({ ...fields, action: z.literal("work"), scope: z.union([WorkerScope, ReviewWorkerScope]) }),
]);
export type GrantRequest = z.infer<typeof GrantRequest>;
type Grant = {
  id: string; projectId: ProjectId; bindingVersion: number; active: boolean; scope: unknown; profileVersion: string;
};
type Binding = Pick<RepositoryBinding, "provider" | "repositoryId" | "version" | "defaultBranch">;

export async function ciBinding(client: PoolClient, projectId: ProjectId) {
  const { rows: [binding] } = await client.query<Binding>(`
    SELECT repository_provider AS provider, repository_id AS "repositoryId", binding_version AS version,
           default_branch AS "defaultBranch"
    FROM projects WHERE id = $1 AND status = 'active' FOR SHARE
  `, [projectId]);
  return binding;
}

export function forbidden(): ProjectError {
  return new ProjectError(403, "Forbidden");
}

export async function ciGrant(client: PoolClient, token: string, action: GrantRequest["action"], allowInactive = false) {
  const prefix = action === "register" ? "pmci_" : "pmcw_";
  if (!token.startsWith(prefix) || !/^[A-Za-z0-9_-]{43}$/u.test(token.slice(prefix.length))) throw forbidden();
  const { rows: [grant] } = await client.query<Grant>(`
    SELECT id, project_id AS "projectId", binding_version AS "bindingVersion", profile_version AS "profileVersion", scope,
           revoked_at IS NULL AND expires_at > clock_timestamp() AS active
    FROM ci_grants WHERE token_hash = $1 AND action = $2 FOR SHARE
  `, [createHash("sha256").update(token).digest(), action]);
  if (!grant || (!allowInactive && !grant.active)) throw forbidden();
  return grant;
}

export async function issueCiGrant(client: PoolClient, projectId: ProjectId, userId: string, request: GrantRequest) {
  const binding = await ciBinding(client, projectId);
  ProjectAccessPolicy.assertMaintainsProject(binding && await lockProjectMemberRole(client, projectId, userId));
  if (!binding) throw forbidden();
  const review = request.action === "register" ? request.scope.modes.includes("pr-review") : "mode" in request.scope;
  if (review !== (request.profileVersion === prReviewProfile) || (review && binding.provider !== "gitea")) throw forbidden();
  const page = documentationProfile(request.profileVersion);
  if (page && request.action === "work" &&
      (!("targets" in request.scope) || request.scope.targets.length !== 1 ||
        request.scope.targets[0].key !== page.key || request.scope.targets[0].kind !== "documentation" ||
        request.scope.targets[0].publish)) throw forbidden();
  if (!usesRepositoryResearch(request.profileVersion) && request.action === "work" && "targets" in request.scope &&
      request.scope.targets.some(({ researchHints }) => researchHints !== undefined)) throw forbidden();
  if (request.action === "register" &&
      RepositoryRef.safeParse(`refs/heads/${binding.defaultBranch}`).data !== request.scope.ref) throw forbidden();
  const token = (request.action === "register" ? "pmci_" : "pmcw_") + randomBytes(32).toString("base64url");
  const { rows: [grant] } = await client.query<{ id: string; expiresAt: Date }>(`
    INSERT INTO ci_grants (project_id, issued_by, token_hash, binding_version, profile_version, action, scope, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + $8::integer * interval '1 second')
    RETURNING id, expires_at AS "expiresAt"
  `, [projectId, userId, createHash("sha256").update(token).digest(), binding.version,
    request.profileVersion, request.action, JSON.stringify(request.scope), request.expiresInSeconds]);
  return { ...grant, token };
}

export async function revokeCiGrant(client: PoolClient, projectId: ProjectId, userId: string, grantId: string) {
  const binding = await ciBinding(client, projectId);
  ProjectAccessPolicy.assertMaintainsProject(binding && await lockProjectMemberRole(client, projectId, userId));
  if (!(await client.query(`
    UPDATE ci_grants SET revoked_at = COALESCE(revoked_at, clock_timestamp()) WHERE project_id = $1 AND id = $2
  `, [projectId, grantId])).rowCount) throw new ProjectError(404, "Grant not found");
}
