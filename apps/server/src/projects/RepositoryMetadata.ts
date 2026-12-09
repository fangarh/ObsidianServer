import { readFile } from "node:fs/promises";
import { RepositoryBinding, RepositoryIdentity } from "@project-memory/contracts/ids";
import { z } from "zod";
import { ProjectError } from "../access/ProjectAccessPolicy.ts";
import type { RepositoryUrls } from "./RepositoryUrls.ts";

export const RepositorySelector = RepositoryIdentity.pick({ provider: true }).extend({
  locator: z.string().max(512).regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/)
    .refine((value) => value.split("/").every((part) => part !== "." && part !== "..")),
});

const FixtureEntry = RepositoryBinding.omit({ projectId: true, version: true }).extend({
  locator: RepositorySelector.shape.locator,
  projectName: z.string().trim().min(1),
  description: z.string(),
  status: z.literal("active"),
}).strict().refine((entry) => Object.values(entry).every((value) => !value.includes("\0")));
const Fixture = z.array(FixtureEntry);

export type RepositorySelector = z.infer<typeof RepositorySelector>;
export type RepositoryMetadata = Omit<z.infer<typeof FixtureEntry>, "locator">;

export interface RepositoryMetadataSource {
  resolve(selector: RepositorySelector): Promise<RepositoryMetadata | undefined>;
}

export function repositoryFixture(file: string, urls?: RepositoryUrls): RepositoryMetadataSource {
  return {
    async resolve(selector) {
      try {
        const entries = Fixture.parse(JSON.parse(await readFile(file, "utf8")));
        const locators = new Set<string>();
        const repositoryIds = new Set<string>();
        let metadata: RepositoryMetadata | undefined;
        for (const { locator, ...entry } of entries) {
          const locatorKey = JSON.stringify([entry.provider, locator]);
          const repositoryKey = JSON.stringify([entry.provider, entry.repositoryId]);
          if (locators.has(locatorKey) || repositoryIds.has(repositoryKey)) {
            throw new Error("Duplicate repository fixture entry");
          }
          locators.add(locatorKey);
          repositoryIds.add(repositoryKey);
          if (entry.provider === selector.provider && locator === selector.locator &&
              (entry.provider !== "gitea" || urls?.acceptsGitea(entry, locator))) metadata = entry;
        }
        return metadata;
      } catch {
        throw new ProjectError(503, "Repository metadata source unavailable");
      }
    },
  };
}
