import type { SourceRef } from "@project-memory/contracts/knowledge";
import type { AnalysisCandidate, RegistrationRequest } from "@project-memory/contracts/repository-analysis";
import { repositoryLines } from "./RepositorySnapshot.ts";
import type { RepositorySnapshot } from "./RepositorySnapshot.ts";

export class RepositoryEvidenceValidator {
  readonly #snapshots: RepositorySnapshot;

  constructor(snapshots: RepositorySnapshot) {
    this.#snapshots = snapshots;
  }

  async validate(request: RegistrationRequest, candidate: AnalysisCandidate, allowedBaseSha?: string) {
    const { commitSha, repository } = request;
    const source = this.#snapshots.source(repository);
    const sources: SourceRef[] = [];
    const files = new Map<string, string[] | undefined>();
    for (const { path, start, end, quote, commitSha: evidenceSha = commitSha } of candidate.evidence) {
      if (evidenceSha !== commitSha && evidenceSha !== allowedBaseSha) continue;
      const fileKey = `${evidenceSha}:${path}`;
      if (!files.has(fileKey)) {
        const file = await this.#snapshots.file(source, evidenceSha, path);
        files.set(fileKey, file && repositoryLines(file.text));
      }
      const lines = files.get(fileKey);
      if (lines && end <= lines.length && quote === lines.slice(start - 1, end).join("\n")) {
        sources.push({ type: "repository", repository, commitSha: evidenceSha, path, lines: { start, end } });
      }
    }
    return { sources, verified: sources.length > 0 && sources.length === candidate.evidence.length };
  }
}
