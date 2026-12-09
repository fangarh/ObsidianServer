import { z } from "zod";
import { ProjectId } from "./ids.ts";
import { DocumentKey, RevisionId } from "./knowledge.ts";

export const MAX_ARCHITECTURE_DIAGRAMS = 12;
export const MAX_ARCHITECTURE_BLOCK_LENGTH = 16_000;
export const MAX_ARCHITECTURE_ISSUES = 24;
const MAX_NODES = 64;
const MAX_LINKS = 8;

const text = (maxLength: number) => z.string().refine((value) =>
  value.length <= maxLength && value.trim().length > 0 && value.isWellFormed() && !value.includes("\0"));

const DocumentTarget = z.strictObject({ key: DocumentKey, projectId: ProjectId.optional(), revisionId: RevisionId.optional() });
const DocumentLink = DocumentTarget.extend({ kind: z.literal("document"), label: text(120) });
const SourceLink = z.strictObject({ kind: z.literal("source"), label: text(120), symbol: text(300) });
const NodeFields = { id: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u), title: text(120), description: text(1000).optional() };

const MapNode = z.strictObject({
  ...NodeFields, links: z.array(z.discriminatedUnion("kind", [DocumentLink, SourceLink])).max(MAX_LINKS),
});

export const ArchitectureMap = z.strictObject({ version: z.literal(1), nodes: z.array(MapNode).max(MAX_NODES) })
  .refine(({ nodes }) => new Set(nodes.map(({ id }) => id)).size === nodes.length);
export type ArchitectureMap = z.infer<typeof ArchitectureMap>;

export const ArchitectureLink = z.discriminatedUnion("kind", [
  DocumentLink.extend({ projectId: ProjectId, revisionId: RevisionId }),
  SourceLink.extend({ verification: z.enum(["unverified", "stale", "verified"]) }),
]);
export type ArchitectureLink = z.infer<typeof ArchitectureLink>;

export const ArchitectureNode = z.strictObject({ ...NodeFields, links: z.array(ArchitectureLink).max(MAX_LINKS) });
export type ArchitectureNode = z.infer<typeof ArchitectureNode>;

export const DiagramDocument = z.strictObject({
  id: z.string().regex(/^diagram-[1-9][0-9]*$/u),
  type: z.enum(["flowchart", "sequenceDiagram"]),
  source: text(MAX_ARCHITECTURE_BLOCK_LENGTH),
  line: z.int().positive(),
  column: z.int().positive(),
  mapStatus: z.enum(["missing", "invalid", "available"]),
  nodes: z.array(ArchitectureNode).max(MAX_NODES),
});
export type DiagramDocument = z.infer<typeof DiagramDocument>;

export const ArchitectureIssue = z.strictObject({
  line: z.int().positive(),
  code: z.enum(["unsupported-diagram", "invalid-diagram", "diagram-too-large", "diagram-limit", "orphan-map", "invalid-map"]),
});
export type ArchitectureIssue = z.infer<typeof ArchitectureIssue>;

export const ArchitectureDocument = z.strictObject({
  projectId: ProjectId,
  key: DocumentKey,
  revisionId: RevisionId,
  diagrams: z.array(DiagramDocument).max(MAX_ARCHITECTURE_DIAGRAMS),
  issues: z.array(ArchitectureIssue).max(MAX_ARCHITECTURE_ISSUES),
});
export type ArchitectureDocument = z.infer<typeof ArchitectureDocument>;
