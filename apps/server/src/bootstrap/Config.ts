import { z } from "zod";
import { readHermesConfig } from "../../../worker/src/analysis/HermesClient.ts";
import type { IdentityConfig } from "../access/Identity.ts";
import { databaseUrl } from "../db/Pool.ts";
import type { GiteaSettings } from "../projects/RepositoryUrls.ts";

export type AppConfig = {
  databaseUrl: string;
  repositoryFixtureFile?: string;
  giteaTokenFile?: string;
  identity: IdentityConfig;
  sourceEvidenceFile?: string;
  gitea?: GiteaSettings;
  mcpTrustedProxyAddress?: string;
  sectionGenerationFixture?: boolean;
  repositoryAnalysisSourcesFile?: string;
  repositoryResearchBudgetBytes?: number;
  hermes?: ReturnType<typeof readHermesConfig>;
};

const settings = z.object({
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  APP_ORIGIN: z.string().min(1),
  OIDC_ISSUER: z.string().min(1),
  OIDC_CLIENT_ID: z.string().min(1),
  OIDC_CLIENT_SECRET: z.string().min(1),
  R1_REPOSITORY_FIXTURE_FILE: z.string().min(1).optional(),
  R1_GITEA_TOKEN_FILE: z.string().min(1).optional(),
  R32_SOURCE_EVIDENCE_FILE: z.string().optional(),
  R32_GITEA_INSTANCE_ID: z.string().optional(),
  R32_GITEA_BASE_URL: z.string().optional(),
  R41_MCP_TRUSTED_PROXY_ADDRESS: z.union([z.ipv4(), z.ipv6()]).optional(),
  R26_GENERATION_FIXTURE: z.literal("enabled").optional(),
  R5_ANALYSIS_SOURCES_FILE: z.string().min(1).optional(),
  R5_RESEARCH_CONTEXT_BYTES: z.coerce.number().int().min(4_000).max(24_000).optional(),
});

export function readConfig(env = process.env) {
  const parsed = settings.safeParse(env);
  if (!parsed.success) {
    const invalid = parsed.error.issues.map(({ path }) => path.join("."));
    throw new Error(`Invalid or missing environment settings: ${invalid.join(", ")}`);
  }
  const value = parsed.data;
  if (!value.R1_REPOSITORY_FIXTURE_FILE && !value.R1_GITEA_TOKEN_FILE) {
    throw new Error("Set R1_REPOSITORY_FIXTURE_FILE or R1_GITEA_TOKEN_FILE");
  }
  const hermes = readHermesConfig(env);
  if (hermes && value.R26_GENERATION_FIXTURE) throw new Error("Choose one section generation executor");
  const appConfig: AppConfig = {
    databaseUrl: databaseUrl(env),
    repositoryFixtureFile: value.R1_REPOSITORY_FIXTURE_FILE,
    giteaTokenFile: value.R1_GITEA_TOKEN_FILE,
    sourceEvidenceFile: value.R32_SOURCE_EVIDENCE_FILE,
    mcpTrustedProxyAddress: value.R41_MCP_TRUSTED_PROXY_ADDRESS,
    sectionGenerationFixture: value.R26_GENERATION_FIXTURE === "enabled",
    repositoryAnalysisSourcesFile: value.R5_ANALYSIS_SOURCES_FILE,
    repositoryResearchBudgetBytes: value.R5_RESEARCH_CONTEXT_BYTES,
    hermes,
    gitea: value.R32_GITEA_INSTANCE_ID === undefined && value.R32_GITEA_BASE_URL === undefined ? undefined : {
      instanceId: value.R32_GITEA_INSTANCE_ID, baseUrl: value.R32_GITEA_BASE_URL,
    },
    identity: {
      appOrigin: value.APP_ORIGIN,
      issuer: value.OIDC_ISSUER,
      clientId: value.OIDC_CLIENT_ID,
      clientSecret: value.OIDC_CLIENT_SECRET,
    },
  };
  return { host: value.HOST, port: value.PORT, appConfig };
}
