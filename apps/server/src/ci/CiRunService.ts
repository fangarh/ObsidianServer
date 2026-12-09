import { randomUUID } from "node:crypto";
import type { ProjectId } from "@project-memory/contracts/ids";
import { prReviewProfile } from "@project-memory/contracts/pr-review";
import { RegistrationScope, WorkerScope } from "@project-memory/contracts/repository-analysis";
import type { AnalysisCompletion, AnalysisInput, RegistrationRequest } from "@project-memory/contracts/repository-analysis";
import type { Pool, PoolClient } from "pg";
import { hermesRepositoryProfile } from "../../../worker/src/analysis/HermesClient.ts";
import { ProjectAccessPolicy, ProjectError } from "../access/ProjectAccessPolicy.ts";
import { inTransaction } from "../db/Pool.ts";
import type { DocumentRepository } from "../documents/DocumentRepository.ts";
import { lockProjectMemberRole } from "../projects/ProjectRepository.ts";
import { ciBinding, ciGrant, forbidden } from "./CiGrants.ts";
import { documentCheck, GeneratedDocumentPublisher } from "./GeneratedDocumentPublisher.ts";
import type { Base, Target } from "./GeneratedDocumentPublisher.ts";
import type { RepositorySnapshot } from "./RepositorySnapshot.ts";

type Run = {
  id: string; projectId: ProjectId; bindingVersion: number; generation: number; request: RegistrationRequest;
  status: "queued" | "running" | "succeeded" | "failed"; result: unknown; registrationGrantId: string;
  workerGrantId: string | null; leaseId: string | null; leaseActive: boolean | null; bases: Base[] | null;
};
const columns = `id, project_id AS "projectId", binding_version AS "bindingVersion", generation, request,
  status, result, registration_grant_id AS "registrationGrantId", worker_grant_id AS "workerGrantId",
  lease_id AS "leaseId", lease_until > clock_timestamp() AS "leaseActive", bases`;
const conflict = (message: string) => new ProjectError(409, message);
const missing = () => new ProjectError(404, "Run not found");
const receipt = ({ id, request, status, result }: Run) => ({ id, request, status, result });

export async function lockCiProject(client: PoolClient, projectId: ProjectId) {
  await client.query("SELECT pg_advisory_xact_lock(150242, hashtext($1::text))", [projectId]);
}

export function withinRegistrationScope(grant: Awaited<ReturnType<typeof ciGrant>>,
  request: Omit<RegistrationRequest, "commitSha" | "mode"> & { mode: RegistrationRequest["mode"] | "pr-review" }) {
  const { job, logBase, modes, ref } = RegistrationScope.parse(grant.scope);
  return grant.projectId === request.projectId && grant.profileVersion === request.profileVersion &&
    job === request.job && ref === request.ref && modes.includes(request.mode) &&
    request.logUrl === `${logBase}${request.externalId}/`;
}

export class CiRunService {
  readonly #pool: Pool;
  readonly #documents: DocumentRepository;
  readonly #snapshots: RepositorySnapshot;
  readonly #publisher: GeneratedDocumentPublisher;

  constructor(pool: Pool, documents: DocumentRepository, snapshots: RepositorySnapshot, publisher: GeneratedDocumentPublisher) {
    this.#pool = pool;
    this.#documents = documents;
    this.#snapshots = snapshots;
    this.#publisher = publisher;
  }

  register(token: string, input: RegistrationRequest) {
    const request = { ...input, projectId: input.projectId.toLowerCase() as ProjectId };
    return inTransaction(this.#pool, async (client) => {
      const grant = await ciGrant(client, token, "register");
      if (!withinRegistrationScope(grant, request)) throw forbidden();
      const binding = await ciBinding(client, request.projectId);
      if (!binding || grant.bindingVersion !== binding.version || request.repository.provider !== binding.provider ||
          request.repository.repositoryId !== binding.repositoryId || request.ref !== `refs/heads/${binding.defaultBranch}`) {
        throw forbidden();
      }

      await lockCiProject(client, request.projectId);
      await ciGrant(client, token, "register");
      const keyFields = [request.projectId, request.mode, request.commitSha, request.profileVersion];
      const { rows: [existing] } = await client.query<Run>(`
        SELECT ${columns} FROM ci_runs WHERE (project_id, mode, commit_sha, profile_version) = ($1, $2, $3, $4)
      `, keyFields);
      if (existing) {
        if (existing.bindingVersion !== binding.version || existing.request.job !== request.job) throw conflict("Run binding changed");
        return { existing: true, run: receipt(existing) };
      }
      const duplicate = await client.query("SELECT 1 FROM ci_runs WHERE (project_id, job, external_id) = ($1, $2, $3)",
        [request.projectId, request.job, request.externalId]);
      if (duplicate.rowCount) throw conflict("CI run ID already used");
      const source = this.#snapshots.source(binding);
      if (await this.#snapshots.head(source, request.ref) !== request.commitSha) throw conflict("Snapshot is not the bound branch head");
      await ciGrant(client, token, "register");
      const { rows: [head] } = await client.query<{ generation: number }>(`
        INSERT INTO ci_repository_heads (project_id, binding_version, commit_sha, generation) VALUES ($1, $2, $3, 1)
        ON CONFLICT (project_id) DO UPDATE SET binding_version = EXCLUDED.binding_version, commit_sha = EXCLUDED.commit_sha,
          generation = ci_repository_heads.generation +
            CASE WHEN (ci_repository_heads.binding_version, ci_repository_heads.commit_sha) <>
              (EXCLUDED.binding_version, EXCLUDED.commit_sha) THEN 1 ELSE 0 END
        RETURNING generation
      `, [request.projectId, binding.version, request.commitSha]);
      const { rows: [run] } = await client.query<Run>(`
        INSERT INTO ci_runs (project_id, mode, commit_sha, profile_version, binding_version, generation, request,
          registration_grant_id, job, external_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${columns}
      `, [...keyFields, binding.version, head.generation, JSON.stringify(request), grant.id, request.job, request.externalId]);
      return { existing: false, run: receipt(run) };
    });
  }

  status(token: string, id: string) {
    return inTransaction(this.#pool, async (client) => {
      const grant = await ciGrant(client, token, "register");
      const binding = await ciBinding(client, grant.projectId);
      const { rows: [run] } = await client.query<Run>(`
        SELECT ${columns} FROM ci_runs WHERE project_id = $1 AND id = $2
      `, [grant.projectId, id]);
      if (!run || grant.bindingVersion !== binding?.version || !withinRegistrationScope(grant, run.request)) throw missing();
      return receipt(run);
    });
  }

  async review(client: PoolClient, projectId: ProjectId, userId: string, id: string) {
    const binding = await ciBinding(client, projectId);
    ProjectAccessPolicy.assertMaintainsProject(binding && await lockProjectMemberRole(client, projectId, userId));
    const { rows: [run] } = await client.query<Run & { completion: unknown }>(`
      SELECT ${columns}, completion FROM ci_runs WHERE project_id = $1 AND id = $2
    `, [projectId, id]);
    if (!run) throw missing();
    return { ...receipt(run), completion: run.completion };
  }

  async claim(token: string) {
    const claim = await inTransaction(this.#pool, async (client) => {
      const grant = await ciGrant(client, token, "work");
      if (grant.profileVersion === prReviewProfile) throw forbidden();
      const binding = await ciBinding(client, grant.projectId);
      if (!binding || binding.version !== grant.bindingVersion) throw forbidden();
      const { rows: [run] } = await client.query<Run>(`
        SELECT ${columns} FROM ci_runs
        WHERE project_id = $1 AND profile_version = $2 AND binding_version = $3
          AND (status = 'queued' OR (status = 'running' AND lease_until <= clock_timestamp()))
        ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
      `, [grant.projectId, grant.profileVersion, binding.version]);
      if (!run) return;
      const { targets } = WorkerScope.parse(grant.scope);
      const baseList = [];
      for (const { key } of targets) {
        const head = await this.#documents.readHead(client, run.projectId, key);
        const check = await documentCheck({ client, projectId: run.projectId }, key);
        baseList.push({ key, expectedRevisionId: head?.archived ? null : head?.revisionId ?? null, check });
      }
      const leaseId = randomUUID();
      await client.query(`
        UPDATE ci_runs SET status = 'running', worker_grant_id = $2, lease_id = $3,
          lease_until = clock_timestamp() + $5::integer * interval '1 minute', bases = $4 WHERE id = $1
      `, [run.id, grant.id, leaseId, JSON.stringify(baseList.map(({ key, expectedRevisionId }) => ({ key, expectedRevisionId }))),
        run.request.profileVersion === hermesRepositoryProfile ? 10 : 5]);
      return { run, leaseId, targets, baseList };
    });
    if (!claim) return null;
    const { run, leaseId, targets, baseList } = claim;
    try {
      const input = await this.#input(run.request, targets, baseList);
      return { id: run.id, leaseId, input };
    } catch (error) {
      if (!(error instanceof ProjectError) || error.statusCode !== 503) throw error;
      const { rows: [saved] } = await this.#pool.query<Run>(`
        UPDATE ci_runs SET status = 'failed', result = '{"reason":"source_unavailable"}', lease_id = NULL, lease_until = NULL
        WHERE id = $1 AND lease_id = $2 AND lease_until > clock_timestamp() RETURNING ${columns}
      `, [run.id, leaseId]);
      return saved ? { id: run.id, failure: "source_unavailable" } : null;
    }
  }

  async #input(
    request: RegistrationRequest, targets: Target[],
    bases: (Base & { check?: Awaited<ReturnType<typeof documentCheck>> })[],
  ): Promise<AnalysisInput> {
    const { projectId, commitSha, mode, profileVersion } = request;
    const source = this.#snapshots.source(request.repository);
    const index = await this.#snapshots.index(source, commitSha);
    const files = await this.#snapshots.files(source, commitSha, index);
    const previousIndexes = new Map<string, ReadonlyMap<string, string>>();
    const scoped = [];
    for (const { key, kind } of targets) {
      const { expectedRevisionId, check } = bases.find((base) => base.key === key)!;
      const paths = check?.sources.flatMap((evidence) => evidence.type === "repository" ? [evidence.path] : []) ?? [];
      let previous = check && previousIndexes.get(check.commitSha);
      if (check && !previous) {
        previous = await this.#snapshots.index(source, check.commitSha);
        previousIndexes.set(check.commitSha, previous);
      }
      scoped.push({ key, kind, expectedRevisionId,
        changedPaths: files.map(({ path }) => path).filter((path) => index.get(path) !== previous?.get(path)),
        removedPaths: [...new Set(paths.filter((path) => !index.has(path)))],
      });
    }
    return { projectId, commitSha, mode, profileVersion, files, targets: scoped };
  }

  finish(token: string, id: string, leaseId: string, completion: AnalysisCompletion) {
    return inTransaction(this.#pool, async (client) => {
      const grant = await ciGrant(client, token, "work", true);
      if (grant.profileVersion === prReviewProfile) throw forbidden();
      const binding = await ciBinding(client, grant.projectId);
      await lockCiProject(client, grant.projectId);
      const { rows: [run] } = await client.query<Run & { exact: boolean }>(`
        SELECT ${columns}, completion = $3::jsonb AS exact FROM ci_runs WHERE project_id = $1 AND id = $2 FOR UPDATE
      `, [grant.projectId, id, JSON.stringify(completion)]);
      if (!run || run.workerGrantId !== grant.id || grant.profileVersion !== run.request.profileVersion) throw missing();
      if (run.leaseId !== leaseId) throw conflict("Lease changed");
      if (run.result) {
        if (!grant.active) throw forbidden();
        if (!run.exact) throw conflict("Run already completed");
        return receipt(run);
      }
      if (!run.leaseActive) throw conflict("Lease expired");
      if (run.request.profileVersion === hermesRepositoryProfile &&
          (completion.hermes?.callId !== leaseId || (completion.status === "analyzed" && !completion.hermes.completionId))) {
        throw new ProjectError(422, "Invalid Hermes receipt");
      }

      const save = async (status: Run["status"], result: unknown) => {
        const { rows: [finished] } = await client.query<Run>(`
          UPDATE ci_runs SET status = $2, result = $3, completion = $4 WHERE id = $1 RETURNING ${columns}
        `, [id, status, JSON.stringify(completion.hermes ? { ...result as object, hermes: completion.hermes } : result),
          JSON.stringify(completion)]);
        return receipt(finished);
      };
      const authority = async () => {
        const worker = await ciGrant(client, token, "work", true);
        const registration = await client.query(`
          SELECT 1 FROM ci_grants WHERE id = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE
        `, [run.registrationGrantId]);
        if (!worker.active || !registration.rowCount) return "grant_inactive";
        const generation = await client.query(`
          SELECT 1 FROM ci_repository_heads WHERE (project_id, binding_version, generation, commit_sha) = ($1, $2, $3, $4)
        `, [grant.projectId, run.bindingVersion, run.generation, run.request.commitSha]);
        if (binding?.version !== run.bindingVersion || grant.bindingVersion !== binding.version || !generation.rowCount ||
            binding.provider !== run.request.repository.provider || binding.repositoryId !== run.request.repository.repositoryId ||
            run.request.ref !== `refs/heads/${binding.defaultBranch}`) return "stale_snapshot";
        const source = this.#snapshots.source(binding);
        if (await this.#snapshots.head(source, run.request.ref) !== run.request.commitSha) return "stale_snapshot";
      };

      await client.query("SAVEPOINT ci_publication");
      try {
        const reason = await authority();
        if (reason) return save("failed", { reason });
        if (completion.status === "failed") return save("failed", { reason: completion.reason });
        const { output } = completion;
        if (output.commitSha !== run.request.commitSha || output.profileVersion !== run.request.profileVersion) {
          return save("failed", { reason: "invalid_analysis_output" });
        }
        const { targets } = WorkerScope.parse(grant.scope);
        const documents = await this.#publisher.publish({ client, projectId: grant.projectId }, id,
          run.request, targets, run.bases ?? [], output.candidates);
        const late = await authority();
        if (late) {
          await client.query("ROLLBACK TO SAVEPOINT ci_publication");
          return save("failed", { reason: late });
        }
        return save("succeeded", { documents });
      } catch (error) {
        if (!(error instanceof ProjectError) || error.statusCode !== 503) throw error;
        await client.query("ROLLBACK TO SAVEPOINT ci_publication");
        return save("failed", { reason: "source_unavailable" });
      }
    });
  }
}
