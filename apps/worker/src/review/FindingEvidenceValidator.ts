import type { DocumentRevision } from "@project-memory/contracts/knowledge";
import type { ReviewDiff, ReviewFindings, ReviewMemory } from "@project-memory/contracts/pr-review";

export function reviewExcerpt(revision: DocumentRevision) {
  const { kind, state, origin } = revision;
  if (state.verification === "stale" || origin === "repository-analysis" ||
      !((kind === "decision" && state.role === "decision") || (kind === "requirements" && state.role === "fact"))) return;
  const lines: Record<number, string> = {};
  let limited = false;
  let remaining = 3_000;
  for (const [index, line] of revision.markdown.replaceAll("\r\n", "\n").split("\n").entries()) {
    if (!line.trim()) continue;
    const cost = Buffer.byteLength(JSON.stringify(line)) + 12;
    if (cost > 800 || cost > remaining) {
      limited = true;
      continue;
    }
    lines[index + 1] = line;
    remaining -= cost;
  }
  return { key: revision.key, revisionId: revision.id, kind, lines, limited };
}

export type ReviewExcerpt = NonNullable<ReturnType<typeof reviewExcerpt>>;

export class FindingEvidenceValidator {
  validate(diff: ReviewDiff, memory: ReviewMemory, revisions: DocumentRevision[], output: ReviewFindings) {
    if (memory.sources.length !== revisions.length) return;
    const documents = revisions.map(reviewExcerpt);
    if (documents.some((document) => !document || (document.limited && memory.status === "available"))) return;
    const seen = new Set<string>();
    const findings = [];
    for (const finding of output.findings) {
      const { change, basis, explanation } = finding;
      const line = diff.lines.find(({ path, side, line }) => path === change.path && side === change.side && line === change.line);
      const document = documents.find((doc) => doc?.key === basis.key && doc.revisionId === basis.revisionId);
      const quote = document?.lines[basis.line];
      const anchor = JSON.stringify([change.path, change.side, change.line, basis.key, basis.revisionId, basis.line]);
      if (!line || line.planOnly || !quote || seen.has(anchor)) return;
      seen.add(anchor);
      findings.push({ change: line, basis: { ...basis, quote }, explanation });
    }
    return findings;
  }
}
