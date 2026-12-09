import { readFile } from "node:fs/promises";
import { AnalysisOutput } from "@project-memory/contracts/repository-analysis";
import type { AnalysisInput } from "@project-memory/contracts/repository-analysis";

export interface StructuredAnalysisClient<Input = AnalysisInput> {
  readonly hermes?: true;
  analyze(input: Input, callId: string, recordCompletion: (id: string) => void): Promise<unknown>;
}

export async function readAnalysisFixtures(path: string): Promise<StructuredAnalysisClient> {
  const raw: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(raw)) throw new Error("Expected an array of analysis fixtures");
  const entries = raw.map((entry) => AnalysisOutput.parse(entry));
  const fixtures = new Map(entries.map((entry) => [`${entry.commitSha}/${entry.profileVersion}`, entry]));
  if (fixtures.size !== entries.length) throw new Error("Duplicate analysis fixture");
  return {
    async analyze({ commitSha, profileVersion }) {
      const fixture = fixtures.get(`${commitSha}/${profileVersion}`);
      if (!fixture) throw new Error("Analysis fixture unavailable");
      return fixture;
    },
  };
}
