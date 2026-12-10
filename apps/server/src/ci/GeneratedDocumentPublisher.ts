import type { CommitSha } from "@project-memory/contracts/ids";
import type { DocumentRevision, SourceRef } from "@project-memory/contracts/knowledge";
import { documentationProfile, evidenceMarkdown, usesRepositoryResearch } from "@project-memory/contracts/repository-analysis";
import type { AnalysisCandidate, RegistrationRequest, WorkerScope } from "@project-memory/contracts/repository-analysis";
import type { z } from "zod";
import { ProjectError } from "../access/ProjectAccessPolicy.ts";
import type { DocumentRepository } from "../documents/DocumentRepository.ts";
import type { DocumentReadAccess, DocumentService } from "../documents/DocumentService.ts";
import { RepositoryEvidenceValidator } from "./RepositoryEvidenceValidator.ts";
import type { RepositorySnapshot } from "./RepositorySnapshot.ts";

export type Target = z.infer<typeof WorkerScope>["targets"][number];
export type Base = { key: Target["key"]; expectedRevisionId: DocumentRevision["id"] | null; baseSha?: CommitSha };
export type Check = {
  revisionId: DocumentRevision["id"]; commitSha: string; state: "verified" | "stale"; sources: SourceRef[]; bindingVersion: number;
};

export async function documentCheck({ client, projectId }: DocumentReadAccess, key: Target["key"]) {
  const { rows: [check] } = await client.query<Check>(`
    SELECT checks.revision_id AS "revisionId", checks.commit_sha AS "commitSha", checks.state, checks.sources,
           run.binding_version AS "bindingVersion"
    FROM ci_document_checks checks JOIN ci_runs run ON (run.project_id, run.id) = (checks.project_id, checks.run_id)
    WHERE checks.project_id = $1 AND checks.key = $2
  `, [projectId, key]);
  return check;
}

async function saveCheck(
  { client, projectId }: DocumentReadAccess, runId: string, commitSha: string, key: Target["key"],
  revisionId: DocumentRevision["id"], state: Check["state"], sources: SourceRef[],
) {
  await client.query(`
    INSERT INTO ci_document_checks (project_id, key, revision_id, run_id, commit_sha, state, sources)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (project_id, key) DO UPDATE SET revision_id = EXCLUDED.revision_id, run_id = EXCLUDED.run_id,
      commit_sha = EXCLUDED.commit_sha, checked_at = clock_timestamp(), state = EXCLUDED.state, sources = EXCLUDED.sources
  `, [projectId, key, revisionId, runId, commitSha, state, JSON.stringify(sources)]);
}

export class GeneratedDocumentPublisher {
  readonly #repository: DocumentRepository;
  readonly #documents: DocumentService;
  readonly #snapshots: RepositorySnapshot;
  readonly #validator: RepositoryEvidenceValidator;

  constructor(repository: DocumentRepository, documents: DocumentService, snapshots: RepositorySnapshot) {
    this.#repository = repository;
    this.#documents = documents;
    this.#snapshots = snapshots;
    this.#validator = new RepositoryEvidenceValidator(snapshots);
  }

  async publish(
    access: DocumentReadAccess, runId: string, request: RegistrationRequest,
    targets: Target[], bases: Base[], candidates: AnalysisCandidate[],
  ) {
    const source = this.#snapshots.source(request.repository);
    const index = await this.#snapshots.index(source, request.commitSha);
    const researchProfile = usesRepositoryResearch(request.profileVersion);
    const page = documentationProfile(request.profileVersion);
    const results = [];
    for (const candidate of candidates) {
      const { key, kind, expectedRevisionId } = candidate;
      const target = targets.find((item) => item.key === key && item.kind === kind);
      const base = bases.find((item) => item.key === key && item.expectedRevisionId === expectedRevisionId);
      if (!target || !base || (page && (page.key !== key || kind !== "documentation"))) {
        results.push({ key, status: "skipped", reason: "outside_scope_or_invalid_base" });
        continue;
      }

      const address = [access.client, access.projectId, key] as const;
      const head = await this.#repository.lockHead(...address);
      const current = head?.revisionId ?? null;
      if (head?.archived || current !== expectedRevisionId) {
        results.push({ key, status: "conflict", currentRevisionId: head?.archived ? null : current });
        continue;
      }
      const check = current && await documentCheck(access, key);
      const managed = current === null || (check && check.revisionId === current);
      const { sources, verified } = await this.#validator.validate(request, candidate, researchProfile ? base.baseSha : undefined);
      if (researchProfile && !verified) {
        results.push({ key, status: "skipped", reason: "unverified_evidence" });
        continue;
      }
      const evidenceOnly = candidate.markdown === evidenceMarkdown(candidate);
      const eligible = !researchProfile && verified && evidenceOnly && candidate.purpose === "fact" && managed &&
        (kind === "overview" || kind === "architecture");
      const anotherOverview = kind === "overview" && (await this.#repository.listCurrent(access.client, access.projectId))
        .some((document) => document.kind === "overview" && document.key !== key);
      let publish = !!eligible && target.publish && source.publishKeys.includes(key) && !anotherOverview;
      if (publish && current) {
        const old = await this.#repository.getRevision(...address, current, false);
        if (old?.markdown === candidate.markdown) {
          await saveCheck(access, runId, request.commitSha, key, current, "verified", sources);
          results.push({ key, status: "unchanged", revisionId: current });
          continue;
        }
      }

      await access.client.query("SAVEPOINT ci_document");
      let written;
      try {
        written = await this.#documents.writeRepositoryAnalysis(access, runId, { ...candidate, sources }, publish ? "published" : "proposed");
      } catch (error) {
        if (!(error instanceof ProjectError) || error.message !== "Project already has a current overview") throw error;
        await access.client.query("ROLLBACK TO SAVEPOINT ci_document");
        publish = false;
        written = await this.#documents.writeRepositoryAnalysis(access, runId, { ...candidate, sources }, "proposed");
      }
      await access.client.query("RELEASE SAVEPOINT ci_document");
      if (written.status === "conflict") {
        results.push({ key, ...written });
        continue;
      }
      if (publish) await saveCheck(access, runId, request.commitSha, key, written.revision.id, "verified", sources);
      results.push({ key, status: publish ? "published" : "proposed", revisionId: written.revision.id,
        ...(publish ? {} : { reason: !verified ? "unverified_evidence" : !managed ? "human_material" :
          candidate.purpose !== "fact" ? candidate.purpose : !evidenceOnly ? "requires_review" : "publication_policy" }) });
    }

    for (const { key } of targets) {
      const check = await documentCheck(access, key);
      if (!check || check.commitSha === request.commitSha) continue;
      const missing = check.sources.some((evidence) => evidence.type === "repository" && !index.has(evidence.path));
      if (missing) {
        const head = await this.#repository.lockHead(access.client, access.projectId, key);
        if (!head?.archived && head?.revisionId === check.revisionId) {
          await saveCheck(access, runId, request.commitSha, key, check.revisionId, "stale", check.sources);
          results.push({ key, status: "stale", revisionId: check.revisionId, reason: "source_removed" });
        }
      }
    }
    return results;
  }
}
