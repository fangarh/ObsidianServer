import { publishedIndex } from "./published-index.ts";
import type { SkillMemory } from "./ServerSkillRunner.ts";

export async function publishedDocument(memory: SkillMemory) {
  const index = await publishedIndex(memory);
  return { ...index, document: await memory.readPublished() };
}
