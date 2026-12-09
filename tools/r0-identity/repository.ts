import { RepositoryBinding } from "@project-memory/contracts/ids";
import { z } from "zod";

// Gitea is an additional adapter for the local spike. Shared contracts keep their provider list.
export const SpikeRepositoryBinding = RepositoryBinding.extend({
  provider: RepositoryBinding.shape.provider.or(z.literal("gitea")),
});
export type SpikeRepositoryBinding = z.infer<typeof SpikeRepositoryBinding>;
export type RepositoryMetadata = Omit<SpikeRepositoryBinding, "projectId" | "version">;

export type MetadataSource = {
  provider: RepositoryMetadata["provider"];
  resolve(locator: string): Promise<{ status: number; metadata?: RepositoryMetadata }>;
};

export const repositoryLocator = z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/).refine(
  (value) => !value.endsWith("/.") && !value.endsWith("/.."),
);
