import { createHash } from "node:crypto";
import { SkillManifest } from "./skills.ts";

export function skillDigest(...parts: string[]) {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part.replaceAll("\r\n", "\n"), "utf8");
  return hash.digest("hex");
}

export function manifestDigest(manifest: SkillManifest) {
  const normalized = SkillManifest.parse(manifest);
  return skillDigest(JSON.stringify({ ...normalized, permissions: [...normalized.permissions].sort() }));
}
