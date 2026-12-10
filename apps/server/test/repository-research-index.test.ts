import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { RepositoryResearchIndex } from "../src/ci/RepositoryResearchIndex.ts";
import { buildRepositoryResearch } from "../src/ci/RepositoryResearch.ts";
import { RepositorySnapshot, repositoryLines } from "../src/ci/RepositorySnapshot.ts";

type TreeEntry = [string | Buffer, string, ("100644" | "100755" | "120000" | "040000")?];
const identity = { provider: "gitea", repositoryId: "index-fixture" } as const;

async function fixture(t: TestContext) {
  const gitDir = await mkdtemp(join(tmpdir(), "repository-research-index-"));
  t.after(() => rm(gitDir, { recursive: true, force: true }));
  const git = (args: string[], input?: string | Buffer) =>
    execFileSync("git", args, { cwd: gitDir, input, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).trim();
  git(["init", "--bare", "--quiet", "--object-format=sha1"]);
  git(["config", "user.name", "Research Fixture"]);
  git(["config", "user.email", "research@example.invalid"]);
  git(["config", "core.autocrlf", "false"]);
  const blob = (content: string | Buffer) => git(["hash-object", "-w", "--stdin"], content);
  const tree = (entries: TreeEntry[]) => git(["mktree", "-z"], Buffer.concat(entries.flatMap(([name, oid, mode = "100644"]) =>
    [Buffer.from(`${mode} ${mode === "040000" ? "tree" : "blob"} ${oid}\t`), Buffer.from(name), Buffer.from("\0")])));
  const subtree = (name: string, entries: TreeEntry[]): TreeEntry => [name, tree(entries), "040000"];
  const commit = (entries: TreeEntry[], parent?: string) =>
    git(["commit-tree", tree(entries), "-m", "fixture", ...(parent ? ["-p", parent] : [])]);
  const snapshots = new RepositorySnapshot([
    { ...identity, gitDir, paths: ["src", "tests"], publishKeys: [], reviewPlanPaths: [] },
    { ...identity, repositoryId: "narrow", gitDir, paths: ["src"], publishKeys: [], reviewPlanPaths: [] },
  ]);
  const source = snapshots.source(identity);
  return { gitDir, git, blob, tree, subtree, commit, snapshots, source, index: new RepositoryResearchIndex(snapshots) };
}

test("indexed retrieval reaches across the legacy first hundred files and the old 2 MiB listing", async (t) => {
  const { git, blob, subtree, commit, snapshots, source, index } = await fixture(t);
  const filler = blob("// unrelated filler\n");
  const primary = "import { enqueue } from '../operations/queue.js';\r\n" +
    "export function NotifyRegistrants() {\r\n  enqueue();\r\n}\r\n";
  const sha = commit([
    subtree("src", [
      subtree("aaa", Array.from({ length: 24_000 }, (_, i) =>
        [`filler-${String(i).padStart(6, "0")}-unrelated-module-implementation.ts`, filler])),
      subtree("operations", [["queue.ts", blob("export function enqueue() { return 7; }\n")]]),
      subtree("zzz", [["Notify.ts", blob(primary)]]),
    ]),
    subtree("tests", [["queue.test.ts", blob("import { enqueue } from '../src/operations/queue.js';\n" +
      "test('enqueue', () => enqueue());\n")]]),
  ]);
  assert.ok(Buffer.byteLength(git(["ls-tree", "-r", "-z", sha])) > 2 * 1024 * 1024);
  const listed = await snapshots.index(source, sha);
  assert.equal(listed.size, 24_003);
  assert.ok(![...listed.keys()].slice(0, 100).includes("src/zzz/Notify.ts"));

  const result = await index.select("project-a", source, sha, ["src\\zzz\\notify.ts:2", "NotifyRegistrants"]);
  assert.equal(result.limited, false);
  assert.equal(result.statistics.indexedFiles, 24_003);
  assert.deepEqual(result.files.map(({ path }) => path), ["src/zzz/Notify.ts", "src/operations/queue.ts", "tests/queue.test.ts"]);
  assert.deepEqual(result.files[0], { path: "src/zzz/Notify.ts", category: "source", text: primary });
  assert.equal(result.files[2].category, "test");
  const research = await buildRepositoryResearch(snapshots, source, sha, result.files, []);
  for (const fragment of research.fragments) {
    const file = result.files.find(({ path }) => path === fragment.path)!;
    assert.deepEqual(fragment.lines, repositoryLines(file.text)
      .slice(fragment.startLine - 1, fragment.startLine - 1 + fragment.lines.length));
  }
});

test("unchanged blobs survive commits and renames with project and source isolation", async (t) => {
  const { blob, subtree, commit, snapshots, source, index } = await fixture(t);
  const portal = blob("export function Portal() { return Model(); }\n");
  const test = blob("import { Model } from '../src/Model.js';\ntest('model', () => Model());\n");
  const firstSha = commit([
    subtree("src", [["Portal.ts", portal], ["Model.ts", blob("export function Model() { return 1; }\n")]]),
    subtree("tests", [["model.test.ts", test]]),
  ]);
  const changedText = "export function Model() { return 2; }\n";
  const secondSha = commit([
    subtree("src", [["RenamedPortal.ts", portal], ["Model.ts", blob(changedText)]]),
    subtree("tests", [["model.test.ts", test]]),
  ], firstSha);

  const first = await index.select("project-a", source, firstSha, ["Model"]);
  assert.equal(first.statistics.extractedBlobs, 3);
  assert.equal(first.statistics.reusedBlobs, 0);
  const second = await index.select("project-a", source, secondSha, ["Model"]);
  assert.equal(second.statistics.extractedBlobs, 1);
  assert.equal(second.statistics.reusedBlobs, 2);
  assert.equal(second.files[0].text, changedText);
  assert.ok(second.files.some(({ path }) => path === "src/RenamedPortal.ts"));
  assert.equal((await index.select("project-a", source, secondSha, ["Model"])).statistics.extractedBlobs, 0);
  assert.equal((await index.select("project-b", source, secondSha, ["Model"])).statistics.extractedBlobs, 3);

  const narrow = snapshots.source({ ...identity, repositoryId: "narrow" });
  const isolated = await index.select("project-a", narrow, secondSha, ["Model"]);
  assert.equal(isolated.statistics.extractedBlobs, 2);
  assert.ok(isolated.files.every(({ path }) => path.startsWith("src/")));
});

test("exact paths, relative imports, and declarations survive a full index budget", async (t) => {
  const { gitDir, git, blob, subtree, commit, source, index } = await fixture(t);
  const incoming = join(gitDir, "incoming");
  await mkdir(incoming);
  const names = Array.from({ length: 1_300 }, (_, id) => `filler-${id}.ts`);
  const paths = names.map((name) => join(incoming, name));
  for (let offset = 0; offset < paths.length; offset += 32) {
    await Promise.all(paths.slice(offset, offset + 32).map((path, index) => {
      const prefix = (offset + index).toString(36);
      const content = Array.from({ length: 500 }, (_, term) => `helper${prefix}member${term.toString(36)}();`).join("\n");
      return writeFile(path, content);
    }));
  }
  const oids = git(["hash-object", "-w", "--stdin-paths"], paths.join("\n") + "\n").split(/\r?\n/u);
  const filler = subtree("aaa", names.map((name, id) => [name, oids[id]]));
  const engine = subtree("core", [["engine.ts", blob("export function execute() { return FinalDecision(); }\n")]]);
  const policy = subtree("policy", [["decision.ts", blob("export function FinalDecision() { return 7; }\n")]]);
  const revision = (body: string, parent?: string) => commit([subtree("src", [
    filler, engine, policy,
    subtree("zzz", [
      ["route.ts", blob(`import { execute } from "../core/engine.js";\n${body}\n`)],
      ["routeBatch.ts", blob('import { execute } from "../core/engine";\nexport function batch() { return execute(); }\n')],
    ]),
  ])], parent);
  const firstSha = revision("export function entry() { return execute(); }");
  const secondSha = revision("export function entry() { return execute() + 1; }", firstSha);

  const first = await index.select("project-a", source, firstSha, ["src/zzz/route.ts"]);
  const second = await index.select("project-a", source, secondSha, ["src/zzz/route.ts"]);
  for (const result of [first, second]) {
    assert.equal(result.limited, true);
    assert.ok(result.statistics.indexedFiles < result.statistics.allowedFiles);
    assert.deepEqual(result.files.map(({ path }) => path), [
      "src/zzz/route.ts", "src/core/engine.ts", "src/zzz/routeBatch.ts", "src/policy/decision.ts",
    ]);
  }
  assert.ok(second.statistics.reusedBlobs > 500, "retain cache hits even when changed or uncached objects require admission");
  assert.ok(second.files[0].text.includes("execute() + 1"));
});

test("qualified declarations distinguish same-name implementations and bare queries record uncertainty", async (t) => {
  const { blob, subtree, commit, source, index } = await fixture(t);
  const planner = (namespace: string) => `namespace ${namespace};\npublic class ReminderPlanner {\n` +
    "  public void ScheduleReminder() {}\n}\n";
  const sha = commit([
    subtree("src", [
      subtree("a-preview", [["ReminderPlanner.cs", blob(planner("Preview"))]]),
      subtree("z-billing", [["ReminderPlanner.cs", blob(planner("Billing"))]]),
    ]),
    subtree("tests", [
      ["BillingTest.cs", blob("public class BillingTest {\n  public void Check() { Billing.ReminderPlanner.ScheduleReminder(); }\n}\n")],
      ["PreviewTest.cs", blob("public class PreviewTest {\n  public void Check() { Preview.ReminderPlanner.ScheduleReminder(); }\n}\n")],
    ]),
  ]);
  const qualified = await index.select("project-a", source, sha, ["Billing.ReminderPlanner.ScheduleReminder"]);
  assert.equal(qualified.limited, false);
  assert.deepEqual(qualified.files.map(({ path }) => path), ["src/z-billing/ReminderPlanner.cs", "tests/BillingTest.cs"]);
  const ambiguous = await index.select("project-a", source, sha, ["ReminderPlanner.ScheduleReminder"]);
  assert.equal(ambiguous.limited, true);
  assert.deepEqual(ambiguous.statistics.ambiguousSymbols, ["ReminderPlanner.ScheduleReminder"]);
  assert.deepEqual(ambiguous.statistics.uncertainQueries, ["ReminderPlanner.ScheduleReminder"]);
});

test("matching topic words anchor traversal to distinctly named Kotlin code and tests", async (t) => {
  const { blob, subtree, commit, source, index } = await fixture(t);
  const sha = commit([
    subtree("src", [
      ["WorkflowState.kt", blob("package workflow\nclass WorkflowState {\n" +
        "  fun transition(policy: Policy, authorization: Access) {\n    ApplyDecision.execute()\n  }\n}\n")],
      ["ApplyDecision.kt", blob("package workflow\nobject ApplyDecision {\n  fun execute(): Int = 7\n}\n")],
      ["Unrelated.kt", blob("// workflow state transition rules policy authorization\nclass Unrelated\n")],
    ]),
    subtree("tests", [["PipelineTest.kt", blob("package workflow\nclass PipelineTest {\n" +
      "  @Test fun result() { assertEquals(7, ApplyDecision.execute()) }\n}\n")]]),
  ]);
  const result = await index.select("project-a", source, sha, ["workflow state transition rules policy authorization"]);
  assert.equal(result.limited, false);
  assert.deepEqual(result.files.map(({ path }) => path).sort(), [
    "src/ApplyDecision.kt", "src/WorkflowState.kt", "tests/PipelineTest.kt",
  ]);
});

test("allowed paths exclude invalid names, binary content, symlinks, and replacements", async (t) => {
  const { git, blob, subtree, commit, snapshots, source, index } = await fixture(t);
  const verified = "export function Verified() { return 1; }\n";
  const original = blob(verified);
  const hidden = blob("export function Verified() { return 'hidden'; }\n");
  const sha = commit([
    subtree("hidden", [["secret.ts", hidden]]),
    subtree("src", [
      ["verified.ts", original],
      ["bad:name.ts", hidden],
      [Buffer.from([0xbb, 0x2e, 0x74, 0x73]), hidden],
      ["hidden-link.ts", blob("../hidden/secret.ts"), "120000"],
      ["binary.ts", blob(Buffer.from([0, 1, 2]))],
      ["invalid-text.ts", blob(Buffer.from([0xbb]))],
      ["oversized.ts", blob("a".repeat(128_001))],
    ]),
  ]);
  git(["replace", original, hidden]);
  const result = await index.select("project-a", source, sha, ["Verified"]);
  assert.equal(result.limited, true);
  assert.deepEqual(result.files, [{ path: "src/verified.ts", category: "source", text: verified }]);
  assert.equal(result.statistics.allowedFiles, 4);
  assert.equal(result.statistics.skippedFiles, 6);
  assert.deepEqual([...await snapshots.index(source, sha)].map(([path]) => path), [
    "src/binary.ts", "src/invalid-text.ts", "src/oversized.ts", "src/verified.ts",
  ]);
  await assert.rejects(index.select("project-a", source, "HEAD", ["Verified"]), { statusCode: 503 });
  await assert.rejects(index.select("project-a", source, original, ["Verified"]), { statusCode: 503 });
});
