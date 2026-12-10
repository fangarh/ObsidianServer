import { z } from "zod";
import { DocumentKey, ProjectId, RevisionId } from "./ids.ts";
import { PromptId, PromptVersionId } from "./prompts.ts";

export const SystemSection = z.enum(["documentation", "description", "architecture"]);
export const PromptVersionRef = z.strictObject({ promptId: PromptId, versionId: PromptVersionId });
export type PromptVersionRef = z.infer<typeof PromptVersionRef>;
export const SectionPrompts = z.strictObject({
  system: PromptVersionRef,
  user: PromptVersionRef.nullable(),
});
export type SectionPrompts = z.infer<typeof SectionPrompts>;

export const GenerationTarget = z.strictObject({
  documentKey: DocumentKey,
  headingId: z.string().min(1).max(500).refine((value) => value.isWellFormed() && !value.includes("\0")),
});
export type GenerationTarget = z.infer<typeof GenerationTarget>;
export const SectionPromptBinding = SectionPrompts.extend({ target: GenerationTarget });
export type SectionPromptBinding = z.infer<typeof SectionPromptBinding>;

const SourceRevision = z.strictObject({ key: DocumentKey, revisionId: RevisionId });
const AnalysisProfileVersion = z.string().min(1).max(100).regex(/^[a-z0-9][a-z0-9./-]*$/);
const SectionRunId = z.uuid();
export const SectionGenerationRequest = z.strictObject({
  runId: SectionRunId,
  projectId: ProjectId,
  sectionKey: DocumentKey,
  bindingId: z.uuid(),
  ...GenerationTarget.shape,
  ...SectionPrompts.shape,
  expectedRevisionId: RevisionId,
  sources: z.array(SourceRevision).max(8)
    .refine((sources) => new Set(sources.map(({ key }) => key)).size === sources.length),
  profileVersion: AnalysisProfileVersion,
});
export type SectionGenerationRequest = z.infer<typeof SectionGenerationRequest>;

export const GenerationProvenance = z.strictObject({
  runId: SectionRunId,
  sectionKey: DocumentKey,
  headingId: GenerationTarget.shape.headingId,
  baseRevisionId: RevisionId,
  ...SectionPrompts.shape,
  sources: z.array(SourceRevision.extend({ markdownSha256: z.string().regex(/^[0-9a-f]{64}$/) })).max(8),
  profileVersion: AnalysisProfileVersion,
  modelPromptVersionId: PromptVersionId.optional(),
});
export type GenerationProvenance = z.infer<typeof GenerationProvenance>;

export const SectionAnalysisOutput = z.strictObject({
  markdown: z.string().max(100_000).refine((value) =>
    value.isWellFormed() && !value.includes("\0") && value.trim().length > 0),
});
