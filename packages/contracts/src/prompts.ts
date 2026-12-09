import { z } from "zod";
import { ProjectId } from "./ids.ts";

export const PromptId = z.uuid().brand<"PromptId">();
export type PromptId = z.infer<typeof PromptId>;

export const PromptVersionId = z.uuid().brand<"PromptVersionId">();
export type PromptVersionId = z.infer<typeof PromptVersionId>;

export const PromptKind = z.enum(["system", "user"]);
export type PromptKind = z.infer<typeof PromptKind>;

export const PromptScope = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("platform") }),
  z.strictObject({ scope: z.literal("project"), projectId: ProjectId }),
]);
export type PromptScope = z.infer<typeof PromptScope>;

export const maxPromptLength = 100_000;
const text = z.string().max(maxPromptLength).regex(/^[^\0]*$/).refine((value) => value.isWellFormed() && value.trim().length > 0);
const expectedVersion = z.int().positive().max(2_147_483_647);

export const PromptCreate = z.strictObject({
  kind: PromptKind,
  title: z.string().trim().min(1).max(120).regex(/^[^\0]*$/).refine((value) => value.isWellFormed()),
  text,
});
export type PromptCreate = z.infer<typeof PromptCreate>;

export const PromptSave = z.strictObject({ expectedVersion, text });
export type PromptSave = z.infer<typeof PromptSave>;

export const PromptActivate = z.strictObject({ expectedVersion, versionId: PromptVersionId });
export type PromptActivate = z.infer<typeof PromptActivate>;
