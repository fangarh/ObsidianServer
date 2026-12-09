import { z } from "zod";
import { CommitSha, ProjectId } from "./ids.ts";
import { DocumentKey, RevisionId } from "./knowledge.ts";

const fields = {
  projectId: ProjectId,
  profileVersion: z.string().min(1),
};

export const RunKey = z.discriminatedUnion("mode", [
  z.strictObject({ ...fields, mode: z.literal("refresh"), snapshot: z.strictObject({ commitSha: CommitSha }) }),
  z.strictObject({ ...fields, mode: z.literal("bootstrap"), snapshot: z.strictObject({ commitSha: CommitSha }) }),
  z.strictObject({
    ...fields,
    mode: z.literal("pr-review"),
    snapshot: z.strictObject({
      pullRequestId: z.string().min(1),
      baseSha: CommitSha,
      headSha: CommitSha,
    }),
  }),
]);
export type RunKey = z.infer<typeof RunKey>;

export const RunResult = z.strictObject({
  key: RunKey,
  repositoryBindingVersion: z.int().positive(),
  outcome: z.enum(["succeeded", "failed", "cancelled"]),
  publication: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("published"), revisions: z.array(z.strictObject({
      key: DocumentKey,
      revisionId: RevisionId,
    })) }),
    z.strictObject({ status: z.enum(["pending", "skipped"]), reason: z.string().min(1) }),
  ]),
});
export type RunResult = z.infer<typeof RunResult>;
