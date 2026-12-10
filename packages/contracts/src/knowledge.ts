import { z } from "zod";
import { CommitSha, DocumentKey, ProjectId, RepositoryIdentity, RevisionId } from "./ids.ts";
import { GenerationProvenance } from "./sections.ts";

export { DocumentKey, RevisionId } from "./ids.ts";

export const DocumentKind = z.enum(["overview", "requirements", "architecture", "decision", "roadmap", "documentation"]);
export const DocumentOrigin = z.enum(["manual", "vault-import", "repository-analysis"]);
export const DocumentState = z.strictObject({
  role: z.enum(["fact", "decision", "proposal"]),
  verification: z.enum(["unverified", "verified", "stale"]),
});
export type DocumentState = z.infer<typeof DocumentState>;

export function markdownHeadingId(value: string): string {
  return value.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, "")
    .replace(/\s+/gu, "-").replace(/^-+|-+$/gu, "") || "section";
}

const RelativePath = z.string().min(1).refine(
  (path) => !/[:\\\x00-\x1f]/.test(path) && path.split("/").every((part) => part && part !== "." && part !== ".."),
);
const LineRange = z.strictObject({ start: z.int().positive(), end: z.int().positive() })
  .refine(({ start, end }) => end >= start);
const RepositorySource = z.strictObject({
  type: z.literal("repository"),
  repository: RepositoryIdentity,
  commitSha: CommitSha,
  path: RelativePath,
  lines: LineRange.optional(),
});

export const SourceRef = z.discriminatedUnion("type", [
  RepositorySource,
  z.strictObject({ type: z.literal("vault"), path: RelativePath }),
  z.strictObject({ type: z.literal("demo"), path: RelativePath }),
]);
export type SourceRef = z.infer<typeof SourceRef>;

export const CodeSymbolRef = z.strictObject({
  symbol: z.string().min(1),
  source: RepositorySource.extend({ lines: LineRange }),
  verification: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("unverified") }),
    z.strictObject({ status: z.enum(["verified", "stale"]), checkedAt: z.iso.datetime() }),
  ]),
});
export type CodeSymbolRef = z.infer<typeof CodeSymbolRef>;

const DocumentRevisionFields = z.strictObject({
  projectId: ProjectId,
  key: DocumentKey,
  id: RevisionId,
  previousRevisionId: RevisionId.nullable(),
  kind: DocumentKind,
  origin: DocumentOrigin,
  state: DocumentState,
  markdown: z.string(),
  sources: z.array(SourceRef),
  codeSymbols: z.array(CodeSymbolRef),
});

export const DocumentRevision = DocumentRevisionFields.extend({
  authorUserId: z.uuid().nullable().optional(),
  recordedByUserId: z.uuid().optional(),
  generationProvenance: z.array(GenerationProvenance).optional(),
});
export type DocumentRevision = z.infer<typeof DocumentRevision>;

export const DocumentWrite = DocumentRevisionFields.omit({ id: true, previousRevisionId: true }).extend({
  expectedRevisionId: RevisionId.nullable(),
});
export type DocumentWrite = z.infer<typeof DocumentWrite>;

export const DocumentWriteResult = z.discriminatedUnion("status", [
  z.strictObject({ status: z.enum(["accepted", "unchanged"]), revision: DocumentRevision }),
  z.strictObject({ status: z.literal("conflict"), currentRevisionId: RevisionId.nullable() }),
]);

const CommentSection = z.strictObject({ id: z.string().min(1), quote: z.string().min(1) });
export const CommentAnchor = z.strictObject({
  projectId: ProjectId,
  key: DocumentKey,
  revisionId: RevisionId,
  section: CommentSection.optional(),
});
export type CommentAnchor = z.infer<typeof CommentAnchor>;

const CommentFields = { id: z.uuid(), anchor: CommentAnchor, body: z.string().min(1) };

export const DocumentComment = z.discriminatedUnion("status", [
  z.strictObject({
    ...CommentFields, status: z.literal("open"),
  }),
  z.strictObject({
    ...CommentFields, status: z.literal("resolved"),
    resolvedInRevisionId: RevisionId.optional(),
  }),
]);

const Version = z.int().min(0).max(2_147_483_647);
const EventFields = { version: Version.min(1), actorUserId: z.uuid(), createdAt: z.iso.datetime() };
export const DocumentCommentEvent = z.discriminatedUnion("action", [
  z.strictObject({ ...EventFields, action: z.literal("resolved"), resolvedInRevisionId: RevisionId }),
  z.strictObject({ ...EventFields, action: z.literal("reopened") }),
]);
export type DocumentCommentEvent = z.infer<typeof DocumentCommentEvent>;

const CommentThreadFields = {
  ...CommentFields, authorUserId: z.uuid(), createdAt: z.iso.datetime(),
  version: Version, history: z.array(DocumentCommentEvent),
};
export const DocumentCommentThread = z.discriminatedUnion("status", [
  z.strictObject({ ...CommentThreadFields, status: z.literal("open") }),
  z.strictObject({ ...CommentThreadFields, status: z.literal("resolved"), resolvedInRevisionId: RevisionId }),
]);
export type DocumentCommentThread = z.infer<typeof DocumentCommentThread>;

export const DocumentCommentList = z.strictObject({
  comments: z.array(DocumentCommentThread),
  permissions: z.strictObject({ canCreate: z.boolean(), canResolve: z.boolean() }),
});
export type DocumentCommentList = z.infer<typeof DocumentCommentList>;

const containsText = (value: string) => value.trim().length > 0 && !value.includes("\0") && value.isWellFormed();
const commentText = (maxUtf16Length: number) => z.string().refine((value) => value.length <= maxUtf16Length && containsText(value));
export const DocumentCommentCreate = z.strictObject({
  revisionId: RevisionId,
  body: commentText(4000),
  section: CommentSection.extend({ id: z.string().refine(containsText), quote: commentText(2000) }).optional(),
});
export type DocumentCommentCreate = z.infer<typeof DocumentCommentCreate>;

export const DocumentCommentReopen = z.strictObject({ expectedVersion: Version });
export const DocumentCommentResolve = DocumentCommentReopen.extend({ resolvedInRevisionId: RevisionId });
export type DocumentCommentReopen = z.infer<typeof DocumentCommentReopen>;
export type DocumentCommentResolve = z.infer<typeof DocumentCommentResolve>;
