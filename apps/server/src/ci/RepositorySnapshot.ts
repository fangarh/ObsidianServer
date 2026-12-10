import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { CommitSha, DocumentKey, RepositoryIdentity } from "@project-memory/contracts/ids";
import type { RepositoryBinding } from "@project-memory/contracts/ids";
import type { DiffLine, PrReviewRequest, ReviewDiff } from "@project-memory/contracts/pr-review";
import { SourcePath } from "@project-memory/contracts/repository-analysis";
import type { AnalysisInput } from "@project-memory/contracts/repository-analysis";
import { z } from "zod";
import { readVerifiedBlob } from "../../../worker/src/symbols/GitSnapshot.ts";
import { ProjectError } from "../access/ProjectAccessPolicy.ts";
import { gitObjectBatchSize, localGitEnvironment, sourceUnavailable as unavailable, withGitObjects } from "./RepositoryGitObjects.ts";
import type { ReadGitObjects } from "./RepositoryGitObjects.ts";

const git = promisify(execFile);
const sourceSchema = RepositoryIdentity.extend({
  gitDir: z.string().refine(isAbsolute),
  paths: z.array(SourcePath).min(1).max(64),
  publishKeys: z.array(DocumentKey).max(16).default([]),
  reviewPlanPaths: z.array(SourcePath).max(64).default([]),
});
type Source = z.infer<typeof sourceSchema>;

export async function readRepositorySources(path: string) {
  const sources = z.array(sourceSchema).parse(JSON.parse(await readFile(path, "utf8")));
  const identities = new Set(sources.map(({ provider, repositoryId }) => JSON.stringify([provider, repositoryId])));
  if (identities.size !== sources.length) throw new Error("Duplicate repository analysis source");
  return sources;
}

export function permittedRepositoryPath(source: Source, path: string) {
  return SourcePath.safeParse(path).success && source.paths.some((prefix) => path === prefix || path.startsWith(prefix + "/"));
}

export function repositoryFileCategory(path: string): AnalysisInput["files"][number]["category"] {
  if (/(^|[/.])(?:tests?|specs?)(\/|$)|[._](?:test|spec)\./iu.test(path) || /(?:Tests?|Specs?)\.cs$/u.test(path)) return "test";
  if (/(^|\/)(contracts?|schemas?)(\/|$)|(?:\.schema\.json|openapi\.ya?ml)$/iu.test(path)) return "contract";
  if (/\.md$/iu.test(path)) return "documentation";
  return "source";
}

export type RepositoryTreeEntry = Readonly<{ path: string; oid: string }>;
type SnapshotText = { text: string; byteLength: number };
type TreeCoverage = { skippedEntries: number; traversalLimited: boolean };
export type RepositoryResearchSnapshot = {
  batches: AsyncIterable<readonly RepositoryTreeEntry[]>;
  readBlobs: (batch: readonly RepositoryTreeEntry[]) => Promise<(SnapshotText | undefined)[]>;
  coverage: Readonly<TreeCoverage>;
};

const maximumBlobBytes = 128_000;
const maximumTreeBytes = 16 * 1024 * 1024;
const maximumActiveTreeBytes = 48 * 1024 * 1024;
const maximumTreeEntries = 250_000;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const filenameUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeBlob(bytes: Buffer): SnapshotText | undefined {
  if (bytes.length > maximumBlobBytes || bytes.includes(0)) return;
  try {
    return { text: utf8.decode(bytes), byteLength: bytes.length };
  } catch {
    return;
  }
}

function* rawTreeEntries(tree: Buffer) {
  for (let offset = 0; offset < tree.length;) {
    const separator = tree.indexOf(32, offset);
    const end = tree.indexOf(0, offset);
    if (separator <= offset || separator >= end || end + 21 > tree.length) throw unavailable();
    yield { mode: tree.toString("latin1", offset, separator), name: tree.subarray(separator + 1, end),
      oid: tree.toString("hex", end + 1, end + 21) };
    offset = end + 21;
  }
}

async function* visitTree(source: Source, read: ReadGitObjects, oid: string, directory: string,
  activeBytes: number, traversal: TreeCoverage & { entries: number }): AsyncGenerator<RepositoryTreeEntry> {
  const [tree] = await read("tree", [oid], Math.min(maximumTreeBytes, maximumActiveTreeBytes - activeBytes));
  if (!tree) {
    traversal.traversalLimited = true;
    return;
  }

  // Reject duplicate directory entries before yielding paths, including file/tree
  // duplicates whose raw Git order need not be adjacent.
  const names = new Set<string>();
  for (const { name } of rawTreeEntries(tree)) {
    if (++traversal.entries > maximumTreeEntries) {
      traversal.traversalLimited = true;
      return;
    }
    const key = name.toString("latin1");
    if (names.has(key)) throw unavailable();
    names.add(key);
  }
  names.clear();
  for (const { mode, name, oid: childOid } of rawTreeEntries(tree)) {
    let segment: string;
    try {
      segment = filenameUtf8.decode(name);
    } catch {
      traversal.skippedEntries++;
      continue;
    }
    if (segment.includes("/") || !SourcePath.safeParse(segment).success) {
      traversal.skippedEntries++;
      continue;
    }
    const path = directory ? `${directory}/${segment}` : segment;
    const inScope = source.paths.some((prefix) => path === prefix || path.startsWith(prefix + "/"));
    const scopeBelow = source.paths.some((prefix) => prefix.startsWith(path + "/"));
    if (!inScope && !scopeBelow) continue;
    if (path.length > 400) {
      traversal.skippedEntries++;
    } else if (mode === "40000") {
      if (traversal.entries >= maximumTreeEntries) {
        traversal.traversalLimited = true;
      } else {
        yield* visitTree(source, read, childOid, path, activeBytes + tree.length, traversal);
      }
    } else if (inScope && (mode === "100644" || mode === "100755")) {
      yield Object.freeze({ path, oid: childOid });
    } else {
      traversal.skippedEntries++;
    }
  }
}

const diffArgs = ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
  "--no-color", "--no-relative"];

type SnapshotDiff = {
  changes: DiffLine[];
  headAnchors: { path: string; line: number }[];
  additionalFiles: AnalysisInput["files"];
  limited: boolean;
};

function changedLines(path: string, patch: string) {
  const lines: DiffLine[] = [];
  const headAnchors: SnapshotDiff["headAnchors"] = [];
  let base = 0;
  let head = 0;
  let inHunk = false;
  if (/^(?:old mode|new mode|deleted file mode|new file mode|index [0-9a-f.]+) (?:120000|160000)$/mu.test(patch)) return;
  const rows = patch.split("\n");
  for (const [index, row] of rows.entries()) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(row);
    if (header) {
      base = Number(header[1]);
      head = Number(header[2]);
      inHunk = true;
      if (header[3] === "0") headAnchors.push({ path, line: Math.max(1, head) });
    } else if (inHunk && (row.startsWith("-") || row.startsWith("+"))) {
      const side = row[0] === "-" ? "base" : "head";
      const line = side === "base" ? base++ : head++;
      const text = rows[index + 1]?.startsWith("\\ ") ? row.slice(1) : row.slice(1).replace(/\r$/u, "");
      lines.push({ path, side, line, text });
    } else if (inHunk && row.startsWith(" ")) {
      base++;
      head++;
    }
  }
  return lines.length ? { lines, headAnchors } : undefined;
}

export function repositoryLines(text: string) {
  const lines = text.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export class RepositorySnapshot {
  readonly #sources: readonly Source[];

  constructor(sources: readonly Source[]) {
    this.#sources = sources;
  }

  source({ provider, repositoryId }: Pick<RepositoryBinding, "provider" | "repositoryId">) {
    const source = this.#sources.find((entry) => entry.provider === provider && entry.repositoryId === repositoryId);
    if (!source) throw unavailable();
    return source;
  }

  async #git(source: Source, args: string[]) {
    try {
      const { stdout } = await git("git", ["--git-dir", source.gitDir, "--literal-pathspecs", ...args], {
        cwd: dirname(process.execPath), encoding: "utf8", timeout: 8_000, maxBuffer: 2 * 1024 * 1024,
        env: localGitEnvironment(),
      });
      return stdout;
    } catch {
      throw unavailable();
    }
  }

  async head(source: Source, ref: string) {
    const parsed = CommitSha.safeParse((await this.#git(source, ["rev-parse", "--verify", ref + "^{commit}"])).trim());
    if (!parsed.success) throw unavailable();
    return parsed.data;
  }

  async pullRequest(source: Source, ref: string, pullRequestId: string) {
    const pullRef = `refs/pull/${pullRequestId}/head`;
    const records = (await this.#git(source, ["for-each-ref", "--format=%(refname) %(objectname) %(objecttype)", ref, pullRef]))
      .split("\n").map((record) => record.split(" "));
    const sha = (name: string) => CommitSha.safeParse(records.find(([key, , type]) => key === name && type === "commit")?.[1]).data;
    return { baseSha: sha(ref), headSha: sha(pullRef) };
  }

  async reviewDiff(source: Source, { baseSha, headSha }: PrReviewRequest): Promise<ReviewDiff> {
    const comparisonBaseSha = CommitSha.parse((await this.#git(source, ["merge-base", baseSha, headSha])).trim());
    const args = diffArgs;
    const paths = (await this.#git(source, [...args, "--name-only", "-z", comparisonBaseSha, headSha, "--"]))
      .split("\0").filter(Boolean);
    const allowed = paths.filter((path) => permittedRepositoryPath(source, path));
    let limited = allowed.length !== paths.length || allowed.length > 24;
    let bytes = 0;
    const lines: DiffLine[] = [];
    for (const path of allowed.slice(0, 24)) {
      const patch = await this.#git(source, [...args, "--unified=0", comparisonBaseSha, headSha, "--", path]);
      const changes = changedLines(path, patch)?.lines;
      if (!changes) limited = true;
      const planOnly = source.reviewPlanPaths.some((prefix) => path === prefix || path.startsWith(prefix + "/"));
      for (const line of changes ?? []) {
        if (planOnly) line.planOnly = true;
        const cost = Buffer.byteLength(JSON.stringify(line));
        if (lines.length === 180 || bytes + cost > 24_000 || /[\0\uFFFD]/u.test(line.text) || cost > 1_000) {
          limited = true;
          continue;
        }
        lines.push(line);
        bytes += cost;
      }
    }
    return { comparisonBaseSha, lines, limited };
  }

  async researchDiff(source: Source, baseSha: string, headSha: string,
    headFiles: ReadonlyMap<string, string>, pathLimit: number): Promise<SnapshotDiff> {
    const result: SnapshotDiff = { changes: [], headAnchors: [], additionalFiles: [], limited: false };
    if (!CommitSha.safeParse(baseSha).success || !CommitSha.safeParse(headSha).success) {
      return { ...result, limited: true };
    }
    const args = [...diffArgs, "--diff-algorithm=myers", "--no-indent-heuristic", "--ignore-submodules=none"];
    let listing: string;
    try {
      if ((await this.#git(source, ["cat-file", "-t", baseSha])).trim() !== "commit") return { ...result, limited: true };
      if (headSha !== baseSha && (await this.#git(source, ["cat-file", "-t", headSha])).trim() !== "commit") {
        return { ...result, limited: true };
      }
      if ((await this.#git(source, ["rev-parse", "--is-shallow-repository"])).trim() === "true") {
        const shallow = (await this.#git(source, ["rev-parse", "--path-format=absolute", "--git-path", "shallow"])).trim();
        const boundaries = await readFile(shallow, "utf8").catch(() => undefined);
        if (!boundaries || boundaries.split(/\r?\n/u).includes(baseSha)) return { ...result, limited: true };
      }
      listing = await this.#git(source, [...args, "--raw", "--no-abbrev", "-z", baseSha, headSha, "--", ...source.paths]);
    } catch (error) {
      if (!(error instanceof ProjectError) || error.statusCode !== 503) throw error;
      return { ...result, limited: true };
    }

    const entries = listing.split("\0");
    const paths = [];
    for (let offset = 0; offset + 1 < entries.length; offset += 2) {
      const path = entries[offset + 1];
      const modes = /^:(000000|100644|100755) (000000|100644|100755) ([a-f0-9]{40}) ([a-f0-9]{40}) [ADM]$/u.exec(entries[offset]);
      if (!modes || path.includes("\uFFFD") || !permittedRepositoryPath(source, path)) {
        result.limited = true;
        continue;
      }
      if (modes[3] === modes[4]) continue;
      if (paths.length === pathLimit) {
        result.limited = true;
        continue;
      }
      paths.push({ path, baseExists: modes[1] !== "000000", headExists: modes[2] !== "000000" });
    }

    for (let offset = 0; offset < paths.length; offset += 4) {
      const batch = await Promise.all(paths.slice(offset, offset + 4).map(async ({ path, baseExists, headExists }) => {
        try {
          const knownHead = headFiles.get(path);
          const [patch, base, head] = await Promise.all([
            this.#git(source, [...args, "--unified=0", baseSha, headSha, "--", path]),
            baseExists ? this.file(source, baseSha, path).then((file) => file?.text) : undefined,
            headExists ? knownHead ?? this.file(source, headSha, path).then((file) => file?.text) : undefined,
          ]);
          if ((baseExists && base === undefined) || (headExists && head === undefined)) return;
          const parsed = changedLines(path, patch);
          if (!parsed) return !base && !head ? { lines: [], headAnchors: [], headFile: undefined } : undefined;
          const verified = { base: repositoryLines(base ?? ""), head: repositoryLines(head ?? "") };
          for (const change of parsed.lines) {
            if (change.line === 1) change.text = change.text.replace(/^\uFEFF/u, "");
            if (change.text !== verified[change.side][change.line - 1]) return;
          }
          const headFile = knownHead === undefined && head !== undefined ?
            { path, category: repositoryFileCategory(path), text: head } : undefined;
          return { ...parsed, headFile };
        } catch (error) {
          if (!(error instanceof ProjectError) || error.statusCode !== 503) throw error;
        }
      }));
      for (const parsed of batch) {
        if (!parsed) {
          result.limited = true;
          continue;
        }
        const remainingAnchors = 120 - result.headAnchors.length;
        if (parsed.lines.length > 120 || parsed.headAnchors.length > remainingAnchors) result.limited = true;
        const baseLines = parsed.lines.filter(({ side }) => side === "base").length;
        const headLines = parsed.lines.length - baseLines;
        const remaining = { base: 120 - Math.min(60, headLines), head: 120 - Math.min(60, baseLines) };
        result.changes.push(...parsed.lines.filter(({ side }) => remaining[side]-- > 0));
        result.headAnchors.push(...parsed.headAnchors.slice(0, remainingAnchors));
        if (parsed.headFile) result.additionalFiles.push(parsed.headFile);
      }
    }
    return result;
  }

  async withResearchSnapshot<T>(source: Source, sha: string,
    operation: (view: RepositoryResearchSnapshot) => Promise<T>): Promise<T> {
    if (!CommitSha.safeParse(sha).success || !isAbsolute(source.gitDir) || source.gitDir.includes("\0")) throw unavailable();
    return withGitObjects(source.gitDir, async (read) => {
      const [commit] = await read("commit", [sha], maximumBlobBytes);
      const root = /^tree ([a-f0-9]{40})\n/u.exec(commit?.toString("latin1", 0, 46) ?? "")?.[1];
      if (!root) throw unavailable();

      const traversal = { entries: 0, skippedEntries: 0, traversalLimited: false };
      const verified = new WeakSet<RepositoryTreeEntry>();
      const batches = async function* () {
        let batch: RepositoryTreeEntry[] = [];
        for await (const entry of visitTree(source, read, root, "", 0, traversal)) {
          verified.add(entry);
          batch.push(entry);
          if (batch.length === gitObjectBatchSize) {
            yield batch;
            batch = [];
          }
        }
        if (batch.length) yield batch;
      };
      return operation({
        batches: batches(),
        coverage: traversal,
        readBlobs: async (entries) => {
          if (entries.some((entry) => !verified.has(entry))) throw unavailable();
          return (await read("blob", entries.map(({ oid }) => oid), maximumBlobBytes))
            .map((bytes) => bytes && decodeBlob(bytes));
        },
      });
    });
  }

  async index(source: Source, sha: string) {
    return this.withResearchSnapshot(source, sha, async ({ batches, coverage }) => {
      const files = new Map<string, string>();
      for await (const batch of batches) {
        for (const { path, oid } of batch) files.set(path, oid);
      }
      if (coverage.traversalLimited) throw unavailable();
      return files;
    });
  }

  async files(source: Source, sha: string, index: ReadonlyMap<string, string>) {
    const files: AnalysisInput["files"] = [];
    let remaining = 1_000_000;
    for (const path of index.keys()) {
      if (files.length >= 100 || remaining <= 0) break;
      const file = await this.file(source, sha, path);
      if (file && file.byteLength <= remaining) {
        files.push({ path, category: repositoryFileCategory(path), text: file.text });
        remaining -= file.byteLength;
      }
    }
    return files;
  }

  async file(source: Source, sha: string, path: string) {
    if (!permittedRepositoryPath(source, path)) return;
    const blob = await readVerifiedBlob({ gitDir: source.gitDir, commitSha: sha }, path);
    if ("reason" in blob) {
      if (blob.reason === "file_missing" || blob.reason === "not_regular_file" || blob.reason === "invalid_path") return;
      throw unavailable();
    }
    return decodeBlob(blob.bytes);
  }
}
