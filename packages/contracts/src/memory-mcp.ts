import { z } from "zod";
import { ProjectId } from "./ids.ts";
import { DocumentKey, DocumentKind, RevisionId } from "./knowledge.ts";

export const McpDocumentAddress = z.strictObject({ projectId: ProjectId, key: DocumentKey });
export const McpDocumentHead = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("published"), currentRevisionId: RevisionId }),
  z.strictObject({ state: z.enum(["absent", "archived"]), currentRevisionId: z.null() }),
]);
export type McpDocumentHead = z.infer<typeof McpDocumentHead>;

const WriteAddress = McpDocumentAddress.extend({ expectedRevisionId: RevisionId.nullable() });

export const McpDocumentProposal = WriteAddress.extend({
  kind: DocumentKind,
  markdown: z.string().refine((value) => value.isWellFormed() && !value.includes("\0")),
});
export type McpDocumentProposal = z.infer<typeof McpDocumentProposal>;

export const McpDocumentPublication = WriteAddress.extend({ proposalRevisionId: RevisionId });
export type McpDocumentPublication = z.infer<typeof McpDocumentPublication>;

export const McpWriteReceipt = z.strictObject({
  status: z.enum(["accepted", "unchanged"]),
  revisionId: RevisionId,
  revisionStatus: z.enum(["proposed", "published"]),
});

export const McpToolErrorDetails = z.strictObject({
  code: z.enum([
    "INVALID_ARGUMENT", "UNAUTHENTICATED", "FORBIDDEN", "PROJECT_NOT_FOUND", "DOCUMENT_NOT_FOUND",
    "REVISION_CONFLICT", "DOCUMENT_RULE_VIOLATION", "UNAVAILABLE", "SECTION_SCOPE_UNSUPPORTED",
  ]),
  status: z.int().min(400).max(599),
  message: z.string(),
  currentRevisionId: RevisionId.nullable().optional(),
});
export type McpToolErrorDetails = z.infer<typeof McpToolErrorDetails>;
