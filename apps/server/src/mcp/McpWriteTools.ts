import { ProjectId } from "@project-memory/contracts/ids";
import { DocumentKey, DocumentKind, RevisionId } from "@project-memory/contracts/knowledge";
import { VaultImportApply, VaultImportPreview } from "@project-memory/contracts/vault-import";
import { z } from "zod";
import type { McpReadContext, WriteReceipt } from "../access/McpReadAccess.ts";
import type { RegisterMcpTool } from "./McpTools.ts";

const WriteRevisionId = RevisionId.transform((value) => RevisionId.parse(value.toLowerCase()));
const WriteAddress = z.strictObject({
  projectId: ProjectId.transform((value) => ProjectId.parse(value.toLowerCase())),
  key: DocumentKey,
  expectedRevisionId: WriteRevisionId.nullable(),
});
const Proposal = WriteAddress.extend({
  kind: DocumentKind,
  markdown: z.string().refine((value) => value.isWellFormed() && !value.includes("\0")),
  authorUserId: z.uuid().transform((value) => value.toLowerCase()).optional(),
});
const Publication = WriteAddress.extend({ proposalRevisionId: WriteRevisionId });
const proposalHints = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function receipt({ status, revisionId, revisionStatus }: WriteReceipt) {
  return { status, revisionId, revisionStatus };
}

export function registerWriteTools(register: RegisterMcpTool, access: McpReadContext) {
  register("document_propose", "Save a complete Markdown proposal against the expected published revision",
    Proposal, async (input) => receipt(await access.propose(input)), proposalHints);
  register("document_publish", "Publish an exact proposal against the expected published revision",
    Publication, async (input) => receipt(await access.publish(input)), { ...proposalHints, destructiveHint: true });
  register("import_preview", "Compare selected vault notes with published documents and return a manifest for human review",
    VaultImportPreview, (input) => access.previewImport(input));
  register("import_apply", "Apply the confirmed vault import manifest using the unchanged source files",
    VaultImportApply, (input) => access.applyImport(input), { ...proposalHints, destructiveHint: true });
}
