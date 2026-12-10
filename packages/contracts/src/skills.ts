import { z } from "zod";
import { DocumentKey, ProjectId } from "./ids.ts";

export const SkillId = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u).max(64);
export const SkillVersion = z.string().regex(/^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/u);
export const SkillHash = z.string().regex(/^[0-9a-f]{64}$/u);
export const SkillPermission = z.enum(["vault:markdown", "memory:mcp", "memory:list", "memory:read"]);
export type SkillPermission = z.infer<typeof SkillPermission>;
export const SkillVersionRef = z.strictObject({ skillId: SkillId, version: SkillVersion });
const CapabilitySet = z.array(SkillPermission).max(SkillPermission.options.length)
  .refine((permissions) => new Set(permissions).size === permissions.length);
const ManifestFields = SkillVersionRef.extend({
  name: z.string().min(1).max(120),
  description: z.string().min(1).max(1_000),
  source: z.string().regex(/^skills\/[A-Za-z0-9/.-]+$/u).max(160)
    .refine((path) => !path.split("/").some((part) => !part || part === "." || part === "..")),
  sha256: SkillHash,
});
export const SkillManifest = z.discriminatedUnion("runtime", [
  ManifestFields.extend({
    runtime: z.literal("local"), target: z.literal("codex"), vault: z.literal("obsidian"),
    permissions: CapabilitySet.refine((items) => items.includes("vault:markdown") &&
      items.every((item) => item === "vault:markdown" || item === "memory:mcp")),
    ciProfile: z.null(),
  }),
  ManifestFields.extend({
    runtime: z.literal("server"), handler: SkillId,
    permissions: CapabilitySet.refine((items) => items.length > 0 &&
      items.every((item) => item === "memory:list" || item === "memory:read")),
    ciProfile: z.string().regex(/^[a-z0-9.-]{1,100}$/u),
  }),
]);
export type SkillManifest = z.infer<typeof SkillManifest>;
export const SkillInstallation = z.strictObject({
  id: z.uuid(), projectId: ProjectId, ...SkillVersionRef.shape, manifestHash: SkillHash,
  permissions: CapabilitySet, baseId: z.uuid().nullable(),
  state: z.enum(["pending", "approved", "active", "superseded", "revoked"]),
  approvedBy: z.uuid().nullable(), approvedAt: z.iso.datetime().nullable(),
});
export type SkillInstallation = z.infer<typeof SkillInstallation>;

export const SkillReceipt = z.strictObject({ manifest: SkillManifest, installation: SkillInstallation });
export const SkillCiGrantRequest = z.strictObject({
  installationId: z.uuid(), documentKey: DocumentKey.optional(),
  expiresInSeconds: z.int().min(1).max(86_400).default(3600),
});
export type SkillCiGrantRequest = z.infer<typeof SkillCiGrantRequest>;
export const SkillCiRunRequest = z.strictObject({
  projectId: ProjectId, installationId: z.uuid(), ...SkillVersionRef.shape,
  profile: z.string().regex(/^[a-z0-9.-]{1,100}$/u),
});
export type SkillCiRunRequest = z.infer<typeof SkillCiRunRequest>;
