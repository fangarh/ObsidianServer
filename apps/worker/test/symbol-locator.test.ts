import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { deflateSync } from "node:zlib";
import { SymbolLocator } from "../src/symbols/SymbolLocator.ts";
import type { SymbolRequest } from "../src/symbols/SymbolLocator.ts";

const locator = new SymbolLocator();

function fixture(t: TestContext, objectFormat = "sha1") {
  const root = mkdtempSync(join(tmpdir(), "obsidian-r32-symbols-"));
  t.after(() => {
    const child = relative(resolve(tmpdir()), root);
    assert.match(child, /^obsidian-r32-symbols-[^/\\]+$/u);
    rmSync(root, { recursive: true });
  });
  const gitDir = join(root, ".git");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
  Object.assign(env, {
    GIT_AUTHOR_DATE: "2026-12-09T12:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-09T12:00:00Z",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  });
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { env, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main", `--object-format=${objectFormat}`);
  git("config", "user.name", "Symbol fixture");
  git("config", "user.email", "symbols@example.test");
  git("config", "core.autocrlf", "false");
  const write = (path: string, text: string | Buffer) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const commit = (message: string) => {
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return { root, gitDir, git, write, commit };
}

test("Kotlin resolves nested declarations and exact overloads from the verified CRLF blob", async t => {
  const repo = fixture(t);
  const path = "src/Классы.kt";
  repo.write(path, [
    "package examples.reader",
    "class Outer {",
    "    class Inner {",
    "        /** Documentation trivia */",
    '        @Deprecated("é😀")',
    '        fun split(range: String): String = "fun split(x: Int) {}"',
    "        fun split(range: Int): Int {",
    "            fun local(): Int = 0",
    "            return local() + range",
    "        } // closing line",
    "        fun split(range: List<out /* текст😀 */ String?>): Int = 0",
    "        fun split(range: List<outString?>): Int = 0",
    "        fun String.split(vararg parts: Int): Int = 0",
    "    }",
    "    class Sibling { fun split(range: Int): Int = 0 }",
    "}",
  ].join("\r\n"));
  repo.git("add", "--all");
  const commitSha = repo.commit("Kotlin declarations");
  const blobOid = repo.git("rev-parse", `${commitSha}:${path}`);
  const request: SymbolRequest = {
    snapshot: { gitDir: repo.gitDir, commitSha }, path, language: "kotlin", symbol: "examples.reader.Outer.Inner.split",
  };
  const file = { path, commitSha, blobOid };
  assert.deepEqual(await locator.locate(request), { status: "file_only", reason: "ambiguous_symbol", ...file });
  for (const [hint, signature, lineStart, lineEnd] of [
    ["split( Int )", "split(Int)", 7, 10],
    ["split(String)", "split(String)", 5, 6],
    ["split(List<out String?>)", "split(List<out String?>)", 11, 11],
    ["split(List<outString?>)", "split(List<outString?>)", 12, 12],
    ["String.split(vararg Int)", "String.split(vararg Int)", 13, 13],
  ] as const) {
    const result = await locator.locate({ ...request, signature: hint });
    assert.deepEqual(result, {
      status: "resolved", ...file, language: "kotlin", symbol: request.symbol, signature, lineStart, lineEnd,
    });
  }
  assert.deepEqual(await locator.locate({ ...request, symbol: "examples.reader.Outer.Inner" }), {
    status: "resolved", ...file, language: "kotlin", symbol: "examples.reader.Outer.Inner",
    signature: "Inner", lineStart: 3, lineEnd: 14,
  });
  assert.deepEqual(await locator.locate({ ...request, symbol: "examples.reader.Outer.Sibling.split" }), {
    status: "resolved", ...file, language: "kotlin", symbol: "examples.reader.Outer.Sibling.split",
    signature: "split(Int)", lineStart: 15, lineEnd: 15,
  });
  for (const invalid of [{ signature: "split(Boolean)" }, { symbol: "examples.reader.Outer.Inner.split.local" }]) {
    assert.deepEqual(await locator.locate({ ...request, ...invalid }), {
      status: "file_only", reason: "symbol_not_found", ...file,
    });
  }
});

test("Kotlin resolves both pinned commits across a rename, including the original declaration", async t => {
  const repo = fixture(t);
  const path = "src/RangeMap.kt";
  const source = (name: string) => [
    "package examples.reader",
    "class RangeMap {",
    `    fun ${name}(range: Int): Int {`,
    "        return range + 1",
    "    }",
    "}",
    "",
  ].join("\n");

  repo.write(path, source("split"));
  repo.git("add", path);
  const original = repo.commit("Original Kotlin declaration");
  repo.write(path, source("splitRange"));
  repo.git("add", path);
  const renamed = repo.commit("Rename Kotlin declaration");

  const request = (commitSha: string, name: string): SymbolRequest => ({
    snapshot: { gitDir: repo.gitDir, commitSha },
    path,
    language: "kotlin",
    symbol: `examples.reader.RangeMap.${name}`,
    signature: `${name}(Int)`,
  });
  const verify = async (commitSha: string, name: string) => {
    const ref = request(commitSha, name);
    assert.deepEqual(await locator.locate(ref), {
      status: "resolved", path, commitSha, blobOid: repo.git("rev-parse", `${commitSha}:${path}`),
      language: ref.language, symbol: ref.symbol, signature: ref.signature, lineStart: 3, lineEnd: 5,
    });
  };
  await verify(original, "split");
  await verify(renamed, "splitRange");
  assert.deepEqual(await locator.locate(request(renamed, "split")), {
    status: "file_only", reason: "symbol_not_found", path, commitSha: renamed,
    blobOid: repo.git("rev-parse", `${renamed}:${path}`),
  });
  await verify(original, "split");
});

test("TypeScript resolves a class at each pinned commit after a move, with a dirty checkout and replacement ref", async t => {
  const repo = fixture(t, "sha256");
  const oldPath = "src/old.tsx";
  const newPath = "src/new.tsx";
  repo.write(oldPath, [
    'import "./never-imported";',
    "namespace Reader.Model {",
    "  /** Documentation trivia */",
    "  @withMetadata({ label: '😀' })",
    "  export class SourceMap<T>",
    "    extends Base<T> {",
    "    view = () => <div>class SourceMap</div>;",
    "  }",
    "}",
    "function decoy() { class SourceMap {} }",
    "",
  ].join("\n"));
  repo.git("add", "--all");
  const commitA = repo.commit("TypeScript declaration");
  renameSync(join(repo.root, oldPath), join(repo.root, newPath));
  repo.git("add", "--all");
  const commitB = repo.commit("Move TypeScript file");
  repo.git("replace", commitA, commitB);
  repo.write(oldPath, "export class Impostor {}\n");
  repo.write(newPath, "export class Impostor {}\n");

  const requestA: SymbolRequest = {
    snapshot: { gitDir: repo.gitDir, commitSha: commitA }, path: oldPath,
    language: "typescript", symbol: "Reader.Model.SourceMap",
  };
  const requestB = { ...requestA, snapshot: { ...requestA.snapshot, commitSha: commitB }, path: newPath };
  const a = await locator.locate(requestA);
  assert.equal(a.status, "resolved");
  assert.deepEqual(a, {
    status: "resolved", path: oldPath, commitSha: commitA,
    blobOid: repo.git("rev-parse", `${commitB}:${newPath}`), language: "typescript", symbol: requestA.symbol,
    signature: "@withMetadata({ label: '😀' })\n  export class SourceMap<T>\n    extends Base<T>", lineStart: 4, lineEnd: 8,
  });
  assert.deepEqual(await locator.locate(requestB), { ...a, path: newPath, commitSha: commitB });
  assert.deepEqual(await locator.locate({ ...requestB, path: oldPath }), { status: "unverified", reason: "file_missing" });
  assert.deepEqual(await locator.locate(requestA), a);
  assert.equal(await locator.verify(requestA, a), true);
  assert.equal(await locator.verify(requestA, { ...a, lineEnd: 9 }), false);
  assert.equal(await locator.verify(requestB, a), false);
  assert.match(repo.git("status", "--porcelain"), /old\.tsx/u);
});

test("unverified inputs never expose a file link, while defective source retains file proof", async t => {
  const repo = fixture(t);
  repo.write("duplicate.ts", "export class Item {}\nexport class Item {}\n");
  repo.write("malformed.ts", "export class Item {\n");
  repo.write("malformed.kt", "class Item { fun missingBody(\n");
  repo.write("binary.ts", Buffer.from([0xc3, 0x28]));
  repo.write("regular.ts", "export class Item {}\n");
  repo.git("add", "--all");
  const linkOid = repo.git("hash-object", "-w", "regular.ts");
  repo.git("update-index", "--add", "--cacheinfo", `120000,${linkOid},link.ts`);
  const commitSha = repo.commit("File verification cases");
  const base = { snapshot: { gitDir: repo.gitDir, commitSha }, language: "typescript", symbol: "Item" } as const;
  for (const [path, reason, language] of [
    ["duplicate.ts", "ambiguous_symbol", "typescript"],
    ["malformed.ts", "parse_error", "typescript"],
    ["malformed.kt", "parse_error", "kotlin"],
    ["binary.ts", "invalid_source", "typescript"],
    ["regular.ts", "unsupported_source", "kotlin"],
  ] as const) {
    assert.deepEqual(await locator.locate({ ...base, path, language }), {
      status: "file_only", reason, path, commitSha, blobOid: repo.git("rev-parse", `${commitSha}:${path}`),
    });
  }
  for (const [path, reason] of [
    ["../regular.ts", "invalid_path"], ["/regular.ts", "invalid_path"], ["C:/regular.ts", "invalid_path"],
    ["folder\\regular.ts", "invalid_path"], ["Regular.ts", "file_missing"], ["link.ts", "not_regular_file"],
  ] as const) {
    assert.deepEqual(await locator.locate({ ...base, path }), { status: "unverified", reason });
  }
  for (const [sha, reason] of [
    ["HEAD", "invalid_snapshot"], [commitSha.slice(0, 7), "invalid_snapshot"], ["a".repeat(40), "object_unavailable"],
  ] as const) {
    assert.deepEqual(await locator.locate({ ...base, snapshot: { gitDir: repo.gitDir, commitSha: sha }, path: "regular.ts" }), {
      status: "unverified", reason,
    });
  }

  const corrupt = Buffer.from("export class Different {}\n");
  const storedPath = join(repo.gitDir, "objects", linkOid.slice(0, 2), linkOid.slice(2));
  chmodSync(storedPath, 0o600);
  writeFileSync(storedPath, deflateSync(Buffer.concat([Buffer.from(`blob ${corrupt.length}\0`), corrupt])));
  assert.deepEqual(await locator.locate({ ...base, path: "regular.ts" }), { status: "unverified", reason: "object_mismatch" });
});
