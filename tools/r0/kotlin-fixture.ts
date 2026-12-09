import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { tempDirectory } from "./temp-directory.ts";

const name = "ReaderActivity.kt";
const declaration = "class ReaderActivity {";
const stamp = "2026-12-07T00:00:00Z";
const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export async function openKotlinFixture() {
  const directory = await tempDirectory("kotlin");
  const env = {
    ...Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => /^(path|systemroot|windir|comspec|temp|tmp|pathext)$/i.test(key))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(directory.path, "absent.gitconfig"),
    GIT_AUTHOR_NAME: "R0 Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_AUTHOR_DATE: stamp,
    GIT_COMMITTER_NAME: "R0 Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.test",
    GIT_COMMITTER_DATE: stamp,
  };
  function git(args: string[], input?: string) {
    return execFileSync("git", ["-C", directory.path, ...args], { encoding: "utf8", env, input, timeout: 10_000 });
  }
  try {
    const text = (await readFile(new URL(`fixtures/${name}`, import.meta.url), "utf8")).replaceAll("\r\n", "\n");
    git(["init", "--quiet", "--bare", "--template=", "--object-format=sha1"]);
    const blob = git(["hash-object", "-w", "--stdin"], text).trim();
    const tree = git(["mktree"], `100644 blob ${blob}\t${name}\n`).trim();
    const sha = git(["commit-tree", tree, "-m", "R0 synthetic Kotlin fixture"]).trim();
    const path = `/demo/kotlin/${sha}/${name}`;
    const readSource = () => git(["show", `${sha}:${name}`]).trimEnd().split("\n");
    const line = readSource().indexOf(declaration) + 1;
    if (!line) throw new Error("Synthetic Kotlin declaration missing from the Git snapshot");

    return {
      path,
      href: `${path}#L${line}`,
      close: directory.close,
      html() {
        const source = readSource().map((text, index) => {
          const number = index + 1;
          return `<span class="code-line" id="L${number}"><a href="#L${number}">${number}</a> <code>${escape(text)}</code></span>`;
        }).join("\n");
        return `<!doctype html>
<html lang="ru">
<head><meta charset="utf-8"><title>${name} — синтетическая фикстура</title><link rel="stylesheet" href="/map.css"></head>
<body><main>
<p><a href="/">К карте</a></p>
<h1>${name}</h1>
<p>Синтетическая Kotlin-фикстура. Коммит <code id="commit">${sha}</code></p>
<pre aria-label="Объявление Kotlin">${source}</pre>
</main></body>
</html>`;
      },
    };
  } catch (error) {
    await directory.close();
    throw error;
  }
}
