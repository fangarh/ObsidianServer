import { z } from "zod";
import { CommitSha, ProjectId, RepositoryIdentity } from "./ids.ts";
import { DocumentKey, RevisionId } from "./knowledge.ts";

const text = z.string().refine((value) => value.isWellFormed() && value.trim().length > 0 && !/\p{Cc}/u.test(value));
export const CodeLinkSymbol = text.refine((value) => value.length <= 300);

const SourcePath = text.refine((path) => !/[:\\]/u.test(path) &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== ".."));
const Lines = z.strictObject({ start: z.int().positive(), end: z.int().positive() }).refine(({ start, end }) => end >= start);
const Target = z.strictObject({ repository: RepositoryIdentity, commitSha: CommitSha, path: SourcePath });
const Address = { projectId: ProjectId, key: DocumentKey, revisionId: RevisionId };
const FileReason = z.enum(["ambiguous", "no-match"]);
const OpenPath = z.string().regex(/^\/api\/v1\/projects\/[^/?#]+\/documents\/[^/?#]+\/code-links\/open\?revisionId=[^&#]+&symbol=[^&#]+$/u);
const LinkFields = { symbol: CodeLinkSymbol };
const Available = { ...LinkFields, checkedAt: z.iso.datetime(), openPath: OpenPath };

export const CodeLink = z.discriminatedUnion("status", [
  z.strictObject({ ...Available, status: z.literal("declaration"), target: Target.extend({ lines: Lines }) }),
  z.strictObject({ ...Available, status: z.literal("file"), reason: FileReason, target: Target }),
  z.strictObject({ ...LinkFields, status: z.literal("unverified") }),
  z.strictObject({ ...LinkFields, status: z.literal("stale"), previous: z.strictObject({ revisionId: RevisionId, commitSha: CommitSha }) }),
]);
export type CodeLink = z.infer<typeof CodeLink>;

export const CodeLinks = z.strictObject({ ...Address, links: z.array(CodeLink) });
export type CodeLinks = z.infer<typeof CodeLinks>;

export const EvidenceRecord = Target.extend({
  ...Address,
  symbol: CodeLinkSymbol,
  blobSha: CommitSha,
  checkedAt: z.iso.datetime(),
  provenance: z.strictObject({ kind: z.literal("local-git"), snapshotId: text,
    publishedRef: text.refine((value) => /^refs\/\S+\/\S+$/u.test(value)) }),
  extractor: z.strictObject({ language: z.enum(["kotlin", "typescript"]), version: text }),
  result: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("declaration"), declarationId: text, lines: Lines }),
    z.strictObject({ kind: z.literal("file"), reason: FileReason }),
  ]),
});
export type EvidenceRecord = z.infer<typeof EvidenceRecord>;

export const EvidenceManifest = z.strictObject({ version: z.literal(1), records: z.array(EvidenceRecord) });
export type EvidenceManifest = z.infer<typeof EvidenceManifest>;
