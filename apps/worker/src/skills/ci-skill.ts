import { readFile } from "node:fs/promises";
import { SkillCiRunRequest } from "@project-memory/contracts/skills";

const [requestFile] = process.argv.slice(2);
const { R7_PLATFORM_URL, R7_SKILL_TOKEN_FILE, R7_DISPOSABLE_HTTP } = process.env;
if (!requestFile || process.argv.length !== 3 || !R7_PLATFORM_URL || !R7_SKILL_TOKEN_FILE) {
  throw new Error("Set R7_PLATFORM_URL and R7_SKILL_TOKEN_FILE, then pass the exact skill run JSON");
}
const platform = new URL(R7_PLATFORM_URL);
if (platform.href !== `${platform.origin}/` ||
    (platform.protocol !== "https:" &&
      !(platform.protocol === "http:" && platform.hostname === "127.0.0.1" && R7_DISPOSABLE_HTTP === "1"))) {
  throw new Error("Provide an HTTPS platform origin");
}
const request = SkillCiRunRequest.parse(JSON.parse(await readFile(requestFile, "utf8")));
const token = (await readFile(R7_SKILL_TOKEN_FILE, "utf8")).trim();
if (!/^pmsci_[A-Za-z0-9_-]{43}$/u.test(token)) throw new Error("Invalid skill CI credential file");
const response = await fetch(new URL("/api/v1/ci/skills/run", platform), {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify(request),
  redirect: "error", signal: AbortSignal.timeout(30_000),
});
if (!response.ok) throw new Error(`Skill CI returned HTTP ${response.status}`);
console.log(JSON.stringify(await response.json(), null, 2));
