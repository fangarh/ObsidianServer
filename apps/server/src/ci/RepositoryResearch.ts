import { CommitSha } from "@project-memory/contracts/ids";
import type { DocumentKey } from "@project-memory/contracts/ids";
import type { AnalysisInput } from "@project-memory/contracts/repository-analysis";
import { permittedRepositoryPath, repositoryLines } from "./RepositorySnapshot.ts";
import type { RepositorySnapshot } from "./RepositorySnapshot.ts";

type Research = NonNullable<AnalysisInput["research"]>;
type SnapshotFile = AnalysisInput["files"][number];
type SnapshotDiff = Omit<Awaited<ReturnType<RepositorySnapshot["researchDiff"]>>, "additionalFiles">;
type Baseline = { key: DocumentKey; baseSha: string };

// UTF-8 bytes of serialized research, including paths, JSON escaping, and line numbers.
export const repositoryResearchBudget = 24_000;
const minResearchBudget = 4_000;
const maxComparisonBudget = 11_000;
const maxFragments = 48;
const maxLineBytes = 1_000;
const maxFragmentBytes = 4_000;

type IndexedFile = {
  path: string;
  category: SnapshotFile["category"];
  lines: string[];
  anchors: Anchor[];
  byLine: Map<number, Anchor>;
  scopes: (Anchor | undefined)[];
  owners: (Anchor | undefined)[];
};

type Anchor = {
  file: IndexedFile;
  line: number;
  score: number;
  scope?: Anchor;
  owner?: Anchor;
  definitions: string[];
  uses: string[];
  links: Set<Anchor>;
};

type Window = { file: IndexedFile; line: number; score: number };

const typeDeclaration = /\b(?:class|interface|record(?:\s+(?:class|struct))?|struct|enum|object|type)\s+([A-Za-z_$][\w$]*)/u;
const functionDeclaration = /\b(?:fun\s+(?:[\w$.]+\.)?|function\s+|export\s+(?:const|let)\s+)([A-Za-z_$][\w$]*)/u;
const typedMethod = /^\s*(?:(?:public|private|internal|protected|static|abstract|async|sealed|virtual|override|partial|new|readonly|extern)\s+)*[\w.]+(?:<[\w.,?<> [\]]+>)?(?:\[\])?\??\s+([A-Za-z_]\w*)\s*(?:<[\w, ]+>)?\(/u;
const classMethod = /^\s*(?:(?:public|private|protected|static|async|override)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::|\{)/u;
const keywords = new Set(["await", "return", "throw", "new", "yield", "if", "else", "for", "while", "switch",
  "catch", "foreach", "using", "when", "lock", "nameof", "typeof", "constructor", "super", "this"]);
const ignoredSymbols = new Set(["Task", "Promise", "String", "Object", "Value", "Exception", "CancellationToken",
  "Console", "Math", "DateTime", "Get", "Set", "Add", "Run", "Invoke", "List", "Select", "Where", "WriteLine"]);
const configPath = /(?:\.(?:csproj|slnx?|json|ya?ml|toml|xml|gradle(?:\.kts)?|properties)|(?:^|\/)Dockerfile)$/iu;
const manifestPath = /(?:\.(?:csproj|slnx?|gradle(?:\.kts)?)|(?:^|\/)(?:package\.json|AndroidManifest\.xml|Cargo\.toml|pyproject\.toml))$/iu;

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const compareWindow = (a: Window, b: Window) => b.score - a.score || compareText(a.file.path, b.file.path) || a.line - b.line;
const serializedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function strippedCode(text: string) {
  return text.replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/gu,
    (match) => match.replace(/[^\n]/gu, " "));
}

function symbols(code: string) {
  const found = new Set<string>();
  for (const [name] of code.matchAll(/\b[A-Z][\w$]*[a-z][\w$]*/gu)) found.add(name);
  for (const [, name] of code.matchAll(/([A-Za-z_$][\w$]*)\s*(?:<[\w$.,?<> [\]]+>)?\(/gu)) found.add(name);
  for (const [, owner, member] of code.matchAll(/\b([A-Z][\w$]+)\.([A-Za-z_$][\w$]*)\s*\(/gu)) {
    found.add(`member:${owner}.${member}`);
  }
  for (const [, named, single] of code.matchAll(/\b(?:import|export)\s+(?:type\s+)?(?:\{([^}]+)\}|([\w$]+))/gu)) {
    for (const [binding] of (named ?? single).matchAll(/[A-Za-z_$][\w$]*/gu)) found.add(binding);
  }
  return [...found].filter((name) => name.length >= 3 && !keywords.has(name) && !ignoredSymbols.has(name));
}

function declaration(code: string, path: string) {
  const type = typeDeclaration.exec(code)?.[1];
  if (type) return { type, name: type };
  const firstWord = /^\s*(\w+)/u.exec(code)?.[1];
  const method = firstWord && !keywords.has(firstWord) && (/\.cs$/iu.test(path) ? typedMethod.exec(code)?.[1] :
    /\.[cm]?[jt]sx?$/iu.test(path) ? classMethod.exec(code)?.[1] : undefined);
  const name = functionDeclaration.exec(code)?.[1] || method;
  return name && !keywords.has(name) ? { name } : undefined;
}

function role(code: string, file: IndexedFile) {
  if (file.category === "test") return /(?:\b(?:it|test|describe)\s*\(|\[(?:Fact|Theory|Test)\b|@Test\b)/u.test(code) ? 58 : 0;
  if (/\b(?:Add(?:HostedService|Scoped|Singleton|Transient|Controllers)|Map(?:Get|Post|Put|Delete|Controllers)|bindSingleton|singleOf)\s*[<(]/u.test(code)) return 90;
  if (/\b(?:BackgroundService|ControllerBase)\b|\b(?:ExecuteAsync|main|Main|onCreate)\s*\(|^\s*\[(?:HttpGet|HttpPost|Route)\b/u.test(code)) return 78;
  if (/^\s*(?:namespace|package)\s+\w/u.test(code)) return 45;
  return 0;
}

function indexFile({ path, category, text }: SnapshotFile): IndexedFile {
  const lines = repositoryLines(text);
  const file: IndexedFile = { path, category, lines, anchors: [], byLine: new Map(), scopes: [], owners: [] };
  const config = configPath.test(path);
  const codeLines = category === "documentation" || config ? lines : repositoryLines(strippedCode(text));
  let scope: Anchor | undefined;
  let owner: Anchor | undefined;
  for (const [index, raw] of lines.entries()) {
    const code = codeLines[index] ?? "";
    file.scopes.push(scope);
    file.owners.push(owner);
    if (!code.trim() || code.length > 2_000) continue;

    const anchor: Anchor = { file, line: index + 1, score: 0, scope, owner, definitions: [], uses: [], links: new Set() };
    if (category === "documentation") {
      anchor.score = /^\s*#{1,3}\s/u.test(code) ? 22 : 0;
    } else if (config) {
      if (/^\s*(?:#|\/\/|<!--)/u.test(code)) continue;
      const property = /^\s*["']?([\w.-]+)["']?\s*[:=]/u.exec(code)?.[1];
      if (property) anchor.definitions.push(`setting:${property}`);
      anchor.uses = symbols(code);
      anchor.score = /ProjectReference|PackageReference|<Project\b|\b(?:dependencies|plugins|implementation)\b|<application\b/u.test(code) ? 60 : 0;
      const project = /(?:^|\/)([^/]+)\.csproj$/iu.exec(path)?.[1];
      if (project && /<Project\b/u.test(code)) anchor.definitions.push(`project:${project}`);
      const reference = /<ProjectReference\s+Include=["'](?:[^"']*[\\/])?([^\\/"']+)\.csproj["']/iu.exec(code)?.[1];
      if (reference) anchor.uses.push(`project:${reference}`);
    } else {
      const declared = declaration(code, path);
      if (declared) {
        anchor.definitions.push(declared.name);
        scope = anchor.scope = anchor;
        file.scopes[index] = scope;
        if (declared.type) {
          owner = anchor.owner = anchor;
          file.owners[index] = owner;
        } else if (owner) {
          anchor.definitions.push(`member:${owner.definitions[0]}.${declared.name}`);
        }
      }
      anchor.uses = symbols(code).filter((name) => !anchor.definitions.includes(name));
      const module = /^\s*namespace\s+([\w.]+)/u.exec(code)?.[1];
      if (module) {
        const parts = module.split(".");
        for (let i = 1; i <= parts.length; i++) anchor.uses.push(`project:${parts.slice(0, i).join(".")}`);
      }
      if (/\b(?:GetSection|GetConnectionString|GetValue)\s*[<(]/u.test(code)) {
        const setting = /\b(?:GetSection|GetConnectionString|GetValue)(?:<[^>]+>)?\s*\(\s*["']([\w.-]+)["']/u.exec(raw)?.[1];
        if (setting) anchor.uses.push(`setting:${setting}`);
      }
      anchor.score = role(code, file);
    }
    if (anchor.score || anchor.definitions.length || anchor.uses.length) {
      file.anchors.push(anchor);
      file.byLine.set(anchor.line, anchor);
    }
  }
  return file;
}

function connectSymbols(files: IndexedFile[]) {
  const definitions = new Map<string, Anchor[]>();
  for (const file of files) {
    for (const anchor of file.anchors) {
      for (const symbol of anchor.definitions) {
        const matches = definitions.get(symbol) ?? [];
        matches.push(anchor);
        definitions.set(symbol, matches);
      }
    }
  }
  const unique = new Map([...definitions].filter(([, matches]) => matches.every(({ file }) => file === matches[0].file)));
  for (const file of files) {
    for (const anchor of file.anchors) {
      for (const symbol of anchor.uses) {
        const matches = unique.get(symbol);
        if (!matches) continue;
        for (const declared of matches) {
          anchor.links.add(declared);
          declared.links.add(anchor);
        }
      }
    }
  }
  return unique;
}

function compareBaselines(baselines: { key: DocumentKey; baseSha: CommitSha }[], diffs: ReadonlyMap<string, SnapshotDiff>, budget: number) {
  const comparisons: Research["comparisons"] = [];
  let remaining = budget - 2;
  for (const { key, baseSha } of baselines) {
    const comparison = { key, baseSha, changes: [], limited: diffs.get(baseSha)?.limited ?? true };
    const cost = serializedBytes(comparison) + 1;
    if (cost > remaining) continue;
    remaining -= cost;
    comparisons.push(comparison);
  }
  const rankedChanges = new Map([...diffs].map(([baseSha, { changes }]) => {
    const groups = new Map<string, number>();
    const ranked = changes.map((change, index) => {
      const group = `${change.side}:${change.path}`;
      const rank = groups.get(group) ?? 0;
      groups.set(group, rank + 1);
      return { index, rank };
    }).sort((a, b) => a.rank - b.rank || a.index - b.index);
    return [baseSha, { changes, ranked }];
  }));
  const selected: number[][] = comparisons.map(() => []);
  let pending = true;
  // Sample each changed path and side across targets before filling from any one hunk.
  for (let offset = 0; pending && remaining > 0; offset++) {
    pending = false;
    for (const [target, { baseSha }] of comparisons.entries()) {
      const sample = rankedChanges.get(baseSha);
      const item = sample?.ranked[offset];
      if (!sample || !item) continue;
      pending = true;
      const change = sample.changes[item.index];
      const cost = serializedBytes(change) + 1;
      if (cost > remaining || serializedBytes(change.text) > maxLineBytes) continue;
      selected[target].push(item.index);
      remaining -= cost;
    }
  }
  for (const [target, comparison] of comparisons.entries()) {
    const sample = rankedChanges.get(comparison.baseSha);
    if (!sample) continue;
    comparison.changes = selected[target].sort((a, b) => a - b).map((index) => sample.changes[index]);
    comparison.limited ||= comparison.changes.length < sample.changes.length;
  }
  return comparisons;
}

function selectWindows(files: IndexedFile[], diffs: ReadonlyMap<string, SnapshotDiff>, focusPaths: readonly string[]) {
  const candidates = new Map<IndexedFile, Map<number, Window>>();
  const byPath = new Map(files.map((file) => [file.path, file]));
  const definitions = connectSymbols(files);
  const seed = (file: IndexedFile, line: number, score: number) => {
    if (!file.lines.length) return;
    const index = Math.min(file.lines.length, line);
    const windows = candidates.get(file) ?? new Map<number, Window>();
    if ((windows.get(index)?.score ?? 0) < score) windows.set(index, { file, line: index, score });
    candidates.set(file, windows);
  };
  for (const { changes, headAnchors } of diffs.values()) {
    for (const change of [...headAnchors, ...changes.filter(({ side }) => side === "head")]) {
      const file = byPath.get(change.path);
      if (file) seed(file, change.line, 120);
    }
    for (const { path, text } of changes.filter(({ side }) => side === "base")) {
      const code = strippedCode(text);
      const declared = declaration(code, path)?.name;
      for (const name of declared ? [declared, ...symbols(code)] : symbols(code)) {
        for (const anchor of definitions.get(name) ?? []) seed(anchor.file, anchor.line, 108);
      }
    }
  }

  let limited = false;
  const anchors = files.flatMap((file) => file.anchors);
  const entries = anchors.filter(({ score }) => score >= 78).sort(compareWindow);
  const manifests = anchors.filter(({ file, score }) => score === 60 && manifestPath.test(file.path)).sort(compareWindow);
  const seedRoles = (points: Anchor[], cap: number) => {
    const seen = new Set<IndexedFile>();
    for (const anchor of points) {
      if (seen.has(anchor.file)) continue;
      if (seen.size === cap) {
        limited = true;
        break;
      }
      seen.add(anchor.file);
      seed(anchor.file, anchor.line, anchor.score);
    }
  };
  const focusedFiles = focusPaths.slice(0, 4).flatMap((path) => byPath.get(path) ?? []);
  for (const [rank, file] of focusedFiles.entries()) {
    const first = file.anchors.find(({ score }) => score >= 78) ?? file.anchors[0];
    seed(file, first?.line ?? 1, (diffs.size ? 76 : 100) - rank * 3);
  }
  if (!candidates.size) {
    seedRoles(entries, 8);
    if (!entries.length) {
      const linked = anchors.filter((anchor) => [...anchor.links].some(({ file }) => file !== anchor.file));
      const fallback = linked.length ? linked : anchors.filter(({ score, definitions }) => score || definitions.length);
      seedRoles(fallback.map((anchor) => ({ ...anchor, score: Math.max(42, anchor.score) })).sort(compareWindow), 8);
    }
    if (!candidates.size) {
      for (const file of files.slice(0, 8)) seed(file, 1, 25);
      limited ||= files.length > 8;
    }
  }
  seedRoles(manifests, 4);

  const byScope = new Map<Anchor, Anchor[]>();
  for (const anchor of anchors) {
    for (const scope of new Set([anchor.scope, anchor.owner])) {
      if (!scope || (!anchor.links.size && !anchor.definitions.length && anchor.score < 58)) continue;
      const members = byScope.get(scope) ?? [];
      members.push(anchor);
      byScope.set(scope, members);
    }
  }
  let frontier = [...candidates.values()].flatMap((windows) => [...windows.values()]).sort(compareWindow);
  const expanded = new Set<Anchor>();
  const inspectedScopes = new Set<Anchor>();
  for (let depth = 0; depth < 4 && frontier.length; depth++) {
    const next: Window[] = [];
    for (const { file, line, score } of frontier) {
      const scope = file.scopes[line - 1];
      const owner = file.owners[line - 1];
      const atLine = file.byLine.get(line);
      const related = new Set([atLine, scope, owner]);
      if (scope && !inspectedScopes.has(scope)) {
        inspectedScopes.add(scope);
        for (const anchor of byScope.get(scope) ?? []) related.add(anchor);
      }
      if (!scope) for (let neighbor = line - 5; neighbor <= line + 5; neighbor++) related.add(file.byLine.get(neighbor));

      const relevant = [...related].filter((anchor): anchor is Anchor => !!anchor && !expanded.has(anchor))
        .sort((a, b) => Number(b === atLine || b === scope || b === owner) - Number(a === atLine || a === scope || a === owner) ||
          Number(b.links.size > 0) - Number(a.links.size > 0) ||
          b.score - a.score || Math.abs(a.line - line) - Math.abs(b.line - line) || a.line - b.line);
      limited ||= relevant.length > 12;
      for (const anchor of relevant.slice(0, 12)) {
        expanded.add(anchor);
        seed(anchor.file, anchor.line, score - 5);
        const linked = [...anchor.links].sort(compareWindow);
        limited ||= linked.length > 12;
        for (const to of linked.slice(0, 12)) {
          seed(to.file, to.line, score - 9);
          if (!expanded.has(to)) next.push({ file: to.file, line: to.line, score: score - 9 });
        }
      }
    }
    frontier = next.sort(compareWindow);
  }
  limited ||= frontier.length > 0;
  const windows = [...candidates.values()].flatMap((windows) => [...windows.values()]).sort(compareWindow);
  // Use any remaining budget for later branches and gaps in short ranked files.
  for (const file of focusedFiles) {
    if (file.lines.length > 120) continue;
    for (let line = 1; line <= file.lines.length; line++) windows.push({ file, line, score: 0 });
  }
  return { windows, limited };
}

export async function buildRepositoryResearch(snapshots: RepositorySnapshot, source: ReturnType<RepositorySnapshot["source"]>,
  commitSha: string, files: readonly SnapshotFile[], baselines: readonly Baseline[],
  researchBudgetBytes = repositoryResearchBudget, focusPaths: readonly string[] = []): Promise<Research> {
  const budget = Number.isFinite(researchBudgetBytes) ?
    Math.min(repositoryResearchBudget, Math.max(minResearchBudget, Math.floor(researchBudgetBytes))) : repositoryResearchBudget;
  const allowed = files.filter(({ path }) => permittedRepositoryPath(source, path));
  const headFiles = new Map(allowed.map(({ path, text }) => [path, text]));
  const orderedBaselines = baselines.flatMap(({ key, baseSha }) => {
    const parsed = CommitSha.safeParse(baseSha);
    return parsed.success ? [{ key, baseSha: parsed.data }] : [];
  }).sort((a, b) => compareText(a.key, b.key)).slice(0, 16);
  const distinctBases = new Set(orderedBaselines.map(({ baseSha }) => baseSha));
  const pathLimit = Math.min(16, Math.floor(64 / Math.max(1, distinctBases.size)));
  const diffs = new Map<string, SnapshotDiff>();
  // Changed files take precedence when the initial snapshot sample filled up.
  let additionalBytes = 500_000;
  let additionalFilesLimited = false;
  for (const baseSha of distinctBases) {
    const { additionalFiles, ...diff } = await snapshots.researchDiff(source, baseSha, commitSha, headFiles, pathLimit);
    for (const file of additionalFiles) {
      const bytes = Buffer.byteLength(file.text);
      if (bytes > additionalBytes) {
        additionalFilesLimited = true;
        continue;
      }
      allowed.push(file);
      headFiles.set(file.path, file.text);
      additionalBytes -= bytes;
    }
    diffs.set(baseSha, diff);
  }
  const comparisons = compareBaselines(orderedBaselines, diffs, Math.min(maxComparisonBudget, Math.floor(budget / 2)));
  const indexed = allowed.map(indexFile).sort((a, b) => compareText(a.path, b.path));
  const { windows, limited } = selectWindows(indexed, diffs, focusPaths);
  const research: Research = { comparisons, fragments: [], limited: limited || additionalFilesLimited ||
    files.some(({ path }) => !permittedRepositoryPath(source, path)) ||
    comparisons.length !== baselines.length || comparisons.some((comparison) => comparison.limited) };
  let remaining = budget - serializedBytes({ ...research, limited: false });
  const windowBudget = Math.min(maxFragmentBytes, Math.floor(budget / 5));
  const covered = new Map<string, { start: number; end: number }[]>();
  for (const { file, line } of windows) {
    const ranges = covered.get(file.path) ?? [];
    const covers = (number: number) => ranges.some(({ start, end }) => start <= number && number <= end);
    if (covers(line)) continue;
    if (research.fragments.length === maxFragments || serializedBytes(file.lines[line - 1]) > maxLineBytes) {
      research.limited = true;
      continue;
    }
    let start = line;
    let end = line;
    const fragment = { path: file.path, category: file.category, startLine: line, lines: [file.lines[line - 1]] };
    let cost = serializedBytes(fragment) + 1;
    if (cost > remaining) {
      research.limited = true;
      continue;
    }
    const ceiling = Math.min(Math.max(cost, windowBudget), remaining);
    for (let distance = 1; distance <= 8; distance++) {
      for (const neighbor of [line - distance, line + distance]) {
        if (neighbor < Math.max(1, line - 5) || neighbor > file.lines.length || covers(neighbor) ||
            (neighbor !== start - 1 && neighbor !== end + 1)) continue;
        const text = file.lines[neighbor - 1];
        const added = serializedBytes(text) + 1;
        if (added - 1 > maxLineBytes || cost + added > ceiling) {
          research.limited = true;
          continue;
        }
        if (neighbor < start) {
          start = neighbor;
          fragment.lines.unshift(text);
        } else {
          end = neighbor;
          fragment.lines.push(text);
        }
        cost += added;
      }
    }
    fragment.startLine = start;
    research.fragments.push(fragment);
    ranges.push({ start, end });
    covered.set(file.path, ranges);
    remaining -= cost;
  }
  return research;
}
