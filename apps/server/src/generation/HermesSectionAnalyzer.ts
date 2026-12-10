import { SectionAnalysisOutput } from "@project-memory/contracts/sections";
import { HermesError, hermesSectionProfile } from "../../../worker/src/analysis/HermesClient.ts";
import type { HermesClient } from "../../../worker/src/analysis/HermesClient.ts";
import type { SectionAnalysisInput, SectionAnalyzer } from "./SectionGeneration.ts";

export class HermesSectionAnalyzer implements SectionAnalyzer {
  readonly profileVersion = hermesSectionProfile;
  readonly hermes = true;
  readonly #client: HermesClient;

  constructor(client: HermesClient) {
    this.#client = client;
  }

  async analyze({ system, user, targetMarkdown, sources, modelPrompt }: SectionAnalysisInput, callId: string,
    recordCompletion: (id: string) => void) {
    if (!modelPrompt) throw new Error("Section generation model prompt unavailable");
    const context = JSON.stringify({ userInstruction: user, targetMarkdown, sources });
    const { completionId, text } = await this.#client.complete(callId, modelPrompt.text + "\n\n" + system, context);
    recordCompletion(completionId);
    try {
      return SectionAnalysisOutput.parse(JSON.parse(text));
    } catch {
      throw new HermesError("invalid_analysis_output", completionId);
    }
  }
}
