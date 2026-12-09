import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { CommitSha, DocumentKey, RepositoryIdentity } from "@project-memory/contracts/ids";
import type { RepositoryBinding } from "@project-memory/contracts/ids";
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
