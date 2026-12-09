import { z } from "zod";
import { ProjectId } from "./ids.ts";
import { DocumentKey, DocumentKind, DocumentOrigin } from "./knowledge.ts";

export const ProjectRole = z.enum(["reader", "commenter", "maintainer"]);
export type ProjectRole = z.infer<typeof ProjectRole>;

export const Capability = z.discriminatedUnion("action", [
  z.strictObject({ action: z.enum(["read", "run:register"]), projectId: ProjectId }),
  z.strictObject({
    action: z.enum(["document:propose", "document:publish"]),
    projectId: ProjectId,
    kind: DocumentKind,
    origin: DocumentOrigin,
    key: DocumentKey,
    sectionId: z.string().min(1).optional(),
  }),
]);
export type Capability = z.infer<typeof Capability>;

export const Principal = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("user"),
    id: z.string().min(1),
    memberships: z.array(z.strictObject({ projectId: ProjectId, role: ProjectRole })),
  }),
  z.strictObject({
    kind: z.literal("service"),
    id: z.string().min(1),
    capabilities: z.array(Capability),
  }),
]);
export type Principal = z.infer<typeof Principal>;
