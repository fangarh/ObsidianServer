import { AnalysisCandidate, documentationProfile } from "@project-memory/contracts/repository-analysis";
import type { AnalysisInput, DocumentationStepInput, ResearchContext } from "@project-memory/contracts/repository-analysis";

type Target = AnalysisInput["targets"][number];
type Passage = DocumentationStepInput["passages"][number];
type Fragment = ResearchContext["fragments"][number];
type Comparison = ResearchContext["comparisons"][number];
type Evidence = AnalysisCandidate["evidence"][number];
type CurrentGoal = Exclude<DocumentationStepInput["goal"], "change">;
type RankedPassage = Passage & { scores: number[] };

const sourceBudget = 1_200;
const passageTargetBytes = 480;
const maxPassages = 4;
const maxPassageLines = 8;

const workflowRules = /transition|workflow|rules?|states?|polic(?:y|ies)|quota|approval|plann|schedul|validat/iu;
const integrationRules = /controller|routes?|endpoints?|contracts?|clients?|consumer|interface|adapter/iu;
const linkedPaths = /auth|permissions?|guard|service|handler|worker|provider|storage|repository|queue|outbox|registr|config/iu;
const authorizationPath = /authoriz|permissions?|accesscontrol/iu;
const authorization = /\b(?:CanAct|HasAnyRole|Authoriz\w*|HasPermission|RequireRole)\b|\b(?:role|actor|owner|participant|member)\w*\s*(?:\.\w+\s*)?(?:[!=]=|&&)/iu;
const namedRole = /\b\w*Roles?\.\w+/iu;
const sideEffect = /\b(?:enqueue|dispatch|emit|persist|save|record|publish|send|update|delete|raise|register|store|write)\w*\s*\(/iu;
const decision = /\b(?:if|when|switch|return|throw)\b|=>|\b(?:contains|allowed)\b/iu;
const pair = /\(\s*(?:\w+\.)+\w+\s*,\s*(?:\w+\.)+\w+\s*\)/u;
const integrationBoundary = /\b(?:handle|request|response|event|retry|endpoint|route|controller|contract)\w*\b/iu;
const hintSymbol = /^[A-Za-z_$][\w$]*(?:(?:\.|::|#)[A-Za-z_$][\w$]*)*$/u;
const sourceFileSuffix = /\.(?:[cm]?[jt]sx?|cs|kts?|md|json|ya?ml|toml|xml)$/iu;

const stageHeadings = {
  behavior: "Поведение и правила",
  dependencies: "Связанные условия и последствия",
  change: "Изменения",
} as const;

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const lastLine = (passage: Passage) => passage.startLine + passage.lines.length - 1;
const nonCodeLine = (line: string) => /^\s*(?:$|[{}()[\];,]+\s*$|\/\/|\/\*|\*|# )/u.test(line);
const bytes = (line: string) => Buffer.byteLength(line);
const passageBytes = ({ lines }: Passage) => bytes(lines.join("\n"));

function covers(passage: Passage, other: Passage, line: number) {
  return passage.path === other.path && passage.commitSha === other.commitSha &&
    passage.startLine <= line && line <= lastLine(passage);
}

function hintedSymbols(hints: readonly string[]) {
  return [...new Set(hints.map((hint) => hint.trim())
    .filter((hint) => hintSymbol.test(hint) && !sourceFileSuffix.test(hint))
    .map((hint) => hint.split(/\.|::|#/u).at(-1)!))].slice(0, 6);
}

function rankCurrent(
  fragments: Fragment[], goal: CurrentGoal, integration: boolean, behavior: Passage[], symbols: RegExp | undefined,
) {
  const rulePaths = integration ? integrationRules : workflowRules;
  const ruleFiles = [...new Set(behavior.map(({ path }) => path))]
    .map((path) => ({ path, symbol: basename(path).replace(/\.[^.]+$/u, "") }));
  const ranked = fragments.map((fragment, index) => {
    const name = basename(fragment.path);
    const ownRule = rulePaths.test(name) && !authorizationPath.test(name);
    const linked = linkedPaths.test(name);
    const fileScore = { source: 16, contract: 12, test: 2, documentation: 0 }[fragment.category];
    const rank = index < 4 ? 12 - index * 3 : 0;
    const scores = fragment.lines.map((line, offset) => {
      if (nonCodeLine(line)) return -1;
      const focused = symbols?.test(line) ?? false;
      if (goal === "behavior") {
        return fileScore + rank + 25 * Number(ownRule) - 14 * Number(linked) + 35 * Number(focused) +
          18 * Number(decision.test(line)) + 23 * Number(pair.test(line)) +
          14 * Number(integration && integrationBoundary.test(line));
      }

      const ruleCall = ruleFiles.some(({ path, symbol }) => path !== fragment.path && symbol.length > 2 && line.includes(symbol));
      const repeated = behavior.some((passage) => covers(passage, fragment, fragment.startLine + offset));
      return fileScore + rank + 22 * Number(linked) + 32 * Number(ruleCall) +
        35 * Number(focused) +
        29 * Number(authorization.test(line)) + 19 * Number(namedRole.test(line)) + 25 * Number(sideEffect.test(line)) +
        8 * Number(decision.test(line)) + 12 * Number(integration && integrationBoundary.test(line)) -
        22 * Number(repeated && !ruleCall);
    });
    return { ...fragment, scores };
  });

  // The research selector can split adjacent lines across multiple ranked fragments.
  const contiguous: RankedPassage[] = [];
  ranked.sort((a, b) => compareText(a.path, b.path) || a.startLine - b.startLine);
  for (const fragment of ranked) {
    const previous = contiguous.at(-1);
    if (previous?.path === fragment.path && lastLine(previous) + 1 === fragment.startLine) {
      previous.lines.push(...fragment.lines);
      previous.scores.push(...fragment.scores);
    } else {
      contiguous.push({ ...fragment, lines: [...fragment.lines] });
    }
  }
  return contiguous;
}

function selectPassages(fragments: RankedPassage[], budget: number, count: number) {
  const passages: Passage[] = [];
  let remaining = budget;
  const anchors = fragments.flatMap((fragment) => fragment.scores.flatMap((score, offset) =>
    score >= 0 ? [{ fragment, score, offset }] : []));
  anchors.sort((a, b) => b.score - a.score || compareText(a.fragment.path, b.fragment.path) ||
    (a.fragment.startLine + a.offset) - (b.fragment.startLine + b.offset));

  for (const { fragment, offset } of anchors) {
    if (passages.length === count || remaining === 0) break;
    let start = offset;
    let end = offset;
    let cost = bytes(fragment.lines[offset]);
    const occupied = (index: number) =>
      passages.some((passage) => covers(passage, fragment, fragment.startLine + index));
    if (cost > remaining || occupied(offset)) continue;
    const ceiling = Math.min(remaining, Math.max(cost, passageTargetBytes));

    while (end - start + 1 < maxPassageLines) {
      const left = start - 1;
      const right = end + 1;
      const nearby = [left, right]
        .filter((index) => index >= 0 && index < fragment.lines.length && !occupied(index) &&
          cost + 1 + bytes(fragment.lines[index]) <= ceiling)
        .sort((a, b) => Math.abs(offset - a) - Math.abs(offset - b) || fragment.scores[b] - fragment.scores[a]);
      const next = nearby[0];
      if (next === undefined) break;
      start = Math.min(start, next);
      end = Math.max(end, next);
      cost += 1 + bytes(fragment.lines[next]);
    }

    // Whitespace within the passage stays verbatim. Keep only the surrounding lines that add context.
    while (start < offset && fragment.lines[start].trim() === "") start++;
    while (end > offset && fragment.lines[end].trim() === "") end--;
    const passage = { path: fragment.path, startLine: fragment.startLine + start, lines: fragment.lines.slice(start, end + 1),
      ...(fragment.commitSha ? { commitSha: fragment.commitSha } : {}) };
    passages.push(passage);
    remaining -= passageBytes(passage);
  }

  const limited = passages.length === 0 || anchors.some(({ fragment, offset }) =>
    !passages.some((passage) => covers(passage, fragment, fragment.startLine + offset)));
  return { passages, limited, used: budget - remaining };
}

function rankChanges(comparison: Comparison, side: "base" | "head", rulePaths: RegExp, symbols: RegExp | undefined) {
  const oppositePaths = new Set(comparison.changes.filter((change) => change.side !== side).map(({ path }) => path));
  const changes = comparison.changes.filter((change) => change.side === side)
    .sort((a, b) => compareText(a.path, b.path) || a.line - b.line);
  const fragments: RankedPassage[] = [];
  for (const { path, line, text } of changes) {
    let fragment = fragments.at(-1);
    if (!fragment || fragment.path !== path || lastLine(fragment) + 1 !== line) {
      fragment = { path, startLine: line, lines: [], scores: [],
        ...(side === "base" ? { commitSha: comparison.baseSha } : {}) };
      fragments.push(fragment);
    }
    fragment.lines.push(text);
    // Favor changed rules with both sides available. Some additions or deletions expose only one side.
    fragment.scores.push(text.trim() ? 32 * Number(oppositePaths.has(path)) + 24 * Number(rulePaths.test(basename(path))) +
      18 * Number(decision.test(text)) + 21 * Number(pair.test(text)) + 35 * Number(symbols?.test(text) ?? false) : -1);
  }
  const smallest = Math.min(...fragments.flatMap(({ scores, lines }) =>
    lines.flatMap((line, index) => scores[index] >= 0 ? [bytes(line)] : [])));
  return { fragments, smallest };
}

export function planDocumentationSteps(input: AnalysisInput, hints: readonly string[] = []): DocumentationStepInput[] {
  const profile = documentationProfile(input.profileVersion);
  const [target] = input.targets;
  if (!profile || !("checkpointed" in profile) || input.targets.length !== 1 ||
      target.key !== profile.key || target.kind !== "documentation") return [];
  const { title } = profile;
  const research = input.research;
  const integration = profile.key === "documentation/integrations";
  const focus = hintedSymbols(hints);
  const symbols = focus.length ? new RegExp(`(?<![\\w$])(?:${focus.map((symbol) => symbol.replace(/\$/gu, "\\$")).join("|")})(?![\\w$])`, "u") : undefined;
  const stepContext = { title, ...(focus.length ? { focus } : {}) };
  const comparison = input.mode === "refresh" ? research?.comparisons.find(({ key }) => key === target.key) : undefined;
  const steps: DocumentationStepInput[] = [];
  if (comparison) {
    const rulePaths = integration ? integrationRules : workflowRules;
    const base = rankChanges(comparison, "base", rulePaths, symbols);
    const head = rankChanges(comparison, "head", rulePaths, symbols);
    const paired = base.smallest + head.smallest <= sourceBudget;
    const baseBudget = paired ? Math.max(base.smallest, Math.min(sourceBudget / 2, sourceBudget - head.smallest)) : sourceBudget;
    const count = paired ? maxPassages / 2 : maxPassages;
    const before = selectPassages(base.fragments, baseBudget, count);
    const after = selectPassages(head.fragments, sourceBudget - before.used, maxPassages - before.passages.length);
    const passages = [...before.passages, ...after.passages];
    if (passages.length) steps.push({
      ...stepContext, goal: "change", passages, limited: comparison.limited || before.limited || after.limited,
    });
  }

  const currentLimited = !research || research.limited || (input.mode === "refresh" && steps.length === 0);
  const fragments = research?.fragments ?? [];
  const behavior = selectPassages(rankCurrent(fragments, "behavior", integration, [], symbols), sourceBudget, maxPassages);
  const dependencies = selectPassages(rankCurrent(fragments, "dependencies", integration, behavior.passages, symbols), sourceBudget, maxPassages);
  steps.push(
    { ...stepContext, goal: "behavior", passages: behavior.passages, limited: currentLimited || behavior.limited },
    { ...stepContext, goal: "dependencies", passages: dependencies.passages, limited: currentLimited || dependencies.limited },
  );
  return steps;
}

export function verifyDocumentationStep(target: Target, step: DocumentationStepInput, candidate: AnalysisCandidate): boolean {
  if (!AnalysisCandidate.safeParse(candidate).success || candidate.key !== target.key || candidate.kind !== target.kind ||
      candidate.expectedRevisionId !== target.expectedRevisionId || candidate.purpose !== "proposal") return false;
  // An omitted SHA is the canonical reference to the current snapshot in both the plan and the output.
  return candidate.evidence.every(({ path, start, end, quote, commitSha }) =>
    step.passages.some((passage) => passage.path === path && passage.commitSha === commitSha &&
      passage.startLine === start && lastLine(passage) === end && passage.lines.join("\n") === quote));
}

export function assembleDocumentationCandidate(
  target: Target, title: string, steps: readonly { input: DocumentationStepInput; candidate: AnalysisCandidate }[],
): AnalysisCandidate | undefined {
  const evidence = new Map<string, Evidence>();
  const sections = [`# ${title}`];
  for (const { input, candidate } of steps) {
    if (!verifyDocumentationStep(target, input, candidate)) return;
    for (const range of candidate.evidence) {
      const id = JSON.stringify([range.commitSha ?? null, range.path, range.start, range.end]);
      const previous = evidence.get(id);
      if (previous && previous.quote !== range.quote) return;
      evidence.set(id, range);
    }
    sections.push(`## ${stageHeadings[input.goal]}`, candidate.markdown.trim());
    if (input.limited) sections.push(input.goal === "change"
      ? "Сравнение ограничено предоставленными строками изменений."
      : "Охват ограничен предоставленными фрагментами снимка.");
  }

  if (evidence.size === 0) return;
  const result = AnalysisCandidate.safeParse({
    key: target.key, kind: target.kind, expectedRevisionId: target.expectedRevisionId, purpose: "proposal",
    markdown: sections.join("\n\n"), evidence: [...evidence.values()],
  });
  if (result.success) return result.data;
}
