import type { PrReviewRequest, ReviewMemory, ReviewSource } from "@project-memory/contracts/pr-review";
import type { FindingEvidenceValidator } from "./FindingEvidenceValidator.ts";

export type ReviewPosition = "current" | "historical" | "unverified";
export type StoredReview = {
  atCompletion: ReviewPosition;
  memory: ReviewMemory;
  diffLimited: boolean;
  comparisonBaseSha: string;
  changedLines: number;
  planLines: number;
  findings: NonNullable<ReturnType<FindingEvidenceValidator["validate"]>>;
  reason?: string;
  hermes?: { callId: string; completionId: string };
};

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\x00-\x1f\x7f]/gu, " ").replace(/[\\`*_\[\]~!|()]/gu, "\\$&");
}

const limitations: Record<ReviewMemory["status"], string> = {
  available: "Published project requirements and decisions were retrieved through MCP.",
  partial: "Project memory coverage was limited. Some documents or lines were missing, omitted, or ineligible.",
  access_denied: "MCP denied access to this project's memory. It could not inform the review.",
  unavailable: "MCP was unavailable. Project requirements and decisions could not be checked.",
  unchecked: "Project memory could not be verified for this run.",
};

export class CiReportWriter {
  readonly #origin: string;
  constructor(origin: string) { this.#origin = origin; }

  write(request: PrReviewRequest, stored: StoredReview, position: ReviewPosition) {
    const revisionUrl = ({ key, revisionId }: ReviewSource) => {
      const url = new URL(`/projects/${request.projectId}`, this.#origin);
      url.search = new URLSearchParams({ doc: key, revision: revisionId }).toString();
      return url.href;
    };
    const memory = { ...stored.memory, sources: stored.memory.sources.map((source) => ({ ...source, url: revisionUrl(source) })) };
    const findings = stored.findings.map((item) => ({ ...item, basis: { ...item.basis, url: revisionUrl(item.basis) } }));
    const lines = [
      `# PR ${request.pullRequestId} review`, "",
      `Repository \`${escape(request.repository.repositoryId)}\``, "",
      `Base \`${request.baseSha}\` · Head \`${request.headSha}\``, "",
      ...(stored.comparisonBaseSha === request.baseSha ? [] : [`Diff merge base \`${stored.comparisonBaseSha}\``, ""]),
      `Report status **${position}** · At completion **${stored.atCompletion}**`, "",
      limitations[memory.status], "",
      `${stored.changedLines} changed lines were included.`,
    ];
    if (stored.diffLimited) lines.push("Some changes were outside the review scope or size limits.");
    if (stored.planLines) lines.push(`${stored.planLines} lines were in paths designated as future plans.`);
    if (stored.reason === "future_plan_only") lines.push("", "The PR changes only future plans. It has no changes for the compliance review.");
    else if (stored.reason) lines.push("", `Review status \`${stored.reason}\`.`);
    else if (!findings.length) lines.push("", "No conflicts were found in the changes and project memory supplied to the review.");
    for (const { change, basis, explanation } of findings) {
      lines.push("", `- **${escape(change.path)}:${change.line} (${change.side})** ${escape(explanation)}`, "",
        `  > ${change.side === "head" ? "+" : "−"} ${escape(change.text)}`, "",
        `  [${escape(basis.key)} · revision ${basis.revisionId} · line ${basis.line}](${basis.url})`, "",
        `  > ${escape(basis.quote)}`);
    }
    if (memory.sources.length) lines.push("", "## Project memory", "", ...memory.sources.map(({ key, revisionId, url }) =>
      `- [${escape(key)} · ${revisionId}](${url})`));
    return { ...stored, position, memory, findings, markdown: lines.join("\n") + "\n" };
  }
}
