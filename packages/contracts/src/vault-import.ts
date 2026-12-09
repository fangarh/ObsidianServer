import { z } from "zod";
import { ProjectId } from "./ids.ts";
import { DocumentKey, DocumentKind, DocumentOrigin, RevisionId } from "./knowledge.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const sourcePath = z.string().max(512).endsWith(".md").refine((path) =>
  path.isWellFormed() && !/[:\\\x00-\x1f]/.test(path) && path.split("/").every((part) => part && part !== "." && part !== ".."));
const text = z.string().max(256 * 1024).refine((value) =>
  value.length <= 256 * 1024 && value.isWellFormed() && !value.includes("\0"));

export function publicationRole(kind: z.infer<typeof DocumentKind>): "fact" | "decision" {
  return kind === "architecture" || kind === "overview" ? "fact" : "decision";
}

const position = z.strictObject({
  path: sourcePath,
  key: DocumentKey,
  kind: DocumentKind,
  origin: DocumentOrigin,
  purpose: z.enum(["fact", "decision"]),
  disposition: z.enum(["publish", "propose"]),
  sectionId: z.string().min(1).max(200).nullable(),
});
const source = { source: text, markdown: text.optional() };
const previewPosition = position.extend(source);
const manifestPosition = position.extend({
  sourceHash: hash,
  markdownHash: hash,
  rewritten: z.boolean(),
  expectedRevisionId: RevisionId.nullable(),
  comparison: z.enum(["new", "identical", "different"]),
});
export const MAX_IMPORT_ITEMS = 30;
const positions = <Item extends { path: string; key: string }>(schema: z.ZodType<Item>) =>
  z.array(schema).min(1).max(MAX_IMPORT_ITEMS).refine((items) =>
    new Set(items.map(({ path }) => path)).size === items.length &&
    new Set(items.map(({ key }) => key)).size === items.length);

export const VaultImportPreview = z.strictObject({
  projectId: ProjectId.transform((id) => ProjectId.parse(id.toLowerCase())),
  items: positions(previewPosition),
});
export const VaultImportManifest = z.strictObject({
  version: z.literal(1),
  id: z.uuid(),
  projectId: ProjectId,
  items: positions(manifestPosition),
});
export const VaultImportReview = z.strictObject({ manifest: VaultImportManifest, signature: hash });
export const VaultImportApply = VaultImportReview.extend({
  confirmed: z.literal(true),
  files: z.array(z.strictObject({ path: sourcePath, ...source })).min(1).max(MAX_IMPORT_ITEMS),
});
export type VaultImportPreview = z.infer<typeof VaultImportPreview>;
export type VaultImportManifest = z.infer<typeof VaultImportManifest>;
export type VaultImportReview = z.infer<typeof VaultImportReview>;
export type VaultImportApply = z.infer<typeof VaultImportApply>;
export type VaultImportFile = VaultImportApply["files"][number];
export type VaultImportPosition = VaultImportManifest["items"][number];
export type VaultImportResult = {
  path: string;
  key: z.infer<typeof DocumentKey>;
  outcome: "published" | "proposed" | "unchanged" | "conflict";
  revisionId: z.infer<typeof RevisionId> | null;
  conflict: boolean;
};
