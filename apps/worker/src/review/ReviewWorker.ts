import type { ReviewClaim } from "@project-memory/contracts/pr-review";
import type { CodeReviewSkill } from "./CodeReviewSkill.ts";

export class ReviewWorker {
  readonly #base: URL;
  readonly #token: string;
  readonly #review: CodeReviewSkill;

  constructor(base: URL, token: string, review: CodeReviewSkill) {
    this.#base = base;
    this.#token = token;
    this.#review = review;
  }

  async #post(path: string, body?: unknown) {
    const response = await fetch(new URL(`/internal/ci/pr-reviews/${path}`, this.#base), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${this.#token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`PR review worker request failed with HTTP ${response.status}`);
    return response;
  }

  async runNext() {
    const response = await this.#post("claim");
    if (response.status === 204) return null;
    const claim = await response.json() as ReviewClaim;
    const completion = await this.#review.analyze(claim);
    const finished = await this.#post(`${claim.id}/result`, { leaseId: claim.leaseId, completion });
    return finished.json() as Promise<{ id: string; status: string }>;
  }
}
