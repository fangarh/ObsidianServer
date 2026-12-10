import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { CommitSha, DocumentKey } from "@project-memory/contracts/ids";
import type { AnalysisInput } from "@project-memory/contracts/repository-analysis";
import { buildRepositoryResearch, repositoryResearchBudget } from "../src/ci/RepositoryResearch.ts";
import { RepositorySnapshot, repositoryLines } from "../src/ci/RepositorySnapshot.ts";

const identity = { provider: "gitea", repositoryId: "fixture" } as const;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const padding = (count: number) => Array.from({ length: count }, (_, n) => `// unrelated filler ${n + 1}`).join("\n") + "\n";
const key = (name: string) => DocumentKey.parse(name);

function snapshotsAt(gitDir: string) {
  return new RepositorySnapshot([{ ...identity, gitDir, paths: ["src", "tests", "config"], publishKeys: [], reviewPlanPaths: [] }]);
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "repository-research-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  git(directory, "init", "--quiet", "--initial-branch=main", "--object-format=sha1");
  git(directory, "config", "user.name", "Research Fixture");
  git(directory, "config", "user.email", "research@example.invalid");
  git(directory, "config", "core.autocrlf", "false");
  const put = async (path: string, text: string) => {
    const target = join(directory, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
  };
  const commit = (message: string) => {
    git(directory, "add", "--all");
    git(directory, "commit", "--quiet", "-m", message);
    return CommitSha.parse(git(directory, "rev-parse", "HEAD"));
  };
  const snapshots = snapshotsAt(join(directory, ".git"));
  const source = snapshots.source(identity);
  const filesAt = async (sha: string) => snapshots.files(source, sha, await snapshots.index(source, sha));
  return { directory, put, commit, snapshots, source, filesAt };
}

type Research = NonNullable<AnalysisInput["research"]>;

function hasLine(research: Research, path: string, line: number, includes: string) {
  return research.fragments.some(({ path: actualPath, startLine, lines }) =>
    actualPath === path && lines[line - startLine]?.includes(includes));
}

test("research follows deep C# calls, implementation, registration, configuration, and test evidence", async (t) => {
  const { put, commit, snapshots, source, filesAt } = await fixture(t);
  const workerPath = "src/Hosting/ReminderWorker.cs";
  const plannerPath = "src/Application/ReminderPlanner.cs";
  const outboxPath = "src/Persistence/ReminderOutbox.cs";
  await put("src/Bootstrap/Program.cs", [
    "namespace Reminders.Hosting;",
    "builder.Services.AddHostedService<ReminderWorker>();",
    "builder.Services.AddScoped<IReminderPlanner, ReminderPlanner>();",
    'builder.Services.Configure<ReminderOptions>(builder.Configuration.GetSection("Reminders"));',
  ].join("\n"));
  await put(workerPath, padding(290) + [
    "public class ReminderWorker(IReminderPlanner planner) : BackgroundService {",
    "  protected override async Task ExecuteAsync(CancellationToken stoppingToken) {",
    "    await planner.PlanReminderAsync();",
    "  }",
    "}",
  ].join("\n"));
  await put("src/Contracts/IReminderPlanner.cs", "public interface IReminderPlanner {\n  Task PlanReminderAsync();\n}\n");
  await put(plannerPath, "public class ReminderPlanner : IReminderPlanner {\n" + padding(310) + [
    "  public async Task PlanReminderAsync() {",
    "    var message = ReminderWindow.CalculateReminderWindow();",
    "    await ReminderOutbox.StoreReminderAsync(message);",
    "  }",
    "}",
  ].join("\n"));
  await put("src/Domain/ReminderWindow.cs", "public static class ReminderWindow {\n" + padding(155) + [
    "  public static ReminderMessage CalculateReminderWindow() {",
    "    return new ReminderMessage(10);",
    "  }",
    "}",
  ].join("\n"));
  await put(outboxPath, padding(190) + [
    "public static class ReminderOutbox {",
    "  public static async Task StoreReminderAsync(ReminderMessage message) {",
    "    await database.Outbox.WriteAsync(message);",
    "  }",
    "}",
  ].join("\n"));
  await put("tests/ReminderWindowTests.cs", padding(140) + [
    "public class ReminderWindowTests {",
    "  [Fact]",
    "  public void WindowUsesTenMinutes() {",
    "    Assert.Equal(10, ReminderWindow.CalculateReminderWindow().Minutes);",
    "  }",
    "}",
  ].join("\n"));
  await put("config/appsettings.json", padding(120) + '{\n  "Reminders": { "Enabled": true }\n}\n');
  await put("src/Bootstrap/Reminders.Hosting.csproj", [
    '<Project Sdk="Microsoft.NET.Sdk">',
    '  <ProjectReference Include="../Application/Reminders.Application.csproj" />',
    '</Project>',
  ].join("\n"));
  await put("src/Application/Reminders.Application.csproj", '<Project Sdk="Microsoft.NET.Sdk" />\n');
  await put("src/AAA/ReminderPlanner.cs", [
    "public class UnrelatedPlanner {",
    "  // ReminderPlanner ReminderWindow.CalculateReminderWindow()",
    '  public string Label = "ReminderOutbox.StoreReminderAsync()";',
    "  public static ReminderMessage CalculateReminderWindow() => new ReminderMessage(99);",
    "}",
  ].join("\n"));
  const sha = commit("Prepare cross-file reminder scenario");
  const files = await filesAt(sha);
  const research = await buildRepositoryResearch(snapshots, source, sha, files, []);
  assert.ok(hasLine(research, "src/Bootstrap/Program.cs", 3, "AddScoped"));
  assert.ok(hasLine(research, workerPath, 293, "planner.PlanReminderAsync()"));
  assert.ok(hasLine(research, plannerPath, 314, "ReminderOutbox.StoreReminderAsync"));
  assert.ok(hasLine(research, "src/Domain/ReminderWindow.cs", 158, "return new ReminderMessage"));
  assert.ok(hasLine(research, outboxPath, 193, "database.Outbox.WriteAsync"));
  assert.ok(hasLine(research, "tests/ReminderWindowTests.cs", 144, "ReminderWindow.CalculateReminderWindow"));
  assert.ok(hasLine(research, "config/appsettings.json", 122, '"Reminders"'));
  assert.ok(hasLine(research, "src/Bootstrap/Reminders.Hosting.csproj", 2, "ProjectReference"));
  assert.ok(research.fragments.every(({ path }) => path !== "src/AAA/ReminderPlanner.cs"));
  for (const { path, startLine, lines } of research.fragments) {
    const text = files.find((file) => file.path === path)!.text;
    assert.deepEqual(lines, repositoryLines(text).slice(startLine - 1, startLine - 1 + lines.length));
  }
  assert.deepEqual(research, await buildRepositoryResearch(snapshots, source, sha, [...files].reverse(), []));
  const compact = await buildRepositoryResearch(snapshots, source, sha, files, [], 4_000);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) <= 4_000);
  assert.ok(hasLine(compact, workerPath, 293, "planner.PlanReminderAsync()"));
  assert.ok(hasLine(compact, plannerPath, 314, "ReminderOutbox.StoreReminderAsync"));
  const seen = new Set<string>();
  for (const { path, startLine, lines } of compact.fragments) {
    for (const [offset, line] of lines.entries()) {
      const location = `${path}:${startLine + offset}`;
      assert.ok(!seen.has(location), `duplicate evidence at ${location}`);
      seen.add(location);
      assert.equal(line, repositoryLines(files.find((file) => file.path === path)!.text)[startLine + offset - 1]);
    }
  }
});

test("focused research retains a late branch of the ranked implementation", async (t) => {
  const { put, commit, snapshots, source, filesAt } = await fixture(t);
  const path = "src/WorkflowService.cs";
  const sourceText = ["public class WorkflowService : BackgroundService {",
    "  protected async Task ExecuteAsync() {", padding(58).trimEnd(),
    "    var next = current == Pending ? Approved : current;", "  }", "}\n"].join("\n");
  await put(path, sourceText);
  const sha = commit("Prepare a late workflow branch");
  const files = await filesAt(sha);
  const result = await buildRepositoryResearch(snapshots, source, sha, files, [], 4_000, [path]);
  assert.ok(hasLine(result, path, 61, "current == Pending ? Approved"));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 4_000);
});

test("refresh retains exact add, modify and removal lines and excludes hidden or invalid paths", async (t) => {
  const { directory, put, commit, snapshots, source, filesAt } = await fixture(t);
  const changed = "src/Deep.cs";
  const deletion = "src/NoReplacement.cs";
  const removed = "src/Removed.cs";
  const added = "src/Added File.cs";
  const hidden = "private/DoNotDisclose.cs";
  await put(changed, padding(280) + "public class Deep {\r\n  public int Size() => 5;\r\n  public int Obsolete() => 6;\r\n}\r\n");
  await put(deletion, padding(320) + "public class Retained {\n  // Before removal\n  public int RemovedBehavior() => 5;\n  // After removal\n}\n");
  await put(removed, "public record Removed();\nsecond\r");
  await put(hidden, "OLD HIDDEN CONTENT\n");
  const baseSha = commit("Approved initial snapshot");
  await put(changed, padding(280) + "public class Deep {\r\n  public int Size() => 7;\r\n}\r\n");
  await put(deletion, padding(320) + "public class Retained {\n  // Before removal\n  // After removal\n}\n");
  await put(added, "public record Added();\n");
  await put(hidden, "NEW HIDDEN CONTENT\n");
  await rm(join(directory, removed));
  const headSha = commit("Change public behavior and a private file");
  await put(changed, "UNCOMMITTED WORKTREE TEXT\n");
  const files = await filesAt(headSha);
  const research = await buildRepositoryResearch(snapshots, source, headSha, [...files.filter(({ path }) => path !== changed),
    { path: "src/../" + hidden, category: "source", text: "TRAVERSAL CONTENT" },
    { path: hidden, category: "source", text: "OUTSIDE ALLOWLIST" },
  ], [{ key: key("overview"), baseSha }, { key: key("missing"), baseSha: CommitSha.parse("f".repeat(40)) },
    { key: key("unchanged"), baseSha: headSha }]);
  assert.deepEqual(research.comparisons, [
    { key: key("missing"), baseSha: "f".repeat(40), changes: [], limited: true },
    { key: key("overview"), baseSha, limited: false, changes: [
      { path: added, side: "head", line: 1, text: "public record Added();" },
      { path: changed, side: "base", line: 282, text: "  public int Size() => 5;" },
      { path: changed, side: "base", line: 283, text: "  public int Obsolete() => 6;" },
      { path: changed, side: "head", line: 282, text: "  public int Size() => 7;" },
      { path: deletion, side: "base", line: 323, text: "  public int RemovedBehavior() => 5;" },
      { path: removed, side: "base", line: 1, text: "public record Removed();" },
      { path: removed, side: "base", line: 2, text: "second\r" },
    ] },
    { key: key("unchanged"), baseSha: headSha, changes: [], limited: false },
  ]);
  assert.ok(hasLine(research, changed, 282, "Size() => 7;"));
  assert.ok(hasLine(research, deletion, 323, "// After removal"));
  assert.ok(research.limited);
  assert.doesNotMatch(JSON.stringify(research), /HIDDEN|TRAVERSAL|ALLOWLIST|UNCOMMITTED|DoNotDisclose/u);
  const compact = await buildRepositoryResearch(snapshots, source, headSha, files, [{ key: key("overview"), baseSha }], 4_000);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) <= 4_000);
  assert.deepEqual(compact.comparisons, [research.comparisons[1]]);
  assert.ok(hasLine(compact, changed, 282, "Size() => 7;"));

  const shallowDir = join(directory, "shallow");
  git(directory, "clone", "--quiet", "--no-local", "--depth=1", directory, shallowDir);
  const shallow = snapshotsAt(join(shallowDir, ".git"));
  const fallback = await buildRepositoryResearch(shallow, shallow.source(identity), headSha, files, [
    { key: key("boundary"), baseSha: headSha }, { key: key("overview"), baseSha },
  ]);
  assert.ok(fallback.limited);
  assert.ok(fallback.comparisons.every(({ changes, limited }) => limited && !changes.length));
  assert.ok(fallback.fragments.length > 0);
});

test("research budgets serialized UTF-8 bytes and handles Kotlin and TypeScript links", async (t) => {
  const { put, commit, snapshots, source, filesAt } = await fixture(t);
  await put("src/kotlin/Main.kt", "fun main() {\n  startReaderSession()\n}\n");
  await put("src/kotlin/Reader.kt", padding(210) + "fun startReaderSession() {\n  openReaderFile()\n}\n");
  await put("src/kotlin/ReaderFile.kt", padding(230) + "fun openReaderFile() {\n  println(\"open\")\n}\n");
  await put("src/ts/main.ts", "export function main() {\n  startSyncSession();\n}\n");
  await put("src/ts/sync.ts", padding(240) + "export function startSyncSession() {\n  return true;\n}\n");
  const large = "загрузка🧪\\".repeat(29);
  for (let i = 0; i < 10; i++) {
    await put(`src/config${i}.json`, Array.from({ length: 30 }, (_, j) => `"${j}": ${JSON.stringify(large)}`).join("\n"));
  }
  const baseSha = commit("Prepare Kotlin and TypeScript entry points");
  const base = await buildRepositoryResearch(snapshots, source, baseSha, await filesAt(baseSha), []);
  assert.ok(hasLine(base, "src/kotlin/Reader.kt", 212, "openReaderFile()"));
  assert.ok(hasLine(base, "src/kotlin/ReaderFile.kt", 232, 'println("open")'));
  assert.ok(hasLine(base, "src/ts/sync.ts", 242, "return true;"));
  for (let i = 0; i < 10; i++) {
    await put(`src/config${i}.json`, Array.from({ length: 30 }, (_, j) => `"${j}": ${JSON.stringify(large + " updated")}`).join("\n"));
  }
  const headSha = commit("Change a wide set of configurations");
  const files = await filesAt(headSha);
  const targets = [{ key: key("a"), baseSha }, { key: key("b"), baseSha }];
  const research = await buildRepositoryResearch(snapshots, source, headSha, files, targets);
  const bytes = Buffer.byteLength(JSON.stringify(research));
  assert.ok(bytes <= repositoryResearchBudget && bytes > 11_000, `serialized size ${bytes}`);
  assert.ok(research.limited);
  assert.ok(research.comparisons.every(({ limited, changes }) => limited && changes.length > 0));
  for (const { changes } of research.comparisons) {
    assert.ok(changes.some(({ side }) => side === "base"));
    assert.ok(changes.some(({ side }) => side === "head"));
  }
  assert.deepEqual(research, await buildRepositoryResearch(snapshots, source, headSha, files, [...targets].reverse()));
});
