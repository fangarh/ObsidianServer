import { AnalysisOutput } from "@project-memory/contracts/repository-analysis";
import type { AnalysisCompletion, AnalysisInput } from "@project-memory/contracts/repository-analysis";
import { HermesError } from "../analysis/HermesClient.ts";
import type { StructuredAnalysisClient } from "../analysis/StructuredAnalysisClient.ts";

type Claim = { id: string } & ({ failure: string } | { leaseId: string; input: AnalysisInput });

export class RunWorker {
  readonly #base: URL;
  readonly #token: string;
  readonly #analysis: StructuredAnalysisClient;

  constructor(base: URL, token: string, analysis: StructuredAnalysisClient) {
    this.#base = base;
    this.#token = token;
    this.#analysis = analysis;
  }

  async #post(path: string, body?: unknown) {
    const response = await fetch(new URL(path, this.#base), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(120_000),
      headers: {
        authorization: `Bearer ${this.#token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`CI worker request failed with HTTP ${response.status}`);
    return response;
  }

  async runNext() {
    const response = await this.#post("/internal/ci/claim");
    if (response.status === 204) return null;
    const claim = await response.json() as Claim;
    if ("failure" in claim) return { id: claim.id, status: "failed", result: { reason: claim.failure } };
    const completion = await this.#analyze(claim.input, claim.leaseId);
    const finished = await this.#post(`/internal/ci/runs/${claim.id}/result`, { leaseId: claim.leaseId, completion });
    return finished.json() as Promise<{ id: string; status: string; result: unknown }>;
  }

  async #analyze(input: AnalysisInput, callId: string): Promise<AnalysisCompletion> {
    let completionId: string | undefined;
    const receipt = () => this.#analysis.hermes ? { hermes: { callId, completionId } } : {};
    try {
      const output = AnalysisOutput.safeParse(await this.#analysis.analyze(input, callId, (id) => completionId = id));
      if (output.success) return { status: "analyzed", output: output.data, ...receipt() };
      return { status: "failed", reason: "invalid_analysis_output", ...receipt() };
    } catch (error) {
      if (error instanceof HermesError && error.completionId) completionId = error.completionId;
      return { status: "failed", reason: error instanceof HermesError ? error.reason : "analysis_failed", ...receipt() };
    }
  }
}
