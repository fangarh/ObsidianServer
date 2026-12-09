import { z } from "zod";
import { repositoryLocator } from "./repository.ts";
import type { RepositoryMetadata } from "./repository.ts";

export const githubApi = "https://api.github.com";

const githubMetadata = z.object({
  id: z.int().positive(),
  full_name: repositoryLocator,
  html_url: z.url(),
  default_branch: z.string().min(1),
});

// The caller of this adapter configures the API origin. The HTTP client supplies only owner/name.
export async function resolveGitHubRepository(origin: string, locator: string) {
  const path = repositoryLocator.parse(locator);
  const response = await fetch(new URL(`/repos/${path}`, origin), {
    headers: {
      "Accept": "application/vnd.github+json",
      "User-Agent": "obsidian-r0-identity",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return { status: response.status };

  const parsed = githubMetadata.safeParse(await response.json());
  if (!parsed.success || parsed.data.html_url !== `https://github.com/${parsed.data.full_name}`) {
    return { status: response.status };
  }
  const metadata: RepositoryMetadata = {
    provider: "github",
    repositoryId: String(parsed.data.id),
    name: parsed.data.full_name,
    url: parsed.data.html_url,
    defaultBranch: parsed.data.default_branch,
  };
  return { status: response.status, metadata };
}
