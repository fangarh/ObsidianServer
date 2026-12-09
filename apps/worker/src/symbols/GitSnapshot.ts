import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { promisify } from "node:util";

export interface GitSnapshot {
  /** Absolute path to a local bare repository or a checkout's Git directory. */
  readonly gitDir: string;
  /** Full storage-format commit object ID. */
  readonly commitSha: string;
}

export type UnverifiedFileReason =
  | "invalid_snapshot"
  | "invalid_path"
  | "file_missing"
  | "not_regular_file"
  | "object_unavailable"
  | "object_mismatch";

type VerifiedBlob = {
  readonly path: string;
  readonly commitSha: string;
  readonly blobOid: string;
  readonly bytes: Buffer;
};

type ObjectType = "commit" | "tree" | "blob";
type ObjectFormat = "sha1" | "sha256";
type ObjectResult = { bytes: Buffer } | { reason: "object_unavailable" | "object_mismatch" };

const runGit = promisify(execFile);
const fullOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu;

async function readObject(
  gitDir: string,
  env: NodeJS.ProcessEnv,
  format: ObjectFormat,
  type: ObjectType,
  oid: string,
): Promise<ObjectResult> {
  let bytes: Buffer;
  try {
    const result = await runGit("git", ["--git-dir", gitDir, "cat-file", type, oid], {
      cwd: dirname(process.execPath),
      env,
      encoding: "buffer",
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    bytes = result.stdout;
  } catch {
    return { reason: "object_unavailable" };
  }

  // Hash exactly the bytes returned by Git, including the Git object header.
  const actualOid = createHash(format).update(`${type} ${bytes.length}\0`).update(bytes).digest("hex");
  return actualOid === oid ? { bytes } : { reason: "object_mismatch" };
}

function treeEntry(
  tree: Buffer,
  name: Buffer,
  oidBytes: number,
): { mode: string; oid: string } | { reason: "file_missing" | "object_mismatch" } {
  let match: { mode: string; oid: string } | undefined;
  for (let offset = 0; offset < tree.length;) {
    // Raw tree entry: ASCII mode, space, filename bytes, NUL, binary object ID.
    const separator = tree.indexOf(0x20, offset);
    const nameEnd = tree.indexOf(0, offset);
    if (separator <= offset || nameEnd <= separator + 1 || nameEnd + 1 + oidBytes > tree.length) {
      return { reason: "object_mismatch" };
    }
    const next = nameEnd + 1 + oidBytes;
    if (tree.subarray(separator + 1, nameEnd).equals(name)) {
      if (match) return { reason: "object_mismatch" };
      match = {
        mode: tree.toString("latin1", offset, separator),
        oid: tree.toString("hex", nameEnd + 1, next),
      };
    }
    offset = next;
  }
  return match ?? { reason: "file_missing" };
}

export async function readVerifiedBlob(
  snapshot: GitSnapshot,
  path: string,
): Promise<VerifiedBlob | { reason: UnverifiedFileReason }> {
  const { gitDir } = snapshot;
  if (!isAbsolute(gitDir) || gitDir.includes("\0") || !fullOid.test(snapshot.commitSha)) {
    return { reason: "invalid_snapshot" };
  }
  const segments = path.split("/");
  if (/[\\:\p{Cc}]/u.test(path) || !path.isWellFormed() ||
      segments.some(segment => segment === "" || segment === "." || segment === "..")) {
    return { reason: "invalid_path" };
  }

  const commitSha = snapshot.commitSha.toLowerCase();
  const format = commitSha.length === 40 ? "sha1" : "sha256";
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
  Object.assign(env, {
    GIT_ALLOW_PROTOCOL: "",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  });

  const commit = await readObject(gitDir, env, format, "commit", commitSha);
  if ("reason" in commit) return commit;
  const treeHeader = commit.bytes.toString("latin1", 0, 5 + commitSha.length + 1);
  let oid = treeHeader.slice(5, -1);
  if (treeHeader !== `tree ${oid}\n` || !fullOid.test(oid) || oid.length !== commitSha.length) {
    return { reason: "object_mismatch" };
  }

  for (const [index, segment] of segments.entries()) {
    const tree = await readObject(gitDir, env, format, "tree", oid);
    if ("reason" in tree) return tree;
    const entry = treeEntry(tree.bytes, Buffer.from(segment, "utf8"), commitSha.length / 2);
    if ("reason" in entry) return entry;
    const lastSegment = index === segments.length - 1;
    if (lastSegment ? entry.mode !== "100644" && entry.mode !== "100755" : entry.mode !== "40000") {
      return { reason: "not_regular_file" };
    }
    oid = entry.oid;
  }

  const blob = await readObject(gitDir, env, format, "blob", oid);
  return "reason" in blob ? blob : { path, commitSha, blobOid: oid, bytes: blob.bytes };
}
