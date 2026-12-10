import { randomUUID } from "node:crypto";
import { CommitSha } from "@project-memory/contracts/ids";
import type { ProjectId } from "@project-memory/contracts/ids";
import { prReviewProfile } from "@project-memory/contracts/pr-review";
import type { PromptVersionId } from "@project-memory/contracts/prompts";
import {
  documentationProfile, documentationProfileVersions, hermesRepositoryResearchProfile, RegistrationScope,
  usesDocumentationCheckpoints, usesRepositoryResearch, WorkerScope,
} from "@project-memory/contracts/repository-analysis";
import type { AnalysisCandidate, AnalysisCompletion, AnalysisInput, RegistrationRequest } from "@project-memory/contracts/repository-analysis";
import type { Pool, PoolClient } from "pg";
import { hermesRepositoryProfile } from "../../../worker/src/analysis/HermesClient.ts";
import { ProjectAccessPolicy, ProjectError } from "../access/ProjectAccessPolicy.ts";
import { inTransaction } from "../db/Pool.ts";
import type { DocumentRepository } from "../documents/DocumentRepository.ts";
import { lockProjectMemberRole } from "../projects/ProjectRepository.ts";
import { selectModelPrompt, selectModelPromptVersion } from "../prompts/ModelPrompts.ts";
import { ciBinding, ciGrant, forbidden } from "./CiGrants.ts";
import {
  documentationAttempt, documentationFailures, documentationPlan, saveDocumentationAttempt, saveDocumentationPlan,
} from "./DocumentationCheckpoints.ts";
import type { DocumentationPlan } from "./DocumentationCheckpoints.ts";
import { assembleDocumentationCandidate, planDocumentationSteps, verifyDocumentationStep } from "./DocumentationSteps.ts";
import { documentCheck, GeneratedDocumentPublisher } from "./GeneratedDocumentPublisher.ts";
import type { Base, Check, Target } from "./GeneratedDocumentPublisher.ts";
import type { RepositorySnapshot } from "./RepositorySnapshot.ts";
import { buildRepositoryResearch, repositoryResearchBudget } from "./RepositoryResearch.ts";
import { RepositoryResearchIndex } from "./RepositoryResearchIndex.ts";

type Run = {
  id: string; projectId: ProjectId; bindingVersion: number; generation: number; request: RegistrationRequest;
  status: "queued" | "running" | "succeeded" | "failed"; result: unknown; registrationGrantId: string;
  workerGrantId: string | null; leaseId: string | null; leaseActive: boolean | null; bases: Base[] | null;
  promptVersionId: PromptVersionId | null;
};
type SnapshotBaseline = Pick<Check, "commitSha" | "sources">;
type InputBase = Base & { baseline?: SnapshotBaseline; fromApprovedProposal: boolean };
const columns = `id, project_id AS "projectId", binding_version AS "bindingVersion", generation, request,
  status, result, registration_grant_id AS "registrationGrantId", worker_grant_id AS "workerGrantId",
  lease_id AS "leaseId", lease_until > clock_timestamp() AS "leaseActive", bases,
  model_prompt_version_id AS "promptVersionId"`;
const conflict = (message: string) => new ProjectError(409, message);
const missing = () => new ProjectError(404, "Run not found");
const receipt = ({ id, request, status, result, promptVersionId }: Run) => ({ id, request, status, result,
  ...(promptVersionId ? { promptVersionId } : {}) });

const progress = (plan: DocumentationPlan, added = 0) => ({ completed: plan.completed.length + added, total: plan.steps.length });
const resumableDocumentationFailures = new Set(["analysis_timeout", "analysis_failed", "invalid_analysis_output", "source_unavailable"]);

function documentationInput(request: RegistrationRequest, plan: DocumentationPlan): AnalysisInput {
  const { projectId, commitSha, mode, profileVersion } = request;
  const step = plan.steps[plan.completed.length];
  if (!step) throw conflict("Documentation plan is complete");
  return { projectId, commitSha, mode, profileVersion, files: [], targets: [plan.target], documentationStep: step };
}

function promptPurpose({ mode, profileVersion }: RegistrationRequest) {
  const page = documentationProfile(profileVersion);
  if (page) return page.purpose;
  if (profileVersion === hermesRepositoryResearchProfile) {
    return mode === "bootstrap" ? "repository-bootstrap" : "repository-refresh";
  }
  if (profileVersion === hermesRepositoryProfile) {
    return mode === "bootstrap" ? "repository-bootstrap-v1" : "repository-refresh-v1";
  }
}

export async function lockCiProject(client: PoolClient, projectId: ProjectId) {
  await client.query("SELECT pg_advisory_xact_lock(150242, hashtext($1::text))", [projectId]);
}

async function publishedAnalysisBaseline(client: PoolClient, projectId: ProjectId, key: Base["key"],
  revisionId: NonNullable<Base["expectedRevisionId"]>, bindingVersion: number,
) {
  // Follow the CI recorder on the published revision or its approved proposal.
  const { rows: [baseline] } = await client.query<SnapshotBaseline>(`
    SELECT run.commit_sha AS "commitSha", COALESCE(proposal.content, published.content)->'sources' AS sources
    FROM document_revisions published
    LEFT JOIN document_revisions proposal ON (proposal.project_id, proposal.key, proposal.id) =
      (published.project_id, published.key, published.published_from_proposal_id) AND proposal.status = 'proposed'
    JOIN ci_runs run ON (run.project_id, run.id) =
      (published.project_id, COALESCE(proposal.recorded_by_ci_run_id, published.recorded_by_ci_run_id))
    WHERE (published.project_id, published.key, published.id) = ($1, $2, $3)
      AND published.status = 'published'
      AND run.binding_version = $4 AND run.status = 'succeeded'
  `, [projectId, key, revisionId, bindingVersion]);
  return baseline;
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
  readonly #researchBudgetBytes?: number;
  readonly #researchIndex: RepositoryResearchIndex;

  constructor(pool: Pool, documents: DocumentRepository, snapshots: RepositorySnapshot, publisher: GeneratedDocumentPublisher,
    researchBudgetBytes?: number,
  ) {
    this.#pool = pool;
    this.#documents = documents;
    this.#snapshots = snapshots;
    this.#publisher = publisher;
    this.#researchBudgetBytes = researchBudgetBytes;
    this.#researchIndex = new RepositoryResearchIndex(snapshots);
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
      const purpose = promptPurpose(request);
      const prompt = purpose && await selectModelPrompt(client, purpose);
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
          registration_grant_id, job, external_id, model_prompt_version_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${columns}
      `, [...keyFields, binding.version, head.generation, JSON.stringify(request), grant.id, request.job, request.externalId,
        prompt?.versionId ?? null]);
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

  async listDocumentationRuns(client: PoolClient, projectId: ProjectId, userId: string) {
    const binding = await ciBinding(client, projectId);
    ProjectAccessPolicy.assertMaintainsProject(binding && await lockProjectMemberRole(client, projectId, userId));
    const { rows } = await client.query<{
      id: string; profileVersion: string; commitSha: string; status: Run["status"];
      result: { reason?: string; documents?: { key: string; status: string; revisionId?: string }[] } | null;
      total: number | null; completed: number;
    }>(`
      SELECT id, profile_version AS "profileVersion", commit_sha AS "commitSha", status, result,
        jsonb_array_length(p.steps) AS total,
        (SELECT count(*)::integer FROM ci_documentation_attempts a WHERE a.run_id = ci_runs.id AND a.candidate IS NOT NULL) AS completed
      FROM ci_runs LEFT JOIN ci_documentation_plans p ON p.run_id = ci_runs.id
      WHERE project_id = $1 AND binding_version = $2 AND profile_version = ANY($3::text[])
      ORDER BY created_at DESC, id DESC LIMIT 12
    `, [projectId, binding!.version, documentationProfileVersions]);
    return { runs: rows.map(({ result, total, completed, ...row }) => {
      const { key: documentKey } = documentationProfile(row.profileVersion)!;
      const proposalRevisionId = result?.documents?.find(({ key, status }) => key === documentKey && status === "proposed")?.revisionId;
      return { ...row, documentKey, ...(proposalRevisionId ? { proposalRevisionId } : {}),
        ...(total === null ? {} : { progress: { total, completed } }),
        ...(result?.reason ? { reason: result.reason } : {}),
        ...(row.status === "failed" && usesDocumentationCheckpoints(row.profileVersion) &&
          resumableDocumentationFailures.has(result?.reason ?? "") ? { canResume: true } : {}) };
    }) };
  }

  async resumeDocumentationRun(client: PoolClient, projectId: ProjectId, userId: string, id: string) {
    const binding = await ciBinding(client, projectId);
    ProjectAccessPolicy.assertMaintainsProject(binding && await lockProjectMemberRole(client, projectId, userId));
    await lockCiProject(client, projectId);
    const { rows: [run] } = await client.query<Run & { reason: string | null }>(`
      SELECT ${columns}, result->>'reason' AS reason FROM ci_runs WHERE project_id = $1 AND id = $2 FOR UPDATE
    `, [projectId, id]);
    if (!run || !usesDocumentationCheckpoints(run.request.profileVersion)) throw missing();
    if (run.status === "queued" || run.status === "running") return receipt(run);
    if (run.status !== "failed" || !resumableDocumentationFailures.has(run.reason ?? "")) throw conflict("Run cannot resume");
    const authorized = await client.query(`
      SELECT 1 FROM ci_grants g JOIN ci_repository_heads h ON h.project_id = g.project_id
      WHERE g.id = $1 AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
        AND (h.binding_version, h.generation, h.commit_sha) = ($2, $3, $4) FOR SHARE OF g
    `, [run.registrationGrantId, run.bindingVersion, run.generation, run.request.commitSha]);
    if (binding?.version !== run.bindingVersion || !authorized.rowCount ||
        await this.#snapshots.head(this.#snapshots.source(binding), run.request.ref) !== run.request.commitSha) {
      throw conflict("Run snapshot or grant changed");
    }
    await client.query(`UPDATE ci_documentation_plans SET retry_after = clock_timestamp() WHERE run_id = $1`, [id]);
    const { rows: [queued] } = await client.query<Run>(`
      UPDATE ci_runs SET status = 'queued', result = NULL, completion = NULL, lease_id = NULL, lease_until = NULL
      WHERE id = $1 RETURNING ${columns}
    `, [id]);
    return receipt(queued);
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
      const purpose = promptPurpose(run.request);
      const prompt = purpose && run.promptVersionId ? await selectModelPromptVersion(client, purpose, run.promptVersionId) : undefined;
      const research = usesRepositoryResearch(run.request.profileVersion);
      const { targets } = WorkerScope.parse(grant.scope);
      const checkpointed = usesDocumentationCheckpoints(run.request.profileVersion);
      const plan = checkpointed ? await documentationPlan(client, run.id) : undefined;
      const baseList: InputBase[] = [];
      for (const { key } of plan ? [] : targets) {
        const head = await this.#documents.readHead(client, run.projectId, key);
        const expectedRevisionId = head?.archived ? null : head?.revisionId ?? null;
        const check = await documentCheck({ client, projectId: run.projectId }, key);
        const checkMatches = check?.state === "verified" && check.revisionId === expectedRevisionId &&
          check.bindingVersion === run.bindingVersion;
        const approved = run.request.mode === "refresh" && expectedRevisionId &&
          (research ? !checkMatches : check?.revisionId !== expectedRevisionId)
          ? await publishedAnalysisBaseline(client, run.projectId, key, expectedRevisionId, run.bindingVersion) : undefined;
        const baseline = research ? (run.request.mode === "refresh" ? approved ?? (checkMatches ? check : undefined) : undefined)
          : approved ?? check;
        baseList.push({ key, expectedRevisionId, baseline, fromApprovedProposal: approved !== undefined,
          ...(research && baseline ? { baseSha: CommitSha.parse(baseline.commitSha) } : {}) });
      }
      const leaseId = randomUUID();
      await client.query(`
        UPDATE ci_runs SET status = 'running', worker_grant_id = $2, lease_id = $3,
          lease_until = clock_timestamp() + $5::integer * interval '1 minute', bases = COALESCE($4::jsonb, bases) WHERE id = $1
      `, [run.id, grant.id, leaseId, plan ? null : JSON.stringify(baseList.map(({ key, expectedRevisionId, baseSha }) =>
        ({ key, expectedRevisionId, baseSha }))), purpose ? 10 : 5]);
      return { run, leaseId, targets, baseList, prompt, checkpointed, plan };
    });
    if (!claim) return null;
    const { run, leaseId, targets, baseList, prompt, checkpointed, plan } = claim;
    const workerInput = (input: AnalysisInput) => ({ id: run.id, leaseId, input: { ...input, ...(prompt ? { prompt } : {}) } });
    if (plan) return workerInput(documentationInput(run.request, plan));
    try {
      const input = await this.#input(run.request, targets, baseList);
      if (!checkpointed) return workerInput(input);
      const steps = planDocumentationSteps(input, targets[0]?.researchHints);
      if (!steps.length) throw new ProjectError(503, "Documentation source unavailable");
      return inTransaction(this.#pool, async (client) => {
        const held = await client.query(`
          SELECT 1 FROM ci_runs WHERE id = $1 AND status = 'running' AND lease_id = $2 AND lease_until > clock_timestamp()
          FOR UPDATE
        `, [run.id, leaseId]);
        if (!held.rowCount) return null;
        const target = input.targets[0];
        await saveDocumentationPlan(client, run.id, target, steps);
        return workerInput(documentationInput(run.request, { target, steps, completed: [] }));
      });
    } catch (error) {
      if (!(error instanceof ProjectError) || error.statusCode !== 503) throw error;
      const { rows: [saved] } = await this.#pool.query<Run>(`
        UPDATE ci_runs SET status = 'failed', result = '{"reason":"source_unavailable"}', lease_id = NULL, lease_until = NULL
        WHERE id = $1 AND lease_id = $2 AND lease_until > clock_timestamp() RETURNING ${columns}
      `, [run.id, leaseId]);
      return saved ? { id: run.id, failure: "source_unavailable" } : null;
    }
  }

  async #input(request: RegistrationRequest, targets: Target[], bases: InputBase[]): Promise<AnalysisInput> {
    const { projectId, commitSha, mode, profileVersion } = request;
    const researchProfile = usesRepositoryResearch(profileVersion);
    const page = documentationProfile(profileVersion);
    const source = this.#snapshots.source(request.repository);
    const index = await this.#snapshots.index(source, commitSha);
    const hints = targets.flatMap(({ researchHints }) => researchHints ?? []);
    const selected = researchProfile && (page || hints.length > 0)
      ? await this.#researchIndex.select(projectId, source, commitSha, [...hints, ...(page?.queries ?? [])])
      : undefined;
    const files = selected ? selected.files : await this.#snapshots.files(source, commitSha, index);
    const previousIndexes = new Map<string, Promise<ReadonlyMap<string, string>>>([[commitSha, Promise.resolve(index)]]);
    const scoped = [];
    for (const { key, kind } of targets) {
      const { expectedRevisionId, baseline, fromApprovedProposal } = bases.find((base) => base.key === key)!;
      const paths = baseline?.sources.flatMap((evidence) => evidence.type === "repository" &&
        (!researchProfile || evidence.commitSha === baseline.commitSha) ? [evidence.path] : []) ?? [];
      let previous: ReadonlyMap<string, string> | undefined;
      if (baseline) {
        let pending = previousIndexes.get(baseline.commitSha);
        if (!pending) {
          pending = this.#snapshots.index(source, baseline.commitSha);
          previousIndexes.set(baseline.commitSha, pending);
        }
        try {
          previous = await pending;
        } catch (error) {
          if ((!fromApprovedProposal && !researchProfile) || !(error instanceof ProjectError) || error.statusCode !== 503) throw error;
        }
      }
      scoped.push({ key, kind, expectedRevisionId,
        changedPaths: files.map(({ path }) => path).filter((path) => index.get(path) !== previous?.get(path)),
        removedPaths: [...new Set(paths.filter((path) => !index.has(path)))],
      });
    }
    if (!researchProfile) return { projectId, commitSha, mode, profileVersion, files, targets: scoped };

    const prior = bases.flatMap(({ key, baseSha }) => baseSha ? [{ key, baseSha }] : []);
    // The full research is local to the planner for checkpointed profiles. Each lease sends only its small packet.
    const budget = usesDocumentationCheckpoints(profileVersion) ? repositoryResearchBudget : this.#researchBudgetBytes;
    const research = await buildRepositoryResearch(this.#snapshots, source, commitSha, files, prior, budget,
      selected ? selected.files.map(({ path }) => path) : []);
    research.limited ||= index.size > files.length || Boolean(selected && selected.limited) ||
      (mode === "refresh" && prior.length < targets.length);
    return { projectId, commitSha, mode, profileVersion, files: [], targets: scoped, research };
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
      if (!run || grant.profileVersion !== run.request.profileVersion) throw missing();
      const checkpointed = usesDocumentationCheckpoints(run.request.profileVersion);
      const attempt = checkpointed ? await documentationAttempt(client, id, grant.id, leaseId, completion) : undefined;
      if (attempt) {
        if (!grant.active) throw forbidden();
        if (!attempt.exact) throw conflict("Documentation step already completed");
        return attempt.receipt;
      }
      if (run.workerGrantId !== grant.id) throw missing();
      if (run.leaseId !== leaseId) throw conflict("Lease changed");
      if (run.result) {
        if (!grant.active) throw forbidden();
        if (!run.exact) throw conflict("Run already completed");
        return receipt(run);
      }
      if (!run.leaseActive) throw conflict("Lease expired");
      if (promptPurpose(run.request) &&
          (completion.hermes?.callId !== leaseId || (completion.status === "analyzed" && !completion.hermes.completionId))) {
        throw new ProjectError(422, "Invalid Hermes receipt");
      }

      const plan = checkpointed ? await documentationPlan(client, id) : undefined;
      if (checkpointed && (!plan || !plan.steps[plan.completed.length])) throw conflict("Documentation step unavailable");
      const save = async (status: Run["status"], result?: object, candidate?: AnalysisCandidate) => {
        const queued = status === "queued";
        const { rows: [finished] } = await client.query<Run>(`
          UPDATE ci_runs SET status = $2, result = $3, completion = $4,
            lease_id = CASE WHEN $2 = 'queued' THEN NULL ELSE lease_id END,
            lease_until = CASE WHEN $2 = 'queued' THEN NULL ELSE lease_until END
          WHERE id = $1 RETURNING ${columns}
        `, [id, status, queued ? null : JSON.stringify({ ...result, ...(completion.hermes ? { hermes: completion.hermes } : {}) }),
          queued ? null : JSON.stringify(completion)]);
        const response = { ...receipt(finished), ...(plan ? { progress: progress(plan, candidate ? 1 : 0) } : {}) };
        if (plan) await saveDocumentationAttempt(client, { runId: id, grantId: grant.id, leaseId, position: plan.completed.length,
          completion, candidate, receipt: response });
        return response;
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
        if (completion.status === "failed") {
          if (plan && completion.reason !== "invalid_analysis_output" &&
              await documentationFailures(client, id, plan.completed.length) === 0) return save("queued");
          return save("failed", { reason: completion.reason });
        }
        const { output } = completion;
        if (output.commitSha !== run.request.commitSha || output.profileVersion !== run.request.profileVersion) {
          return save("failed", { reason: "invalid_analysis_output" });
        }
        let candidates = output.candidates;
        let checkpoint: AnalysisCandidate | undefined;
        if (plan) {
          const position = plan.completed.length;
          checkpoint = candidates[0];
          if (!checkpoint || candidates.length !== 1 || !verifyDocumentationStep(plan.target, plan.steps[position], checkpoint)) {
            return save("failed", { reason: "invalid_analysis_output" });
          }
          if (position + 1 < plan.steps.length) return save("queued", undefined, checkpoint);
          const title = documentationProfile(run.request.profileVersion)!.title;
          const collected = [...plan.completed, checkpoint];
          const document = assembleDocumentationCandidate(plan.target, title,
            plan.steps.map((input, index) => ({ input, candidate: collected[index] })));
          if (!document) return save("failed", { reason: "insufficient_evidence" }, checkpoint);
          candidates = [document];
        }
        const { targets } = WorkerScope.parse(grant.scope);
        const documents = await this.#publisher.publish({ client, projectId: grant.projectId }, id,
          run.request, targets, run.bases ?? [], candidates);
        const late = await authority();
        if (late) {
          await client.query("ROLLBACK TO SAVEPOINT ci_publication");
          return save("failed", { reason: late });
        }
        return save("succeeded", { documents }, checkpoint);
      } catch (error) {
        if (!(error instanceof ProjectError) || error.statusCode !== 503) throw error;
        await client.query("ROLLBACK TO SAVEPOINT ci_publication");
        return save("failed", { reason: "source_unavailable" });
      }
    });
  }
}
