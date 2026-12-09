import { z } from "zod";

export const ProjectId = z.uuid().brand<"ProjectId">();
export type ProjectId = z.infer<typeof ProjectId>;

export const DocumentKey = z.string().regex(/^[a-z0-9]+(?:[./-][a-z0-9]+)*$/).max(200).brand<"DocumentKey">();
export type DocumentKey = z.infer<typeof DocumentKey>;
export const RevisionId = z.uuid().brand<"RevisionId">();
export type RevisionId = z.infer<typeof RevisionId>;

export const CommitSha = z.string().regex(/^[a-f0-9]{40}$/).brand<"CommitSha">();
export type CommitSha = z.infer<typeof CommitSha>;

// Display fields can change without changing this pair.
export const RepositoryIdentity = z.strictObject({
  provider: z.enum(["github", "gitlab", "gitea"]),
  repositoryId: z.string().min(1),
});

export const RepositoryBinding = RepositoryIdentity.extend({
  projectId: ProjectId,
  name: z.string().min(1),
  url: z.url({ protocol: /^https$/ }),
  defaultBranch: z.string().min(1),
  version: z.int().positive(),
});
export type RepositoryBinding = z.infer<typeof RepositoryBinding>;
