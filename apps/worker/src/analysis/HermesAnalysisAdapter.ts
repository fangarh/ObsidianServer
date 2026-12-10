import {
  AnalysisOutput, SourcePath, documentationProfile, evidenceMarkdown, legacyRepositoryPrompt, repositoryBootstrapPrompt,
  repositoryRefreshPrompt, usesDocumentationCheckpoints, usesRepositoryResearch,
} from "@project-memory/contracts/repository-analysis";
import type { AnalysisCandidate, AnalysisInput, ResearchContext } from "@project-memory/contracts/repository-analysis";
import { PromptVersionId } from "@project-memory/contracts/prompts";
import { z } from "zod";
import { HermesError, hermesRepositoryProfile } from "./HermesClient.ts";
import type { HermesClient } from "./HermesClient.ts";
import type { StructuredAnalysisClient } from "./StructuredAnalysisClient.ts";

export { legacyRepositoryPrompt, repositoryBootstrapPrompt, repositoryRefreshPrompt };

function snapshot({ files }: AnalysisInput) {
  let remaining = 12_000;
  return [...files].sort((a, b) => Number(b.category === "documentation") - Number(a.category === "documentation"))
    .slice(0, 24).flatMap(({ path, category, text }) => {
      const lines: Record<number, string> = {};
      let allowance = Math.min(3_000, remaining - Buffer.byteLength(path) - 40);
      for (const [index, value] of text.replaceAll("\r\n", "\n").split("\n").entries()) {
        if (!value.trim() || Buffer.byteLength(value) > 500) continue;
        const cost = Buffer.byteLength(JSON.stringify(value)) + 12;
        if (cost > allowance) break;
        allowance -= cost;
        remaining -= cost;
        lines[index + 1] = value;
      }
      if (!Object.keys(lines).length) return [];
      remaining -= Buffer.byteLength(path) + 40;
      return [{ path, category, lines }];
    });
}

function toOutput(input: AnalysisInput, files: ReturnType<typeof snapshot>, text: string) {
  const reply: unknown = JSON.parse(text);
  if (!reply || typeof reply !== "object" || Object.keys(reply).length !== 1 || !("candidates" in reply) ||
      !Array.isArray(reply.candidates) || reply.candidates.length > input.targets.length) throw new Error("Invalid candidates");
  const candidates = reply.candidates.map((entry) => {
    if (!entry || typeof entry !== "object" || Object.keys(entry).length !== 3 ||
        typeof entry.summary !== "string" || !entry.summary.trim() || entry.summary.length > 700 ||
        !Array.isArray(entry.evidence) || entry.evidence.length < 1 || entry.evidence.length > 2) throw new Error("Invalid candidate");
    const target = input.targets.find(({ key }) => key === entry.key);
    if (!target) throw new Error("Invalid target");
    const evidence = entry.evidence.map((ref: unknown) => {
      if (!ref || typeof ref !== "object" || Object.keys(ref).length !== 2 ||
          !("path" in ref) || !("line" in ref) || typeof ref.path !== "string" ||
          typeof ref.line !== "number" || !Number.isSafeInteger(ref.line)) throw new Error("Invalid source reference");
      const quote = files.find(({ path }) => path === ref.path)?.lines[ref.line];
      if (!quote) throw new Error("Unexpected source line");
      return { path: ref.path, start: ref.line, end: ref.line, quote };
    });
    return {
      key: target.key, kind: target.kind, expectedRevisionId: target.expectedRevisionId, purpose: "proposal",
      markdown: entry.summary + "\n\n" + evidenceMarkdown({ evidence }), evidence,
    };
  });
  if (input.mode === "bootstrap" && input.targets.length && files.length && !candidates.length) {
    throw new Error("Initial analysis returned no proposals for the supplied snapshot");
  }
  return AnalysisOutput.parse({ commitSha: input.commitSha, profileVersion: input.profileVersion, candidates });
}

const plainText = (max: number) => z.string().trim().min(1).max(max)
  .refine((value) => value.isWellFormed() && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(value));
const researchReference = z.strictObject({
  path: SourcePath,
  side: z.enum(["head", "base"]),
  start: z.int().positive(),
  end: z.int().positive(),
}).refine(({ start, end }) => end >= start && end - start < 20);
const researchClaim = z.strictObject({
  kind: z.enum(["observed", "tested", "documented", "decision", "inference"]),
  text: plainText(700),
  evidence: z.array(researchReference).min(1).max(4),
});
const researchReply = z.strictObject({
  candidates: z.array(z.strictObject({
    key: z.string().max(200),
    sections: z.array(z.strictObject({
      heading: plainText(100),
      claims: z.array(researchClaim).min(1).max(12),
    })).min(1).max(6).refine((sections) => sections.reduce((total, { claims }) => total + claims.length, 0) <= 12),
    unknowns: z.array(plainText(400)).max(8),
  })).max(16),
});

type ResearchReference = z.infer<typeof researchReference>;
type ResearchCandidate = z.infer<typeof researchReply>["candidates"][number];
type Evidence = AnalysisCandidate["evidence"][number];
type SourceLines = Map<string, Map<number, string | null>>;

// The context JSON becomes a string in the transport JSON. Charge items for both layers of escaping.
function contextBytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(value))) - 2;
}

function takePrefix<T>(items: readonly T[], max: number, budget: number): T[] {
  const kept: T[] = [];
  for (const item of items.slice(0, max)) {
    budget -= contextBytes(item) + 1;
    if (budget < 0) break;
    kept.push(item);
  }
  return kept;
}

function fallbackFragments(files: AnalysisInput["files"]): ResearchContext["fragments"] {
  return files.map(({ path, category, text }) => {
    const lines = text.replaceAll("\r\n", "\n").split("\n");
    if (lines.at(-1) === "") lines.pop();
    return { path, category, startLine: 1, lines };
  });
}

function makeResearchContext(input: AnalysisInput, system: string) {
  const provided = input.research ?? { fragments: fallbackFragments(input.files), comparisons: [], limited: true };
  const comparisons = input.mode === "refresh"
    ? provided.comparisons.filter(({ key }) => input.targets.some((target) => target.key === key)) : [];
  if (new Set(comparisons.map(({ key }) => key)).size !== comparisons.length) {
    throw new HermesError("invalid_analysis_output");
  }
  const research: ResearchContext = {
    limited: provided.limited,
    fragments: [],
    comparisons: comparisons.map(({ key, baseSha, limited }) => ({ key, baseSha, changes: [], limited })),
  };
  const targets = input.targets.map(({ key, kind }) => ({
    key, kind, changedPaths: [] as string[], removedPaths: [] as string[], pathsLimited: false,
  }));
  const context = { commitSha: input.commitSha, mode: input.mode, targets, research };
  const budget = Math.min(48_000, 90_000 - (Buffer.byteLength(JSON.stringify(system)) - 2));
  const available = budget - contextBytes(context);
  if (available < 0) throw new HermesError("invalid_analysis_output");

  const pathBudget = Math.min(5_000, Math.floor(available / 5)) / Math.max(1, targets.length * 2);
  for (const [index, target] of targets.entries()) {
    const { changedPaths, removedPaths } = input.targets[index];
    target.changedPaths = takePrefix(changedPaths, 24, pathBudget);
    target.removedPaths = takePrefix(removedPaths, 24, pathBudget);
    target.pathsLimited = target.changedPaths.length < changedPaths.length || target.removedPaths.length < removedPaths.length;
  }

  const comparisonBudget = Math.min(20_000, Math.floor((budget - contextBytes(context)) / 2));
  let remainingComparisonBytes = comparisonBudget;
  for (const [index, target] of research.comparisons.entries()) {
    const { changes } = comparisons[index];
    const share = Math.floor(remainingComparisonBytes / (comparisons.length - index));
    target.changes = takePrefix(changes, 180, share).map(({ path, side, line, text }) => ({ path, side, line, text }));
    target.limited ||= target.changes.length < changes.length;
    remainingComparisonBytes -= contextBytes(target.changes) - 2;
  }

  let remaining = budget - contextBytes(context);
  for (const { path, category, startLine, lines } of provided.fragments) {
    if (research.fragments.length >= 64 || remaining <= 0) {
      research.limited = true;
      break;
    }
    const fragment = { path, category, startLine, lines: [] as string[] };
    const allowance = Math.min(5_000, remaining) - contextBytes(fragment) - 1;
    fragment.lines = takePrefix(lines, 120, allowance);
    research.limited ||= fragment.lines.length < lines.length;
    if (fragment.lines.length) {
      research.fragments.push(fragment);
      remaining -= contextBytes(fragment) + 1;
    }
  }

  return context;
}

function addLine(sources: SourceLines, path: string, line: number, text: string) {
  let lines = sources.get(path);
  if (!lines) {
    lines = new Map();
    sources.set(path, lines);
  }
  const existing = lines.get(line);
  lines.set(line, existing === undefined || existing === text ? text : null);
}

function indexHead({ fragments, comparisons }: ResearchContext) {
  const sources: SourceLines = new Map();
  for (const { path, startLine, lines } of fragments) {
    lines.forEach((text, index) => addLine(sources, path, startLine + index, text));
  }
  for (const { changes } of comparisons) {
    for (const { path, side, line, text } of changes) {
      if (side === "head") addLine(sources, path, line, text);
    }
  }
  return sources;
}

function resolveEvidence({ path, side, start, end }: ResearchReference, head: SourceLines, base: SourceLines,
  baseSha: Evidence["commitSha"]): Evidence {
  if (side === "base" && !baseSha) throw new Error("Missing comparison commit");
  const source = (side === "base" ? base : head).get(path);
  const lines = [];
  for (let offset = 0; offset <= end - start; offset++) {
    const line = source?.get(start + offset);
    if (typeof line !== "string") throw new Error("Source range was not supplied unambiguously");
    lines.push(line);
  }
  const quote = lines.join("\n");
  if (!quote.trim() || quote.length > 4_000) throw new Error("Invalid source quotation");
  return { path, start, end, quote, ...(side === "base" ? { commitSha: baseSha } : {}) };
}

function markdownText(value: string) {
  // GFM can turn escaped URLs and emails into links after parsing text. Keep them inside code spans.
  return value.split(/(\s+)/u).map((token) => /(?:https?:\/\/|www\.|@)/iu.test(token)
    ? markdownCode(token) : token.replace(/[\\`*_{}\[\]()+.!|><~&#-]/gu, "\\$&")).join("");
}

function fenceLength(value: string, marker: RegExp, minimum: number) {
  return Math.max(minimum - 1, ...Array.from(value.matchAll(marker), ([run]) => run.length)) + 1;
}

function markdownCode(value: string) {
  const fence = "`".repeat(fenceLength(value, /`+/gu, 1));
  return `${fence} ${value} ${fence}`;
}

const documentationStatement = (max: number) => plainText(max).refine((value) => {
  const words = value.replace(/^[\p{P}\p{Z}]+|[\p{P}\p{Z}]+$/gu, "");
  return words.length > 0 && !/^(?:fact|short fact|gap|unknown|факт|пробел|неизвестно)$/iu.test(words);
});

const documentationStepReply = z.strictObject({
  f: z.array(z.tuple([documentationStatement(220), z.array(z.int().positive()).min(1).max(2)])).max(2),
  g: z.array(documentationStatement(120)).max(2),
}).refine(({ f, g }) => f.length > 0 || g.length > 0);

const documentationPassageLimit = 8;
const documentationContextBytes = 3_200;

function documentationStepContext(input: AnalysisInput) {
  const step = input.documentationStep;
  if (!step || !input.prompt?.text.trim() || !PromptVersionId.safeParse(input.prompt.versionId).success) {
    throw new HermesError("invalid_analysis_output");
  }
  const context = {
    title: step.title, goal: step.goal, mode: input.mode, ...(step.focus?.length ? { focus: step.focus } : {}), limited: step.limited,
    passages: [] as [id: number, phase: "current" | "before" | "after", file: string, source: string][],
  };
  if (contextBytes(context) > documentationContextBytes) throw new HermesError("invalid_analysis_output");

  const sources = new Map<number, Evidence>();
  for (const [index, { path, startLine, lines, commitSha }] of step.passages.entries()) {
    if (context.passages.length >= documentationPassageLimit) break;
    const quote = lines.join("\n");
    if (!quote.trim() || quote.length > 4_000 || lines.length > 100 || !SourcePath.safeParse(path).success) continue;
    const id = index + 1;
    const phase = input.mode === "bootstrap" ? "current" : commitSha && commitSha !== input.commitSha ? "before" : "after";
    context.passages.push([id, phase, path.slice(path.lastIndexOf("/") + 1), quote]);
    // Keep source passages whole so a citation always points to the exact text sent.
    if (contextBytes(context) > documentationContextBytes) {
      context.passages.pop();
      continue;
    }
    sources.set(id, { path, start: startLine, end: startLine + lines.length - 1, quote, ...(commitSha && { commitSha }) });
  }
  const omittedPassages = sources.size < step.passages.length;
  context.limited ||= omittedPassages;
  return { system: input.prompt.text, user: JSON.stringify(context), sources, omittedPassages };
}

function documentationStepOutput(input: AnalysisInput, context: ReturnType<typeof documentationStepContext>, text: string) {
  if (Buffer.byteLength(text) > 4_096) throw new Error("Documentation step reply is too large");
  const { f: facts, g: gaps } = documentationStepReply.parse(JSON.parse(text));
  const cited = new Map<number, Evidence>();
  const parts = facts.map(([fact, ids]) => {
    const references = [...new Set(ids)].map((id) => {
      const source = context.sources.get(id);
      if (!source) throw new Error("Unknown documentation passage");
      cited.set(id, source);
      const { path, start, end, commitSha = input.commitSha } = source;
      const range = start === end ? `line ${start}` : `lines ${start}–${end}`;
      return `${markdownCode(path)} · ${range} · \`${commitSha}\``;
    });
    return `- ${markdownText(fact)} (${references.join(", ")})`;
  });
  parts.push(...gaps.map((gap) => `- **Gap** · ${markdownText(gap)}`));
  if (context.omittedPassages) parts.push("- **Coverage** · Some repository passages were excluded from the model request.");

  const [{ key, kind, expectedRevisionId }] = input.targets;
  return AnalysisOutput.parse({ commitSha: input.commitSha, profileVersion: input.profileVersion, candidates: [{
    key, kind, expectedRevisionId, purpose: "proposal", markdown: parts.join("\n"), evidence: [...cited.values()],
  }] });
}

const claimLabels = {
  observed: "Observed", tested: "Tested", documented: "Documented", decision: "Decision", inference: "Inference",
};

function renderResearch(candidate: ResearchCandidate, context: ReturnType<typeof makeResearchContext>, head: SourceLines) {
  const comparison = context.research.comparisons.find(({ key }) => key === candidate.key);
  const base: SourceLines = new Map();
  for (const { path, side, line, text } of comparison?.changes ?? []) {
    if (side === "base") addLine(base, path, line, text);
  }
  const evidence: Evidence[] = [];
  const references = new Map<string, number>();
  const parts: string[] = [];
  for (const { heading, claims } of candidate.sections) {
    parts.push(`## ${markdownText(heading)}`, "");
    for (const claim of claims) {
      const ids = new Set<number>();
      for (const { path, side, start, end } of claim.evidence) {
        const key = JSON.stringify([path, side, start, end]);
        let id = references.get(key);
        if (id === undefined) {
          if (evidence.length === 12) throw new Error("Too many evidence ranges");
          evidence.push(resolveEvidence({ path, side, start, end }, head, base, comparison?.baseSha));
          id = evidence.length;
          references.set(key, id);
        }
        ids.add(id);
      }
      parts.push(`- **${claimLabels[claim.kind]}** · ${markdownText(claim.text)} (evidence ${[...ids].join(", ")})`);
    }
    parts.push("");
  }

  const unknowns = [...candidate.unknowns.map(markdownText)];
  if (context.research.limited) unknowns.push("Current snapshot coverage is limited to the supplied fragments.");
  if (context.targets.find(({ key }) => key === candidate.key)?.pathsLimited) {
    unknowns.push("The changed and removed path lists are partial.");
  }
  if (context.mode === "refresh" && !comparison) unknowns.push("A previous revision comparison was unavailable for this target.");
  if (comparison?.limited) unknowns.push("The previous revision comparison contains only some changed lines.");
  if (unknowns.length) parts.push("## Coverage and open questions", "", ...unknowns.map((unknown) => `- ${unknown}`), "");

  parts.push("## Repository evidence", "");
  for (const [index, { path, start, end, commitSha, quote }] of evidence.entries()) {
    const ticks = fenceLength(quote, /`+/gu, 3);
    const tildes = fenceLength(quote, /~+/gu, 3);
    const fence = ticks <= tildes ? "`".repeat(ticks) : "~".repeat(tildes);
    const range = start === end ? `line ${start}` : `lines ${start}–${end}`;
    parts.push(`**${index + 1}.** ${markdownCode(path)} · ${range} · \`${commitSha ?? context.commitSha}\``, "",
      fence, quote, fence, "");
  }
  return { evidence, markdown: parts.join("\n").trimEnd() };
}

function toResearchOutput(input: AnalysisInput, context: ReturnType<typeof makeResearchContext>, text: string) {
  if (Buffer.byteLength(text) > 60_000) throw new Error("Research reply is too large");
  const { candidates } = researchReply.parse(JSON.parse(text));
  if (candidates.length > input.targets.length) throw new Error("Too many candidates");
  const head = indexHead(context.research);
  return AnalysisOutput.parse({
    commitSha: input.commitSha,
    profileVersion: input.profileVersion,
    candidates: candidates.map((candidate) => {
      const target = input.targets.find(({ key }) => key === candidate.key);
      if (!target) throw new Error("Invalid target");
      const { evidence, markdown } = renderResearch(candidate, context, head);
      const page = documentationProfile(input.profileVersion);
      return {
        key: target.key, kind: target.kind, expectedRevisionId: target.expectedRevisionId, purpose: "proposal",
        evidence, markdown: page ? `# ${page.title}\n\n${markdown}` : markdown,
      };
    }),
  });
}

export class HermesAnalysisAdapter implements StructuredAnalysisClient {
  readonly hermes = true;
  readonly #client: HermesClient;

  constructor(client: HermesClient) {
    this.#client = client;
  }

  async analyze(input: AnalysisInput, callId: string, recordCompletion: (id: string) => void) {
    if (usesDocumentationCheckpoints(input.profileVersion)) {
      const page = documentationProfile(input.profileVersion)!;
      if (input.targets.length !== 1 || input.targets[0].key !== page.key || input.targets[0].kind !== "documentation") {
        throw new HermesError("invalid_analysis_output");
      }
      const context = documentationStepContext(input);
      const { completionId, text } = await this.#client.complete(callId, context.system, context.user);
      recordCompletion(completionId);
      try {
        return documentationStepOutput(input, context, text);
      } catch {
        throw new HermesError("invalid_analysis_output", completionId);
      }
    }
    if (usesRepositoryResearch(input.profileVersion)) {
      const page = documentationProfile(input.profileVersion);
      if (page && (!input.prompt || input.targets.length !== 1 || input.targets[0].key !== page.key ||
          input.targets[0].kind !== "documentation")) throw new HermesError("invalid_analysis_output");
      const system = input.prompt?.text ?? (input.mode === "bootstrap" ? repositoryBootstrapPrompt : repositoryRefreshPrompt);
      const context = makeResearchContext(input, system);
      const { completionId, text } = await this.#client.complete(callId, system, JSON.stringify(context));
      recordCompletion(completionId);
      try {
        return toResearchOutput(input, context, text);
      } catch {
        throw new HermesError("invalid_analysis_output", completionId);
      }
    }
    if (input.profileVersion !== hermesRepositoryProfile) throw new HermesError("invalid_analysis_output");
    const files = snapshot(input);
    const targets = input.targets.map(({ key, kind, changedPaths, removedPaths }) =>
      ({ key, kind, changedPaths: changedPaths.slice(0, 24), removedPaths: removedPaths.slice(0, 24) }));
    const context = JSON.stringify({ commitSha: input.commitSha, mode: input.mode, targets, files });
    const { completionId, text } = await this.#client.complete(callId, input.prompt?.text ?? legacyRepositoryPrompt, context);
    recordCompletion(completionId);
    try {
      return toOutput(input, files, text);
    } catch {
      throw new HermesError("invalid_analysis_output", completionId);
    }
  }
}
