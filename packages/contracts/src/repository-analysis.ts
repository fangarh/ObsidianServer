import { z } from "zod";
import { CommitSha, DocumentKey, ProjectId, RepositoryIdentity, RevisionId } from "./ids.ts";
import { DocumentKind } from "./knowledge.ts";

const text = (max: number) => z.string().min(1).max(max)
  .refine((value) => value.isWellFormed() && !value.includes("\0") && value.trim().length > 0);
const identifier = z.string().regex(/^[A-Za-z0-9._-]{1,120}$/u);
export const ProfileVersion = identifier;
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

export type AnalysisInput = {
  projectId: RegistrationRequest["projectId"];
  commitSha: RegistrationRequest["commitSha"];
  profileVersion: RegistrationRequest["profileVersion"];
  mode: RegistrationRequest["mode"];
  files: { path: string; category: "documentation" | "source" | "test" | "contract"; text: string }[];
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
  targets: z.array(z.strictObject({ key: DocumentKey, kind: DocumentKind, publish: z.boolean().default(false) }))
    .min(1).max(16).refine((targets) => new Set(targets.map(({ key }) => key)).size === targets.length),
});

export function evidenceMarkdown(candidate: Pick<AnalysisCandidate, "evidence">): string {
  return "# Repository evidence\n\n" + candidate.evidence.map(({ quote }) =>
    quote.split("\n").map((line) => `> ${line}`).join("\n")).join("\n\n");
}
