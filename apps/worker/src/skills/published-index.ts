import type { SkillMemory } from "./ServerSkillRunner.ts";

export async function publishedIndex(memory: SkillMemory) {
  const entries = await memory.listPublished();
  return { documents: entries.slice(0, 100), truncated: entries.length > 100 };
}
