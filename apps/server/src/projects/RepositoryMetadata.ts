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
const GiteaLocator = RepositorySelector.shape.locator.refine(
  (value) => value.split("/").length === 2 && !/\.git$/iu.test(value),
);
const GiteaRepository = z.object({
  id: z.int().positive(),
  full_name: GiteaLocator,
  html_url: z.string(),
  default_branch: z.string().regex(/^[^\0]+$/u).refine((value) => value.trim().length > 0),
  description: z.string().regex(/^[^\0]*$/u).default(""),
});

export type RepositorySelector = z.infer<typeof RepositorySelector>;
export type RepositoryMetadata = Omit<z.infer<typeof FixtureEntry>, "locator">;

export interface RepositoryMetadataSource {
  resolve(selector: RepositorySelector): Promise<RepositoryMetadata | undefined>;
}

function metadataUnavailable(): ProjectError {
  return new ProjectError(503, "Repository metadata source unavailable");
}

export function repositoryMetadataSource(urls: RepositoryUrls, settings: {
  repositoryFixtureFile?: string;
  giteaTokenFile?: string;
}): RepositoryMetadataSource {
  const { repositoryFixtureFile, giteaTokenFile } = settings;
  const fixture = repositoryFixtureFile ? repositoryFixture(repositoryFixtureFile, urls) : undefined;
  if (giteaTokenFile === undefined) {
    if (!fixture) throw new Error("Set R1_REPOSITORY_FIXTURE_FILE or R1_GITEA_TOKEN_FILE");
    return fixture;
  }

  const instance = urls.giteaInstance;
  if (!giteaTokenFile.trim() || !instance) {
    throw new Error("R1_GITEA_TOKEN_FILE requires a token file path, R32_GITEA_INSTANCE_ID and a distinct canonical HTTPS R32_GITEA_BASE_URL");
  }
  const { instanceId, baseUrl } = instance;
  return {
    async resolve(selector) {
      if (selector.provider !== "gitea") return fixture?.resolve(selector);
      const { locator } = selector;
      if (!GiteaLocator.safeParse(locator).success) return;

      try {
        const token = (await readFile(giteaTokenFile, "utf8")).trim();
        if (!/^[-A-Za-z0-9._~+/]+=*$/u.test(token)) throw metadataUnavailable();
        const response = await fetch(`${baseUrl}/api/v1/repos/${locator}`, {
          headers: { Accept: "application/json", Authorization: `token ${token}` },
          redirect: "error",
          signal: AbortSignal.timeout(5_000),
        });
        if (response.status !== 200) {
          await response.body?.cancel();
          if (response.status === 404) return;
          throw metadataUnavailable();
        }

        const repository = GiteaRepository.parse(await response.json());
        const binding = { provider: "gitea" as const, repositoryId: `${instanceId}:${repository.id}`, url: repository.html_url };
        if (repository.full_name !== locator || binding.url !== `${baseUrl}/${locator}` || !urls.acceptsGitea(binding, locator)) return;
        return {
          ...binding, name: repository.full_name, defaultBranch: repository.default_branch,
          projectName: locator.split("/")[1], description: repository.description, status: "active",
        };
      } catch {
        throw metadataUnavailable();
      }
    },
  };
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
        throw metadataUnavailable();
      }
    },
  };
}
