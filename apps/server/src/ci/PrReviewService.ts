import { randomUUID } from "node:crypto";
import type { ProjectId } from "@project-memory/contracts/ids";
import type { PromptVersionId } from "@project-memory/contracts/prompts";
import { ReviewWorkerScope, prReviewProfile, reviewKey } from "@project-memory/contracts/pr-review";
import type { PrReviewRequest, ReviewClaim, ReviewCompletion, ReviewDiff } from "@project-memory/contracts/pr-review";
import { RegistrationScope } from "@project-memory/contracts/repository-analysis";
import type { Pool, PoolClient } from "pg";
import { CiReportWriter } from "../../../worker/src/review/CiReportWriter.ts";
import type { ReviewPosition, StoredReview } from "../../../worker/src/review/CiReportWriter.ts";
import { FindingEvidenceValidator } from "../../../worker/src/review/FindingEvidenceValidator.ts";
import { ProjectAccessPolicy, ProjectError } from "../access/ProjectAccessPolicy.ts";
import { inTransaction } from "../db/Pool.ts";
import type { DocumentRepository } from "../documents/DocumentRepository.ts";
import { lockProjectMemberRole } from "../projects/ProjectRepository.ts";
import { selectModelPrompt, selectModelPromptVersion } from "../prompts/ModelPrompts.ts";
import { ciBinding, ciGrant, forbidden } from "./CiGrants.ts";
import { lockCiProject, withinRegistrationScope } from "./CiRunService.ts";
import type { RepositorySnapshot } from "./RepositorySnapshot.ts";

type Binding = Awaited<ReturnType<typeof ciBinding>>;
type Run = {
  id: string; bindingVersion: number; request: PrReviewRequest; diff: ReviewDiff; registrationGrantId: string;
  workerGrantId: string | null; leaseId: string | null; leaseActive: boolean | null;
  modelPromptVersionId: PromptVersionId | null;
  status: "queued" | "running" | "succeeded" | "failed"; result: StoredReview | null;
};
const columns = `id, binding_version AS "bindingVersion", request, diff, status, result,
  registration_grant_id AS "registrationGrantId", worker_grant_id AS "workerGrantId",
  lease_id AS "leaseId", lease_until > clock_timestamp() AS "leaseActive", model_prompt_version_id AS "modelPromptVersionId"`;
const missing = () => new ProjectError(404, "PR review not found");
const conflict = (message: string) => new ProjectError(409, message);

export class PrReviewService {
  readonly #pool: Pool;
  readonly #documents: DocumentRepository;
  readonly #snapshots: RepositorySnapshot;
  readonly #writer: CiReportWriter;
  readonly #validator = new FindingEvidenceValidator();

  constructor(pool: Pool, documents: DocumentRepository, snapshots: RepositorySnapshot, origin: string) {
    this.#pool = pool;
    this.#documents = documents;
    this.#snapshots = snapshots;
    this.#writer = new CiReportWriter(origin);
  }

  register(token: string, input: PrReviewRequest) {
    const request = { ...input, projectId: input.projectId.toLowerCase() as ProjectId };
    return inTransaction(this.#pool, async (client) => {
      const grant = await ciGrant(client, token, "register");
      if (!withinRegistrationScope(grant, request)) throw forbidden();
      const binding = await ciBinding(client, request.projectId);
      if (!this.#isBinding(binding, grant.bindingVersion, request)) throw forbidden();
      await lockCiProject(client, request.projectId);
      await ciGrant(client, token, "register");

      const key = [request.projectId, request.job, request.externalId];
      const { rows: [existing] } = await client.query<Run & { exact: boolean }>(`
        SELECT ${columns}, request = $4::jsonb AS exact FROM ci_pr_runs WHERE (project_id, job, external_id) = ($1,$2,$3)
      `, [...key, JSON.stringify(request)]);
      if (existing) {
        if (!existing.exact || existing.bindingVersion !== binding.version) throw conflict("CI PR build ID already used");
        return { existing: true, run: await this.#receipt(client, existing, binding) };
      }
      const source = this.#snapshots.source(binding);
      const current = await this.#snapshots.pullRequest(source, request.ref, request.pullRequestId);
      if (current.baseSha !== request.baseSha || current.headSha !== request.headSha) {
        throw conflict("PR snapshot does not match the repository mirror");
      }
      const diff = await this.#snapshots.reviewDiff(source, request);
      await ciGrant(client, token, "register");
      const { versionId } = await selectModelPrompt(client, "pr-review");
      const { rows: [run] } = await client.query<Run>(`
        INSERT INTO ci_pr_runs (project_id, job, external_id, binding_version, profile_version,
          pull_request_id, base_sha, head_sha, request, diff, registration_grant_id, model_prompt_version_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${columns}
      `, [...key, binding.version, request.profileVersion, request.pullRequestId, request.baseSha, request.headSha,
        JSON.stringify(request), JSON.stringify(diff), grant.id, versionId]);
      return { existing: false, run: await this.#receipt(client, run, binding) };
    });
  }

  #isBinding(binding: Binding, version: number, request: PrReviewRequest): binding is NonNullable<Binding> {
    return binding?.version === version && binding.provider === "gitea" && binding.provider === request.repository.provider &&
      binding.repositoryId === request.repository.repositoryId && request.ref === `refs/heads/${binding.defaultBranch}`;
  }

  async #snapshotPosition(run: Run, binding: Binding): Promise<ReviewPosition> {
    if (!this.#isBinding(binding, run.bindingVersion, run.request)) return "historical";
    try {
      const { ref, pullRequestId, baseSha, headSha } = run.request;
      const live = await this.#snapshots.pullRequest(this.#snapshots.source(binding), ref, pullRequestId);
      return live.headSha === headSha && live.baseSha === baseSha ? "current" : "historical";
    } catch (error) {
      if (error instanceof ProjectError && error.statusCode === 503) return "unverified";
      throw error;
    }
  }

  async #receipt(client: PoolClient, run: Run, binding: Binding) {
    const { id, request, status, result, bindingVersion, modelPromptVersionId } = run;
    let position = result?.atCompletion;
    if (position === "current") {
      position = await this.#snapshotPosition(run, binding);
      if (position === "current" && (status !== "succeeded" || (await this.#latest(client, request, bindingVersion))?.id !== id)) {
        position = "historical";
      }
    }
    return { id, request, key: reviewKey(request), repositoryBindingVersion: bindingVersion, status,
      ...(modelPromptVersionId && { promptVersionId: modelPromptVersionId }),
      result: result && this.#writer.write(request, result, position!) };
  }

  async #latest(client: PoolClient, request: Pick<PrReviewRequest, "projectId" | "job" | "profileVersion" | "pullRequestId" |
    "baseSha" | "headSha">, version: number) {
    const { rows: [run] } = await client.query<Run>(`
      SELECT ${columns} FROM ci_pr_runs WHERE (project_id, binding_version, profile_version, job, pull_request_id,
        base_sha, head_sha) = ($1,$2,$3,$4,$5,$6,$7) AND status = 'succeeded' AND result ->> 'atCompletion' = 'current'
      ORDER BY attempt DESC LIMIT 1
    `, [request.projectId, version, request.profileVersion, request.job, request.pullRequestId, request.baseSha, request.headSha]);
    return run;
  }

  status(token: string, id: string) {
    return inTransaction(this.#pool, async (client) => {
      const grant = await ciGrant(client, token, "register");
      const binding = await ciBinding(client, grant.projectId);
      const { rows: [run] } = await client.query<Run>(`SELECT ${columns} FROM ci_pr_runs WHERE project_id = $1 AND id = $2`,
        [grant.projectId, id]);
      if (!run || run.bindingVersion !== grant.bindingVersion || !this.#isBinding(binding, grant.bindingVersion, run.request) ||
          !withinRegistrationScope(grant, run.request)) throw missing();
      return this.#receipt(client, run, binding);
    });
  }

  current(token: string, pullRequestId: string) {
    return inTransaction(this.#pool, async (client) => {
      const grant = await ciGrant(client, token, "register");
      const { job, ref, modes } = RegistrationScope.parse(grant.scope);
      const binding = await ciBinding(client, grant.projectId);
      if (grant.profileVersion !== prReviewProfile || binding?.version !== grant.bindingVersion ||
          binding.provider !== "gitea" || !modes.includes("pr-review") ||
          ref !== `refs/heads/${binding.defaultBranch}`) throw missing();
      const { baseSha, headSha } = await this.#snapshots.pullRequest(this.#snapshots.source(binding), ref, pullRequestId);
      if (!baseSha || !headSha) throw missing();
      const run = await this.#latest(client, { projectId: grant.projectId, profileVersion: prReviewProfile,
        job, pullRequestId, baseSha, headSha }, binding.version);
      if (!run) throw missing();
      const receipt = await this.#receipt(client, run, binding);
      if (receipt.result?.position !== "current") throw missing();
      return receipt;
    });
  }

  async history(client: PoolClient, projectId: ProjectId, userId: string, id: string) {
    const binding = await ciBinding(client, projectId);
    ProjectAccessPolicy.assertMaintainsProject(binding && await lockProjectMemberRole(client, projectId, userId));
    const { rows: [run] } = await client.query<Run>(`SELECT ${columns} FROM ci_pr_runs WHERE project_id = $1 AND id = $2`,
      [projectId, id]);
    if (!run) throw missing();
    return this.#receipt(client, run, binding);
  }

  claim(token: string): Promise<ReviewClaim | undefined> {
    return inTransaction(this.#pool, async (client) => {
      const grant = await ciGrant(client, token, "work");
      const binding = await ciBinding(client, grant.projectId);
      if (!binding || binding.version !== grant.bindingVersion || grant.profileVersion !== prReviewProfile) throw forbidden();
      const { documentKeys } = ReviewWorkerScope.parse(grant.scope);
      const { rows: [run] } = await client.query<Run>(`
        SELECT ${columns} FROM ci_pr_runs WHERE project_id = $1 AND profile_version = $2 AND binding_version = $3
          AND (status = 'queued' OR (status = 'running' AND lease_until <= clock_timestamp()))
        ORDER BY attempt LIMIT 1 FOR UPDATE SKIP LOCKED
      `, [grant.projectId, grant.profileVersion, binding.version]);
      if (!run) return;
      const leaseId = randomUUID();
      const modelPrompt = run.modelPromptVersionId && await selectModelPromptVersion(client, "pr-review", run.modelPromptVersionId);
      await client.query(`UPDATE ci_pr_runs SET status = 'running', worker_grant_id = $2, lease_id = $3,
        lease_until = clock_timestamp() + interval '10 minutes' WHERE id = $1`, [run.id, grant.id, leaseId]);
      return { id: run.id, leaseId, request: run.request, diff: run.diff, documentKeys, ...(modelPrompt && { modelPrompt }) };
    });
  }

  finish(token: string, id: string, leaseId: string, completion: ReviewCompletion) {
    return inTransaction(this.#pool, async (client) => {
      const grant = await ciGrant(client, token, "work", true);
      if (grant.profileVersion !== prReviewProfile) throw forbidden();
      const binding = await ciBinding(client, grant.projectId);
      await lockCiProject(client, grant.projectId);
      const { rows: [run] } = await client.query<Run & { exact: boolean }>(`
        SELECT ${columns}, completion = $3::jsonb AS exact FROM ci_pr_runs WHERE project_id = $1 AND id = $2 FOR UPDATE
      `, [grant.projectId, id, JSON.stringify(completion)]);
      if (!run || run.workerGrantId !== grant.id) throw missing();
      if (run.leaseId !== leaseId) throw conflict("Lease changed");
      if (run.result) {
        if (!grant.active) throw forbidden();
        if (!run.exact) throw conflict("Run already completed");
        return this.#receipt(client, run, binding);
      }
      if (!run.leaseActive) throw conflict("Lease expired");

      const registration = await client.query(`SELECT 1 FROM ci_grants WHERE id = $1 AND revoked_at IS NULL
        AND expires_at > clock_timestamp() FOR SHARE`, [run.registrationGrantId]);
      const worker = await ciGrant(client, token, "work", true);
      const authorized = worker.active && registration.rowCount && this.#isBinding(binding, grant.bindingVersion, run.request);
      const result = await this.#result(client, run, completion, authorized ? ReviewWorkerScope.parse(grant.scope).documentKeys : [],
        authorized ? await this.#snapshotPosition(run, binding) : "historical");
      const { rows: [finished] } = await client.query<Run>(`
        UPDATE ci_pr_runs SET status = $2, result = $3, completion = $4 WHERE id = $1 RETURNING ${columns}
      `, [id, result.status, JSON.stringify(result.report), JSON.stringify(completion)]);
      return this.#receipt(client, finished, binding);
    });
  }

  async #result(client: PoolClient, run: Run, completion: ReviewCompletion,
    keys: ReviewClaim["documentKeys"], position: ReviewPosition): Promise<{ status: "succeeded" | "failed"; report: StoredReview }> {
    const planLines = run.diff.lines.filter(({ planOnly }) => planOnly).length;
    const reviewableLines = run.diff.lines.length - planLines;
    const report: StoredReview = { atCompletion: position, memory: { status: "unchecked", sources: [] },
      diffLimited: run.diff.limited, comparisonBaseSha: run.diff.comparisonBaseSha,
      changedLines: run.diff.lines.length, planLines, findings: [] };
    const fail = (reason: string) => ({ status: "failed" as const, report: { ...report, reason } });
    if (!keys.length) return fail("grant_inactive_or_binding_changed");
    if (completion.memory.status === "unchecked" || completion.memory.sources.some(({ key }) => !keys.includes(key))) {
      return fail("invalid_review_evidence");
    }
    const revisions = [];
    for (const { key, revisionId } of completion.memory.sources) {
      const revision = await this.#documents.getRevision(client, run.request.projectId, key, revisionId, false);
      if (!revision) return fail("invalid_review_evidence");
      revisions.push(revision);
    }
    const findings = this.#validator.validate(run.diff, completion.memory, revisions,
      completion.status === "analyzed" ? completion.output : { findings: [] });
    if (!findings || (completion.status === "analyzed" && (!revisions.length || !reviewableLines ||
        completion.hermes.callId !== run.leaseId))) return fail("invalid_review_evidence");
    report.memory = completion.memory;
    if (completion.status === "failed") return fail(completion.reason);
    if (completion.status === "limited") {
      if (revisions.length && (reviewableLines || (planLines && !run.diff.limited))) return fail("invalid_review_evidence");
      report.reason = !revisions.length && report.changedLines ? "memory_context_limited" : "no_reviewable_diff_lines";
    } else if (completion.status === "plan-only") {
      if (!revisions.length || !planLines || reviewableLines || run.diff.limited) return fail("invalid_review_evidence");
      report.reason = "future_plan_only";
    } else {
      report.findings = findings;
      report.hermes = completion.hermes;
    }
    return { status: "succeeded", report };
  }
}
