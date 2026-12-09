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

function unavailable() {
  return new ProjectError(503, "Analysis source unavailable");
}

function permitted(source: Source, path: string) {
  return source.paths.some((prefix) => path === prefix || path.startsWith(prefix + "/"));
}

function category(path: string): AnalysisInput["files"][number]["category"] {
  if (/(^|\/)(tests?|spec)(\/|$)|[._](?:test|spec)\./iu.test(path)) return "test";
  if (/(^|\/)(contracts?|schemas?)(\/|$)|(?:\.schema\.json|openapi\.ya?ml)$/iu.test(path)) return "contract";
  if (/\.md$/iu.test(path)) return "documentation";
  return "source";
}

function changedLines(path: string, patch: string): DiffLine[] | undefined {
  const lines: DiffLine[] = [];
  let base = 0;
  let head = 0;
  let inHunk = false;
  if (/^(?:old mode|new mode|deleted file mode|new file mode|index [0-9a-f.]+) (?:120000|160000)$/mu.test(patch)) return;
  for (const row of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(row);
    if (header) {
      base = Number(header[1]);
      head = Number(header[2]);
      inHunk = true;
    } else if (inHunk && row.startsWith("-")) {
      lines.push({ path, side: "base", line: base++, text: row.slice(1).replace(/\r$/u, "") });
    } else if (inHunk && row.startsWith("+")) {
      lines.push({ path, side: "head", line: head++, text: row.slice(1).replace(/\r$/u, "") });
    } else if (inHunk && row.startsWith(" ")) {
      base++;
      head++;
    }
  }
  return lines.length ? lines : undefined;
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
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
          GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1",
          GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
        },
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
    const args = ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
      "--no-color", "--no-relative"];
    const paths = (await this.#git(source, [...args, "--name-only", "-z", comparisonBaseSha, headSha, "--"]))
      .split("\0").filter(Boolean);
    const allowed = paths.filter((path) => SourcePath.safeParse(path).success && permitted(source, path));
    let limited = allowed.length !== paths.length || allowed.length > 24;
    let bytes = 0;
    const lines: DiffLine[] = [];
    for (const path of allowed.slice(0, 24)) {
      const patch = await this.#git(source, [...args, "--unified=0", comparisonBaseSha, headSha, "--", path]);
      const changes = changedLines(path, patch);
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

  async index(source: Source, sha: string) {
    const listing = await this.#git(source, ["ls-tree", "-r", "-z", sha, "--", ...source.paths]);
    const files = new Map<string, string>();
    for (const entry of listing.split("\0")) {
      const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.*)$/su.exec(entry);
      if (match && SourcePath.safeParse(match[3]).success && permitted(source, match[3])) files.set(match[3], match[2]);
    }
    return files;
  }

  async files(source: Source, sha: string, index: ReadonlyMap<string, string>) {
    const files: AnalysisInput["files"] = [];
    let remaining = 1_000_000;
    for (const path of index.keys()) {
      if (files.length >= 100 || remaining <= 0) break;
      const file = await this.file(source, sha, path);
      if (file && file.byteLength <= remaining) {
        files.push({ path, category: category(path), text: file.text });
        remaining -= file.byteLength;
      }
    }
    return files;
  }

  async file(source: Source, sha: string, path: string) {
    if (!permitted(source, path)) return;
    const blob = await readVerifiedBlob({ gitDir: source.gitDir, commitSha: sha }, path);
    if ("reason" in blob) {
      if (blob.reason === "file_missing" || blob.reason === "not_regular_file" || blob.reason === "invalid_path") return;
      throw unavailable();
    }
    if (blob.bytes.length > 128_000 || blob.bytes.includes(0)) return;
    try {
      return { text: new TextDecoder("utf-8", { fatal: true }).decode(blob.bytes), byteLength: blob.bytes.length };
    } catch {
      return;
    }
  }
}
