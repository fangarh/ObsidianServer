import type { SourceRef } from "@project-memory/contracts/knowledge";
import type { AnalysisCandidate, RegistrationRequest } from "@project-memory/contracts/repository-analysis";
import { RepositorySnapshot } from "./RepositorySnapshot.ts";

export class RepositoryEvidenceValidator {
  readonly #snapshots: RepositorySnapshot;

  constructor(snapshots: RepositorySnapshot) {
    this.#snapshots = snapshots;
  }

  async validate(request: RegistrationRequest, candidate: AnalysisCandidate) {
    const { commitSha, repository } = request;
    const source = this.#snapshots.source(repository);
    const sources: SourceRef[] = [];
    for (const { path, start, end, quote } of candidate.evidence) {
      const file = await this.#snapshots.file(source, commitSha, path);
      const lines = file?.text.replaceAll("\r\n", "\n").split("\n");
      if (lines?.at(-1) === "") lines.pop();
      if (lines && end <= lines.length && quote === lines.slice(start - 1, end).join("\n")) {
        sources.push({ type: "repository", repository, commitSha, path, lines: { start, end } });
      }
    }
    return { sources, verified: sources.length > 0 && sources.length === candidate.evidence.length };
  }
}
