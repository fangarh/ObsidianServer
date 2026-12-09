import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
const expectedPaths = readFileSync(new URL("./files.txt", import.meta.url), "utf8").trimEnd().split(/\r?\n/u);
const excludedDirectory = /(?:^|\/)(?:\.agent-memory|\.r5-local|[^/]*\.git|TaskInfo|vault|BookReader2|node_modules|dist|coverage|cache|\.cache|\.npm|__pycache__)(?:\/|$)/iu;
const excludedFile = /(?:^|\/)(?:[^/]*\.env(?:\.[^/]+)?|[^/]+\.(?:gguf|safetensors|onnx|pt|bin|wasm|log|dump|backup|sqlite\d*|pem|crt|key|p12|pfx|zip|tgz|rar|tar(?:\.[a-z]+)?))$/iu;
const secretPatterns = [
  "-----BEGIN ([A-Z]+ )*PRIVATE KEY-----",
  "github_pat_[[:alnum:]_]{30,}",
  "gh[pousr]_[[:alnum:]_]{30,}",
  "xox[baprs]-[[:alnum:]-]{15,}",
  "(AKIA|ASIA)[A-Z0-9]{16}",
  "sk-(proj-)?[[:alnum:]_-]{30,}",
  "eyJ[A-Za-z0-9_-]{20,}\\.[A-Za-z0-9_-]{20,}\\.[A-Za-z0-9_-]{20,}",
  "(https?|postgres(ql)?)://[[:alnum:]_][^[:space:]/:@]+:[^[:space:]/@]+@",
];

const head = git("rev-parse", "HEAD");
const commits = git("rev-list", "--all", "HEAD").split("\n");
for (const commit of commits) {
  const entries = git("ls-tree", "-rl", "-z", commit).split("\0").filter(Boolean);
  const paths = [];
  for (const entry of entries) {
    const [metadata, path] = entry.split("\t");
    const [mode, type, , bytes] = metadata.split(/\s+/u);
    assert.match(mode, /^100(?:644|755)$/u, `Nonregular entry ${commit} ${path}`);
    assert.equal(type, "blob", `Unexpected entry type ${commit} ${path}`);
    assert.ok(Number(bytes) <= 1024 * 1024, `Unexpectedly large file ${commit} ${path}`);
    assert.ok(!excludedDirectory.test(path) && !excludedFile.test(path),
      `Excluded path ${commit} ${path}`);
    paths.push(path);
  }
  if (commit === head) assert.deepEqual(paths.sort(), expectedPaths, "HEAD differs from the reviewed file list");

  const scan = spawnSync("git", [
    "grep", "-I", "-l", "-i", "-E", "-e", secretPatterns.join("|"), commit, "--",
  ], { cwd, encoding: "utf8" });
  if (scan.error) throw scan.error;
  assert.equal(scan.status, 1, `Credential scan failed for ${commit}\n${scan.stdout}${scan.stderr}`);
}

console.log(`R5_SOURCE_OK ${head} (${expectedPaths.length} paths, ${commits.length} commits)`);
