import { z } from "zod";
import { CommitSha, DocumentKey, ProjectId, RepositoryIdentity, RevisionId } from "./ids.ts";
import { DocumentKind } from "./knowledge.ts";
import type { PromptVersionId } from "./prompts.ts";

export { legacyRepositoryPrompt, repositoryBootstrapPrompt, repositoryRefreshPrompt } from "./repository-analysis-prompts.ts";

const text = (max: number) => z.string().min(1).max(max)
  .refine((value) => value.isWellFormed() && !value.includes("\0") && value.trim().length > 0);
const identifier = z.string().regex(/^[A-Za-z0-9._-]{1,120}$/u);
export const ProfileVersion = identifier;
export const hermesRepositoryResearchProfile = "hermes-repository.v2";

const documentationProfiles = {
  "hermes-documentation-workflows.v1": {
    purpose: "documentation-workflows",
    key: DocumentKey.parse("documentation/workflows"),
    title: "Сценарии и бизнес-правила",
    queries: ["workflow state transition rules policy authorization", "handler worker service queue state", "scenario business rules tests"],
  },
  "hermes-documentation-integrations.v1": {
    purpose: "documentation-integrations",
    key: DocumentKey.parse("documentation/integrations"),
    title: "Интерфейсы и интеграции",
    queries: ["controller route endpoint API contract", "integration client queue event consumer", "registration dependency configuration tests"],
  },
  "hermes-documentation-workflows.v2": {
    purpose: "documentation-workflows-steps",
    key: DocumentKey.parse("documentation/workflows"),
    title: "Сценарии и бизнес-правила",
    queries: ["workflow state transition rules policy authorization", "handler worker service queue state", "scenario business rules tests"],
    checkpointed: true,
  },
  "hermes-documentation-integrations.v2": {
    purpose: "documentation-integrations-steps",
    key: DocumentKey.parse("documentation/integrations"),
    title: "Интерфейсы и интеграции",
    queries: ["controller route endpoint API contract", "integration client queue event consumer", "registration dependency configuration tests"],
    checkpointed: true,
  },
} as const;

export const documentationProfileVersions = Object.keys(documentationProfiles);

export function documentationProfile(profileVersion: string) {
  return Object.hasOwn(documentationProfiles, profileVersion)
    ? documentationProfiles[profileVersion as keyof typeof documentationProfiles] : undefined;
}

export function usesRepositoryResearch(profileVersion: string) {
  return profileVersion === hermesRepositoryResearchProfile || documentationProfile(profileVersion) !== undefined;
}

export function usesDocumentationCheckpoints(profileVersion: string) {
  const page = documentationProfile(profileVersion);
  return page !== undefined && "checkpointed" in page;
}

export const AnalysisMode = z.enum(["bootstrap", "refresh"]);
export const SourcePath = z.string().min(1).max(400)
  .refine((path) => path.isWellFormed() && !/[\\:\p{Cc}]/u.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== ".."));
export const RepositoryRef = z.string().regex(/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u)
  .refine((ref) => !ref.includes("..") && ref.split("/").every((part) =>
    part !== "" && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock")));
export const RunUrl = z.url({ protocol: /^https?$/u }).max(500)
  .refine((raw) => {
    const url = new URL(raw);
    return !url.username && !url.password && !url.search && !url.hash && raw === url.href;
  });
export const RegistrationRequest = z.strictObject({
  projectId: ProjectId, repository: RepositoryIdentity, ref: RepositoryRef,
  commitSha: CommitSha, mode: AnalysisMode, profileVersion: ProfileVersion,
  job: identifier, externalId: z.string().regex(/^[1-9][0-9]{0,19}$/u), logUrl: RunUrl,
});
export type RegistrationRequest = z.infer<typeof RegistrationRequest>;

const Evidence = z.strictObject({
  path: SourcePath,
  commitSha: CommitSha.optional(),
  start: z.int().positive(),
  end: z.int().positive(),
  quote: text(4_000),
}).refine(({ start, end }) => end >= start && end - start < 100);
export const AnalysisCandidate = z.strictObject({
  key: DocumentKey,
  kind: DocumentKind,
  expectedRevisionId: RevisionId.nullable(),
  purpose: z.enum(["fact", "proposal", "canonical-transfer", "ambiguous-merge"]),
  markdown: text(60_000),
  evidence: z.array(Evidence).max(12),
});
export type AnalysisCandidate = z.infer<typeof AnalysisCandidate>;
export const AnalysisOutput = z.strictObject({
  commitSha: CommitSha,
  profileVersion: ProfileVersion,
  candidates: z.array(AnalysisCandidate).max(16)
    .refine((items) => new Set(items.map(({ key }) => key)).size === items.length),
});
export type AnalysisOutput = z.infer<typeof AnalysisOutput>;
const hermesReceipt = z.strictObject({
  callId: z.uuid(),
  completionId: z.string().regex(/^chatcmpl-[a-zA-Z0-9_-]{1,80}$/u).optional(),
}).optional();
export const AnalysisCompletion = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("analyzed"), output: AnalysisOutput, hermes: hermesReceipt }),
  z.strictObject({ status: z.literal("failed"), hermes: hermesReceipt,
    reason: z.enum(["analysis_failed", "invalid_analysis_output", "analysis_timeout"]) }),
]);
export type AnalysisCompletion = z.infer<typeof AnalysisCompletion>;

export type AnalysisSourceFile = {
  path: string;
  category: "documentation" | "source" | "test" | "contract";
  text: string;
};

export type ResearchChange = { path: string; side: "base" | "head"; line: number; text: string };

export type ResearchContext = {
  fragments: (Pick<AnalysisSourceFile, "path" | "category"> & { startLine: number; lines: string[] })[];
  comparisons: { key: DocumentKey; baseSha: CommitSha; changes: ResearchChange[]; limited: boolean }[];
  limited: boolean;
};

export type DocumentationStepInput = {
  title: string;
  goal: "behavior" | "dependencies" | "change";
  focus?: string[];
  passages: { path: string; startLine: number; lines: string[]; commitSha?: CommitSha }[];
  limited: boolean;
};

export type AnalysisInput = {
  projectId: RegistrationRequest["projectId"];
  commitSha: RegistrationRequest["commitSha"];
  profileVersion: RegistrationRequest["profileVersion"];
  mode: RegistrationRequest["mode"];
  files: AnalysisSourceFile[];
  prompt?: { versionId: PromptVersionId; text: string };
  research?: ResearchContext;
  documentationStep?: DocumentationStepInput;
  targets: {
    key: DocumentKey;
    kind: z.infer<typeof DocumentKind>;
    expectedRevisionId: z.infer<typeof RevisionId> | null;
    changedPaths: string[];
    removedPaths: string[];
  }[];
};

export const RegistrationScope = z.strictObject({
  job: identifier, logBase: RunUrl.refine((value) => value.endsWith("/")),
  modes: z.array(z.enum(["bootstrap", "refresh", "pr-review"])).min(1).max(2)
    .refine((modes) => !modes.includes("pr-review") || modes.length === 1), ref: RepositoryRef,
});
export const WorkerScope = z.strictObject({
  targets: z.array(z.strictObject({ key: DocumentKey, kind: DocumentKind, publish: z.boolean().default(false),
    researchHints: z.array(text(400)).max(12).optional(),
  }))
    .min(1).max(16).refine((targets) => new Set(targets.map(({ key }) => key)).size === targets.length),
});

export function evidenceMarkdown(candidate: Pick<AnalysisCandidate, "evidence">): string {
  return "# Repository evidence\n\n" + candidate.evidence.map(({ quote }) =>
    quote.split("\n").map((line) => `> ${line}`).join("\n")).join("\n\n");
}
