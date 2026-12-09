import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const executable = fileURLToPath(new URL("../src/memory/memory-cli.ts", import.meta.url));

test("the CLI reads and writes local Markdown with integration disabled or working scope", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "project-memory-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const vault = join(directory, "vault");
  const source = join(directory, "source.md");
  const markdown = "\uFEFF# Тест 😀\r\n\r\nMarkdown with trailing spaces.  \r\n";
  await mkdir(vault);
  await writeFile(source, markdown);
  async function cli(mode: string, ...args: string[]) {
    const { stdout } = await run(process.execPath, [executable, mode, vault, ...args], {
      env: { ...process.env, PROJECT_MEMORY_MCP_URL: "invalid URL that local commands must ignore" },
    });
    return JSON.parse(stdout);
  }

  assert.equal((await cli("local", "status")).mode, "local");
  assert.equal((await cli("local", "write", "shared", "Docs/ТЗ.md", source)).status, "saved");
  assert.equal((await cli("local", "read", "shared", "Docs/ТЗ.md")).markdown, markdown);
  assert.equal((await cli("connected", "write", "working", "Work/Задача.md", source)).route, "vault");
  assert.equal((await cli("connected", "read", "working", "Work/Задача.md")).markdown, markdown);
  assert.deepEqual(await readdir(vault), ["Docs", "Work"]);
  assert.equal(await readFile(join(vault, "Work", "Задача.md"), "utf8"), markdown);
  await writeFile(source, "");
  await cli("local", "write", "working", "Work/Задача.md", source);
  assert.equal((await cli("local", "read", "working", "Work/Задача.md")).markdown, "");

  await assert.rejects(cli("local", "write", "shared", "../source.md", source), /vault-relative Markdown path/);
  await assert.rejects(cli("local", "write", "shared", "Docs/Note.md:stream", source), /vault-relative Markdown path/);
  await assert.rejects(cli("local", "write", "shared", ".project-memory/edit.md", source), /vault-relative Markdown path/);
  await symlink(directory, join(vault, "link"), "junction");
  await assert.rejects(cli("local", "read", "working", "link/source.md"), /ordinary directory/);
  await assert.rejects(cli("local", "write", "working", "link/new.md", source), /ordinary directory/);
});
