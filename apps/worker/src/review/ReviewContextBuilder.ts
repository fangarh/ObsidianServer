import type { ReviewClaim, ReviewMemory } from "@project-memory/contracts/pr-review";
import { McpToolError, McpTransportError } from "../../../../packages/cli/src/memory/McpMemoryClient.ts";
import type { McpMemoryClient } from "../../../../packages/cli/src/memory/McpMemoryClient.ts";

import { reviewExcerpt } from "./FindingEvidenceValidator.ts";
import type { ReviewExcerpt } from "./FindingEvidenceValidator.ts";

export class ReviewContextBuilder {
  readonly #memory: Pick<McpMemoryClient, "readDocument">;

  constructor(memory: Pick<McpMemoryClient, "readDocument">) {
    this.#memory = memory;
  }

  async build({ request: { projectId }, documentKeys }: ReviewClaim): Promise<{
    memory: ReviewMemory; documents: ReviewExcerpt[];
  }> {
    try {
      const revisions = await Promise.all(documentKeys.map((key) => this.#memory.readDocument(projectId, key)));
      const excerpts = revisions.flatMap((revision) => {
        const excerpt = revision && reviewExcerpt(revision);
        return excerpt ? [excerpt] : [];
      });
      const documents = excerpts.filter(({ lines }) => Object.keys(lines).length);
      const partial = revisions.includes(null) || excerpts.some(({ limited }) => limited) || !documents.length;
      return { memory: { status: partial ? "partial" : "available",
        sources: documents.map(({ key, revisionId }) => ({ key, revisionId })) }, documents };
    } catch (error) {
      const status = error instanceof McpToolError ? error.details.status
        : error instanceof McpTransportError ? error.status : undefined;
      return { memory: { status: status === 401 || status === 403 || status === 404 ? "access_denied" : "unavailable",
        sources: [] }, documents: [] };
    }
  }
}
