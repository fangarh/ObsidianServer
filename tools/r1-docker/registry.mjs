import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const file = "/r1-registry/repositories.json";
const mode = process.argv[2];
assert.ok(["init", "original", "renamed"].includes(mode), "Expected init, original or renamed");
if (mode === "init" && existsSync(file)) process.exit(0);

const repositories = JSON.parse(readFileSync(new URL("./repositories.json", import.meta.url), "utf8"));
if (process.env.R1_WEB_FIXTURES === "true") {
  const webFixtures = JSON.parse(readFileSync(new URL("./web-repositories.json", import.meta.url), "utf8"));
  repositories.push(...webFixtures);
}
if (mode === "renamed") {
  const book = repositories.find(({ repositoryId }) => repositoryId === "1001");
  book.locator = "synthetic/bookreader-renamed";
  book.name = "BookReader Renamed";
  book.url = "https://repositories.example.invalid/synthetic/bookreader-renamed";
}

const replacement = `${file}.${randomUUID()}.tmp`;
writeFileSync(replacement, `${JSON.stringify(repositories, null, 2)}\n`, { flag: "wx", mode: 0o644 });
renameSync(replacement, file);
