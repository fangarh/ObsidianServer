import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { AnalysisInput } from "@project-memory/contracts/repository-analysis";
import { gitObjectBatchSize } from "./RepositoryGitObjects.ts";
import { extractBlobTerms, lexicalWords, sourceLanguage } from "./RepositorySearchTerms.ts";
import type { BlobTerms } from "./RepositorySearchTerms.ts";
import { repositoryFileCategory } from "./RepositorySnapshot.ts";
import type { RepositoryResearchSnapshot, RepositorySnapshot, RepositoryTreeEntry } from "./RepositorySnapshot.ts";

type Source = ReturnType<RepositorySnapshot["source"]>;
type File = { entry: RepositoryTreeEntry; terms: BlobTerms };
type Declarations = Map<string, RepositoryTreeEntry | null>;
type Importers = { entries: RepositoryTreeEntry[]; limited: boolean };
type Query = ReturnType<typeof queryTerms>;
type IndexedSnapshot = {
  files: Map<string, File>;
  paths: ReadonlyMap<string, RepositoryTreeEntry>;
  declarations: Declarations;
  skippedImporters: ReadonlyMap<string, Importers>;
  load: (entries: readonly RepositoryTreeEntry[]) => Promise<void>;
  finish: (selected: readonly File[]) => void;
};

export type RepositoryResearchIndexStatistics = {
  allowedFiles: number;
  indexedFiles: number;
  extractedBlobs: number;
  reusedBlobs: number;
  skippedFiles: number;
  incompleteFiles: number;
  traversalLimited: boolean;
  linkExpansionLimited: boolean;
  matchingFiles: number;
  selectedFiles: number;
  selectedBytes: number;
  ambiguousSymbols: string[];
  uncertainQueries: string[];
};

export type RepositoryResearchSelection = {
  files: AnalysisInput["files"];
  limited: boolean;
  statistics: RepositoryResearchIndexStatistics;
};

const maximumCacheWeight = 64 * 1024 * 1024;
const maximumInternWeight = 16 * 1024 * 1024;
const maximumIndexWeight = 96 * 1024 * 1024;
const maximumPathWeight = 36 * 1024 * 1024;
const maximumDeclarationWeight = 12 * 1024 * 1024;
const maximumImporterWeight = 6 * 1024 * 1024;
const maximumFocusedFiles = 64;
const maximumColdBytes = 512 * 1024 * 1024;
const maximumSelectedBytes = 768_000;
const maximumSelectedFiles = 24;
const maximumQueries = 32;
const maximumQueryCharacters = 1_000;
const maximumAnchors = 8;
const maximumDirectFocus = maximumFocusedFiles - 2 * maximumAnchors;
const confidentMatch = 55;
const weakMatch = 12;

const commonWords = new Set(["the", "and", "for", "from", "with", "how", "what", "where", "when",
  "does", "into", "about", "code", "file", "source", "test", "tests", "implementation"]);
const codeExtension = /\.[cm]?[jt]sx?$/iu;
const moduleSuffixes = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizedPath(value: string) {
  return value.replace(/\\/gu, "/").replace(/^\.\//u, "").normalize("NFKC").toLowerCase();
}

function queryTerms(input: string) {
  const phrase = input.slice(0, maximumQueryCharacters).trim();
  const paths = new Set<string>();
  const remainder = phrase.replace(/[^\s`"'<>()[\],;]+/gu, (token) => {
    const path = token.replace(/(?:#L|:)\d+(?:-L?\d+)?$/u, "");
    if (!/[\\/]/u.test(path) && !/\.(?:[cm]?[jt]sx?|cs|kts?|md|json|ya?ml|toml|xml)$/iu.test(path)) return token;
    paths.add(normalizedPath(path));
    return " ";
  });
  if (/[\\/]/u.test(phrase) && !/[?\r\n]/u.test(phrase)) paths.add(normalizedPath(phrase));
  const symbols = [...new Set(remainder.match(/[A-Za-z_$][\w$]*(?:(?:\.|::|#)[A-Za-z_$][\w$]*)*/gu)
    ?.map((symbol) => symbol.replace(/::|#/gu, "."))
    .filter((symbol) => symbol.length >= 3 && !commonWords.has(symbol.toLowerCase())) ?? [])].slice(0, 40);
  const words = [...new Set([...lexicalWords(remainder)].map(([word]) => word)
    .filter((word) => !commonWords.has(word) && !/^\d+$/u.test(word)))].slice(0, 40);
  const topical = paths.size === 0 && !symbols.some((symbol) => symbol.includes(".")) &&
    /(?:\S+\s+){2}\S/u.test(remainder.trim());
  return { phrase, paths, symbols, words, topical };
}

function pathScore(path: string, hints: Iterable<string>) {
  let score = 0;
  for (const hint of hints) {
    if (path === hint) score = Math.max(score, 240);
    else if (path.endsWith("/" + hint)) score = Math.max(score, hint.includes("/") ? 185 : 115);
    else if (path.startsWith(hint + "/")) score = Math.max(score, 80);
  }
  return score;
}

function matchScore(file: File, path: string, pathWords: ReadonlySet<string>,
  query: Query, declarations: Declarations) {
  let score = pathScore(path, query.paths);
  for (const symbol of query.symbols) {
    const declaration = declarations.get(symbol);
    if (declaration === file.entry) score = Math.max(score, symbol.includes(".") ? 145 : 110);
    else if (declaration && file.terms.references.has(symbol)) score = Math.max(score, symbol.includes(".") ? 90 : 65);
  }
  const pathMatches = query.words.filter((word) => pathWords.has(word)).length;
  const textMatches = query.words.filter((word) => file.terms.words.has(word)).length;
  const lexical = Math.min(42, pathMatches * 11 + textMatches * 4);
  const coverage = query.words.filter((word) => pathWords.has(word) || file.terms.words.has(word)).length;
  if (!score && query.topical && coverage >= 3 && coverage * 2 >= query.words.length &&
      (pathMatches >= 1 || textMatches >= 4)) {
    return confidentMatch + Math.min(20, coverage * 3 + pathMatches * 2);
  }
  return score + lexical;
}

function referencedDeclaration(symbol: string, declarations: Declarations) {
  for (let candidate = symbol; candidate;) {
    const declaration = declarations.get(candidate);
    if (declaration !== undefined) return declaration;
    candidate = candidate.slice(0, Math.max(0, candidate.lastIndexOf(".")));
  }
}

function* importPaths({ entry, terms }: File) {
  for (const specifier of terms.relativeImports) {
    yield posix.join(posix.dirname(entry.path), specifier);
  }
}

function resolveImport(path: string, paths: ReadonlyMap<string, RepositoryTreeEntry>) {
  const exact = paths.get(path);
  if (exact) return exact;
  const stem = path.replace(codeExtension, "");
  const alternatives = moduleSuffixes.flatMap((suffix) =>
    [paths.get(stem + suffix), paths.get(path + "/index" + suffix)]).filter((candidate) => candidate !== undefined);
  return alternatives.length === 1 ? alternatives[0] : undefined;
}

function importAliases(path: string) {
  const stem = path.replace(codeExtension, "");
  if (stem === path) return [path];
  const aliases = [stem, ...moduleSuffixes.map((suffix) => stem + suffix)];
  if (stem.endsWith("/index")) aliases.push(posix.dirname(stem));
  return aliases;
}

async function rankedFiles({ files, paths, declarations, skippedImporters, load }: IndexedSnapshot, queries: Query[],
  stats: RepositoryResearchIndexStatistics) {
  const ranked = new Map<File, number>();
  const best = queries.map(() => 0);
  const order = ([a, aScore]: [File, number], [b, bScore]: [File, number]) =>
    bScore - aScore || compareText(a.entry.path, b.entry.path);
  for (const file of files.values()) {
    const path = normalizedPath(file.entry.path);
    const pathWords = new Set([...lexicalWords(file.entry.path)].map(([word]) => word));
    let score = 0;
    for (const [index, query] of queries.entries()) {
      const match = matchScore(file, path, pathWords, query, declarations);
      best[index] = Math.max(best[index], match);
      score = Math.max(score, match);
    }
    if (score >= weakMatch) ranked.set(file, score);
  }

  const ambiguous = new Set<string>();
  for (const [index, query] of queries.entries()) {
    const conflicts = query.symbols.filter((symbol) => declarations.get(symbol) === null);
    for (const symbol of conflicts) ambiguous.add(symbol);
    if (best[index] < confidentMatch || (conflicts.length && best[index] < 145)) {
      stats.uncertainQueries.push(query.phrase);
    }
  }
  let anchors = [...ranked].filter(([, score]) => score >= confidentMatch)
    .sort(order).slice(0, maximumAnchors).map(([file]) => file);
  if (!anchors.length) {
    // Broad requests can still supply a representative sample to the existing
    // research builder. An unmatched query records uncertainty in the result.
    for (const file of files.values()) {
      const path = file.entry.path;
      const entryPoint = /(?:^|\/)(?:readme|program|main|index|app|application)(?:\.|\/|$)/iu.test(path);
      if (entryPoint || ranked.size < 12) ranked.set(file, Math.max(ranked.get(file) ?? 0, entryPoint ? 10 : 1));
    }
    stats.ambiguousSymbols = [...ambiguous].sort(compareText);
    return [...ranked].sort(order).map(([file]) => file);
  }

  // A weak text hit should not compete with an explicitly anchored scenario.
  for (const [file, score] of ranked) {
    if (score < confidentMatch) ranked.delete(file);
  }
  stats.linkExpansionLimited ||= ranked.size > maximumAnchors;
  const linked = new Set(anchors.map(({ entry }) => entry));
  for (const linkScore of [60, 48]) {
    const anchorSet = new Set(anchors.map(({ entry }) => entry));
    const next = new Map<RepositoryTreeEntry, number>();
    function link(entry: RepositoryTreeEntry, explicit: boolean) {
      if (linked.has(entry)) return;
      const bonus = repositoryFileCategory(entry.path) === "test" ? 9 : 0;
      next.set(entry, Math.max(next.get(entry) ?? 0, linkScore + bonus + (explicit ? 15 : 0)));
    }
    for (const anchor of anchors) {
      for (const path of importPaths(anchor)) {
        const target = resolveImport(path, paths);
        if (target) link(target, true);
      }
      for (const path of importAliases(anchor.entry.path)) {
        const importers = skippedImporters.get(path);
        if (!importers || resolveImport(path, paths) !== anchor.entry) continue;
        if (importers.limited) stats.linkExpansionLimited = true;
        for (const importer of importers.entries) link(importer, true);
      }
      for (const symbol of anchor.terms.references) {
        const declaration = referencedDeclaration(symbol, declarations);
        if (declaration) link(declaration, symbol.includes("."));
        else if (declaration === null) ambiguous.add(symbol);
      }
    }
    for (const file of files.values()) {
      const explicit = Array.from(importPaths(file)).some((path) => {
        const target = resolveImport(path, paths);
        return target && anchorSet.has(target);
      });
      if (explicit) link(file.entry, true);
      else if (Array.from(file.terms.references).some((symbol) => {
        const declaration = referencedDeclaration(symbol, declarations);
        return declaration && anchorSet.has(declaration);
      })) link(file.entry, false);
    }
    // Load only the strongest adjacent candidates missing from the retained
    // index, using entries verified during the same commit traversal.
    const strongest = [...next].sort(([a, aScore], [b, bScore]) =>
      bScore - aScore || compareText(a.path, b.path)).slice(0, maximumAnchors);
    await load(strongest.map(([entry]) => entry));
    for (const [entry, score] of next) {
      const file = files.get(entry.path);
      if (file) ranked.set(file, Math.max(score, ranked.get(file) ?? 0));
      else stats.linkExpansionLimited = true;
    }
    if (linkScore === 60 && next.size > maximumAnchors) stats.linkExpansionLimited = true;
    anchors = strongest.flatMap(([entry]) => {
      const file = files.get(entry.path);
      return file ? [file] : [];
    });
    for (const { entry } of anchors) linked.add(entry);
    if (!anchors.length) break;
  }
  stats.ambiguousSymbols = [...ambiguous].sort(compareText);
  return [...ranked].sort(order).map(([file]) => file);
}

function estimatedCacheKeyWeight(key: string) {
  return 80 + key.length * 2;
}

class ExtractionCache {
  readonly entries = new Map<string, BlobTerms>();
  readonly #termUsers = new Map<BlobTerms, number>();
  #weight = 0;

  touch(key: string, terms: BlobTerms) {
    if (this.entries.get(key) !== terms) return;
    this.entries.delete(key);
    this.entries.set(key, terms);
  }

  #remove(key: string, terms: BlobTerms) {
    this.entries.delete(key);
    const users = this.#termUsers.get(terms)!;
    this.#weight -= estimatedCacheKeyWeight(key);
    if (users === 1) {
      this.#termUsers.delete(terms);
      this.#weight -= terms.weight;
    } else {
      this.#termUsers.set(terms, users - 1);
    }
  }

  add(key: string, terms: BlobTerms, oldest?: Iterator<[string, BlobTerms]>) {
    const previous = this.entries.get(key);
    if (previous === terms) {
      this.touch(key, terms);
      return;
    }
    if (previous) this.#remove(key, previous);

    const users = this.#termUsers.get(terms) ?? 0;
    const cost = estimatedCacheKeyWeight(key) + (users ? 0 : terms.weight);
    if (!oldest && this.#weight + cost > maximumCacheWeight) return;
    this.entries.set(key, terms);
    this.#termUsers.set(terms, users + 1);
    this.#weight += cost;
    while (this.#weight > maximumCacheWeight) {
      const [oldKey, oldTerms] = oldest!.next().value!;
      this.#remove(oldKey, oldTerms);
    }
  }
}

// Different Git objects can have the same searchable features. The key stays
// local to one scan and contributes to its own bounded working set.
class TermPool {
  readonly #terms = new Map<string, BlobTerms>();
  #weight = 0;

  intern(terms: BlobTerms) {
    const key = JSON.stringify([
      terms.incomplete, [...terms.declarations], [...terms.references], [...terms.relativeImports], [...terms.words],
    ]);
    const previous = this.#terms.get(key);
    if (previous) return previous;
    const cost = 80 + key.length * 2 + terms.weight;
    if (this.#weight + cost <= maximumInternWeight) {
      this.#terms.set(key, terms);
      this.#weight += cost;
    }
    return terms;
  }
}

export class RepositoryResearchIndex {
  readonly #snapshots: RepositorySnapshot;
  readonly #cache = new ExtractionCache();

  constructor(snapshots: RepositorySnapshot) {
    this.#snapshots = snapshots;
  }

  async #index(view: RepositoryResearchSnapshot, namespace: string, queries: Query[],
    stats: RepositoryResearchIndexStatistics): Promise<IndexedSnapshot> {
    const files = new Map<string, File>();
    const paths = new Map<string, RepositoryTreeEntry>();
    const declarations: Declarations = new Map();
    const skippedImporters = new Map<string, Importers>();
    const accounted = new Set<BlobTerms>();
    const previousCache = new Map(this.#cache.entries);
    const staged = new ExtractionCache();
    const pool = new TermPool();
    const pathHints = new Set(queries.flatMap(({ paths: hints }) => [...hints]));
    const symbolHints = new Set(queries.flatMap(({ symbols }) => symbols));
    const direct = new Map<RepositoryTreeEntry, number>();
    let weight = 0;
    let pathWeight = 0;
    let declarationWeight = 0;
    let importerWeight = 0;
    let coldBytes = 0;

    function declare(entry: RepositoryTreeEntry, terms: BlobTerms) {
      for (const symbol of terms.declarations) {
        const previous = declarations.get(symbol);
        if (previous !== undefined) {
          if (previous !== entry) declarations.set(symbol, null);
          continue;
        }
        const cost = 80 + symbol.length * 2;
        if (declarationWeight + cost <= maximumDeclarationWeight) {
          declarations.set(symbol, entry);
          declarationWeight += cost;
        } else {
          stats.linkExpansionLimited = true;
        }
      }
    }

    function recordSkippedImports(file: File) {
      for (const path of importPaths(file)) {
        const existing = skippedImporters.get(path);
        const newKeyWeight = existing ? 0 : 104 + path.length * 2;
        if (importerWeight + newKeyWeight + 24 > maximumImporterWeight) {
          stats.linkExpansionLimited = true;
          continue;
        }
        const bucket = existing ?? { entries: [], limited: false };
        if (bucket.entries.length === maximumSelectedFiles) {
          bucket.limited = true;
          continue;
        }
        bucket.entries.push(file.entry);
        skippedImporters.set(path, bucket);
        importerWeight += newKeyWeight + 24;
      }
    }

    const readTerms = async (batch: readonly RepositoryTreeEntry[], focused: boolean) => {
      const candidates = batch.map((entry) => {
        const language = sourceLanguage(entry.path);
        return { entry, language, key: `${namespace}:${language}:${entry.oid}` };
      });
      const uncached = new Map<string, RepositoryTreeEntry>();
      const termsByKey = new Map<string, BlobTerms>();
      for (const { key, entry } of candidates) {
        const previous = previousCache.get(key);
        if (previous) this.#cache.touch(key, previous);
        const terms = previous ?? staged.entries.get(key);
        if (terms) {
          termsByKey.set(key, terms);
        } else {
          uncached.set(entry.oid, entry);
        }
      }
      const toRead = focused || coldBytes < maximumColdBytes ? [...uncached.values()] : [];
      const blobs = new Map(toRead.map(({ oid }, index) => [oid, index]));
      const content = await view.readBlobs(toRead);
      const result: File[] = [];
      for (const { entry, language, key } of candidates) {
        const cached = termsByKey.get(key);
        const blobIndex = blobs.get(entry.oid);
        const blob = blobIndex === undefined ? undefined : content[blobIndex];
        let terms = cached;
        if (cached) {
          stats.reusedBlobs++;
        } else if (blob && (focused || coldBytes + blob.byteLength <= maximumColdBytes)) {
          terms = pool.intern(extractBlobTerms(language, blob.text));
          stats.extractedBlobs++;
          if (!focused) coldBytes += blob.byteLength;
          termsByKey.set(key, terms);
          staged.add(key, terms);
        }
        if (terms) result.push({ entry, terms });
      }
      return result;
    };

    for await (const batch of view.batches) {
      stats.allowedFiles += batch.length;
      for (const entry of batch) {
        const cost = 192 + entry.path.length * 2;
        if (pathWeight + cost <= maximumPathWeight) {
          paths.set(entry.path, entry);
          pathWeight += cost;
        } else {
          stats.linkExpansionLimited = true;
        }
        const score = pathHints.size ? pathScore(normalizedPath(entry.path), pathHints) : 0;
        if (score <= 80) continue;
        if (direct.size === maximumDirectFocus) {
          stats.linkExpansionLimited = true;
          const weakest = [...direct].reduce((a, b) => a[1] < b[1] ? a : b);
          if (weakest[1] >= score) continue;
          direct.delete(weakest[0]);
        }
        direct.set(entry, score);
      }
      for (const file of await readTerms(batch, false)) {
        const { entry, terms } = file;
        declare(entry, terms);
        const cost = 192 + entry.path.length * 2 + (accounted.has(terms) ? 0 : terms.weight);
        if (weight + cost > maximumIndexWeight) {
          recordSkippedImports(file);
          continue;
        }
        weight += cost;
        accounted.add(terms);
        files.set(entry.path, file);
      }
    }
    const load = async (entries: readonly RepositoryTreeEntry[]) => {
      const missing = [...new Set(entries)].filter(({ path }) => !files.has(path));
      for (let offset = 0; offset < missing.length; offset += gitObjectBatchSize) {
        for (const file of await readTerms(missing.slice(offset, offset + gitObjectBatchSize), true)) {
          files.set(file.entry.path, file);
          declare(file.entry, file.terms);
        }
      }
    };
    const named = [...symbolHints].flatMap((symbol) => {
      const entry = declarations.get(symbol);
      return entry ? [entry] : [];
    });
    const focused = [...new Set([...direct.keys(), ...named])].filter(({ path }) => !files.has(path));
    if (focused.length > maximumDirectFocus) stats.linkExpansionLimited = true;
    await load(focused.slice(0, maximumDirectFocus));
    return { files, paths, declarations, skippedImporters, load, finish: (selected) => {
      stats.indexedFiles = files.size;
      stats.skippedFiles = stats.allowedFiles - files.size + view.coverage.skippedEntries;
      stats.incompleteFiles = [...files.values()].filter(({ terms }) => terms.incomplete).length;
      stats.traversalLimited = view.coverage.traversalLimited;
      // Admission follows traversal so misses cannot evict unchanged objects
      // before the current scan reaches them.
      const oldest = this.#cache.entries.entries();
      for (const [key, terms] of staged.entries) this.#cache.add(key, terms, oldest);
      for (const { entry, terms } of selected) {
        this.#cache.add(`${namespace}:${sourceLanguage(entry.path)}:${entry.oid}`, terms, oldest);
      }
    } };
  }

  async select(projectId: string, source: Source, commitSha: string, queries: string[]): Promise<RepositoryResearchSelection> {
    const namespace = createHash("sha256").update(JSON.stringify([
      projectId, source.provider, source.repositoryId, source.gitDir, [...source.paths].sort(compareText),
    ])).digest("hex");
    const hints = queries.slice(0, maximumQueries).map(queryTerms).filter(({ phrase }) => phrase);
    const statistics: RepositoryResearchIndexStatistics = {
      allowedFiles: 0, indexedFiles: 0, extractedBlobs: 0, reusedBlobs: 0, skippedFiles: 0, incompleteFiles: 0,
      traversalLimited: false, linkExpansionLimited: false, matchingFiles: 0, selectedFiles: 0, selectedBytes: 0,
      ambiguousSymbols: [], uncertainQueries: [],
    };
    return this.#snapshots.withResearchSnapshot(source, commitSha, async (view) => {
      const indexed = await this.#index(view, namespace, hints, statistics);
      const ranked = await rankedFiles(indexed, hints, statistics);
      statistics.matchingFiles = ranked.length;
      const selected = ranked.slice(0, maximumSelectedFiles);
      indexed.finish(selected);
      const requested = selected.map(({ entry }) => entry);
      const blobs = await view.readBlobs(requested);
      const files: AnalysisInput["files"] = [];
      for (const [index, { path }] of requested.entries()) {
        const blob = blobs[index];
        if (!blob) {
          statistics.skippedFiles++;
          continue;
        }
        if (statistics.selectedBytes + blob.byteLength > maximumSelectedBytes) continue;
        statistics.selectedBytes += blob.byteLength;
        files.push({ path, category: repositoryFileCategory(path), text: blob.text });
      }
      statistics.selectedFiles = files.length;
      const limited = statistics.traversalLimited || statistics.linkExpansionLimited || statistics.skippedFiles > 0 ||
        statistics.incompleteFiles > 0 || statistics.ambiguousSymbols.length > 0 || statistics.uncertainQueries.length > 0 ||
        statistics.selectedFiles < statistics.matchingFiles ||
        (!hints.length && indexed.files.size > 0) || queries.length > maximumQueries ||
        queries.slice(0, maximumQueries).some((query) => query.length > maximumQueryCharacters);
      return { files, limited, statistics };
    });
  }
}
