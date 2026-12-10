import { prReviewPrompt, ReviewFindings, reviewKey } from "@project-memory/contracts/pr-review";
import type { ReviewClaim, ReviewCompletion } from "@project-memory/contracts/pr-review";
import { HermesError } from "../analysis/HermesClient.ts";
import type { HermesClient } from "../analysis/HermesClient.ts";
import type { StructuredAnalysisClient } from "../analysis/StructuredAnalysisClient.ts";
import type { ReviewContextBuilder } from "./ReviewContextBuilder.ts";
import type { ReviewExcerpt } from "./FindingEvidenceValidator.ts";

type Input = { snapshot: ReturnType<typeof reviewKey>["snapshot"]; changes: ReviewClaim["diff"]; documents: ReviewExcerpt[];
  modelPrompt?: ReviewClaim["modelPrompt"] };

export function hermesReviewClient(client: HermesClient): StructuredAnalysisClient<Input> {
  return {
    hermes: true,
    async analyze({ modelPrompt, ...input }, callId, recordCompletion) {
      const response = await client.complete(callId, modelPrompt?.text ?? prReviewPrompt, JSON.stringify(input));
      recordCompletion(response.completionId);
      try { return JSON.parse(response.text) as unknown; }
      catch { throw new HermesError("invalid_analysis_output", response.completionId); }
    },
  };
}

export class CodeReviewSkill {
  readonly #context: ReviewContextBuilder;
  readonly #analysis: StructuredAnalysisClient<Input>;

  constructor(context: ReviewContextBuilder, analysis: StructuredAnalysisClient<Input>) {
    this.#context = context;
    this.#analysis = analysis;
  }

  async analyze(claim: ReviewClaim): Promise<ReviewCompletion> {
    const { memory, documents } = await this.#context.build(claim);
    if (!documents.length || !claim.diff.lines.length) return { status: "limited", memory };
    const changes = { ...claim.diff, lines: claim.diff.lines.filter(({ planOnly }) => !planOnly) };
    if (!changes.lines.length) return { status: changes.limited ? "limited" : "plan-only", memory };
    const { snapshot } = reviewKey(claim.request);
    let completionId: string | undefined;
    try {
      const output = ReviewFindings.parse(await this.#analysis.analyze({ snapshot, changes, documents, modelPrompt: claim.modelPrompt },
        claim.leaseId, (id) => { completionId = id; }));
      if (!completionId) return { status: "failed", memory, reason: "invalid_analysis_output" };
      return { status: "analyzed", memory, output, hermes: { callId: claim.leaseId, completionId } };
    } catch (error) {
      return { status: "failed", memory, reason: error instanceof HermesError ? error.reason : "invalid_analysis_output" };
    }
  }
}
