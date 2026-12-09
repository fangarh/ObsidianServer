import { isRecord, projectApiPath, requestOptions } from "../api";
import type { Endpoint } from "../api";
import { isDocumentKey, isRevisionId } from "../documents/api";

type VersionRef = { promptId: string; versionId: string };
export type SectionPrompts = { system: VersionRef; user: VersionRef | null };
export type Target = { documentKey: string; headingId: string };
export type Binding = SectionPrompts & { id: string; target: Target | null };
export type Version = VersionRef & {
  kind: "system" | "user"; scope: "platform" | "project"; title: string; number: number; active: boolean;
};
export type Section = {
  key: string; title: string; documentKeys: string[]; binding: Binding | null; template: SectionPrompts | null;
};
type Settings = { profileVersion: string | null; versions: Version[]; sections: Section[] };
type Heading = { id: string; text: string; level: number };
type Targets = { revisionId: string; headings: Heading[] };
type Source = { key: string; revisionId: string };
type SourceSnapshot = Source & { markdownSha256: string };
export type GenerationProvenance = SectionPrompts & {
  runId: string; sectionKey: string; headingId: string; baseRevisionId: string;
  profileVersion: string; sources: SourceSnapshot[];
};
export type RunInput = Target & SectionPrompts & {
  runId: string; projectId: string; sectionKey: string; bindingId: string; expectedRevisionId: string;
  sources: Source[]; profileVersion: string;
};
type Run = {
  runId: string; documentKey: string; proposalRevisionId: string | null;
  status: "running" | "proposed" | "failed" | "conflict"; error: string | null;
};

function isVersionRef(value: unknown): value is VersionRef {
  return isRecord(value) && isRevisionId(value.promptId) && isRevisionId(value.versionId);
}
function isPrompts(value: unknown): value is SectionPrompts {
  return isRecord(value) && isVersionRef(value.system) && (value.user === null || isVersionRef(value.user));
}
function isTarget(value: unknown): value is Target {
  return isRecord(value) && isDocumentKey(value.documentKey) && typeof value.headingId === "string";
}
function isBinding(value: unknown): value is Binding {
  return isRecord(value) && isRevisionId(value.id) && (value.target === null || isTarget(value.target)) && isPrompts(value);
}
function isVersion(value: unknown): value is Version {
  return isRecord(value) && (value.kind === "system" || value.kind === "user") &&
    (value.scope === "platform" || value.scope === "project") && typeof value.title === "string" &&
    typeof value.number === "number" && typeof value.active === "boolean" && isVersionRef(value);
}
function isSection(value: unknown): value is Section {
  return isRecord(value) && isDocumentKey(value.key) && typeof value.title === "string" &&
    Array.isArray(value.documentKeys) && value.documentKeys.every(isDocumentKey) &&
    (value.binding === null || isBinding(value.binding)) && (value.template === null || isPrompts(value.template));
}
function isSettings(value: unknown): value is Settings {
  return isRecord(value) && (value.profileVersion === null || typeof value.profileVersion === "string") &&
    Array.isArray(value.versions) && value.versions.every(isVersion) &&
    Array.isArray(value.sections) && value.sections.every(isSection);
}
function isHeading(value: unknown): value is Heading {
  return isRecord(value) && typeof value.id === "string" && typeof value.text === "string" && typeof value.level === "number";
}
function isTargets(value: unknown): value is Targets {
  return isRecord(value) && isRevisionId(value.revisionId) && Array.isArray(value.headings) && value.headings.every(isHeading);
}
function isSourceSnapshot(value: unknown): value is SourceSnapshot {
  return isRecord(value) && isDocumentKey(value.key) && isRevisionId(value.revisionId) &&
    typeof value.markdownSha256 === "string";
}
export function isGenerationProvenance(value: unknown): value is GenerationProvenance {
  return isRecord(value) && isRevisionId(value.runId) && isDocumentKey(value.sectionKey) &&
    typeof value.headingId === "string" && isRevisionId(value.baseRevisionId) &&
    typeof value.profileVersion === "string" && Array.isArray(value.sources) && value.sources.every(isSourceSnapshot) && isPrompts(value);
}
function isRun(value: unknown): value is Run {
  return isRecord(value) && isRevisionId(value.runId) && isDocumentKey(value.documentKey) &&
    (value.proposalRevisionId === null || isRevisionId(value.proposalRevisionId)) &&
    (value.status === "running" || value.status === "proposed" || value.status === "failed" || value.status === "conflict") &&
    (value.error === null || typeof value.error === "string");
}

const generationPath = (projectId?: string) =>
  `${projectId ? projectApiPath(projectId) : "/api/v1/platform"}/section-generation`;
const bindingPath = (projectId: string | undefined, key: string) => `${generationPath(projectId)}/bindings/${encodeURIComponent(key)}`;
export const generationSettings = (projectId?: string): Endpoint<Settings> =>
  ({ url: generationPath(projectId), decode: isSettings });
export const targetHeadings = (id: string, section: string, key: string): Endpoint<Targets> =>
  ({ url: `${bindingPath(id, section)}/targets/${encodeURIComponent(key)}`, decode: isTargets });

function change(url: string, method: "PUT" | "POST", body: object) {
  return fetch(url, { ...requestOptions, method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}
export function saveGenerationBinding(projectId: string | undefined, key: string, expectedBindingId: string | null,
  binding: (SectionPrompts & { target?: Target }) | null) {
  return change(bindingPath(projectId, key), "PUT", { expectedBindingId, binding });
}
export async function runGeneration(input: RunInput) {
  const response = await change(`${generationPath(input.projectId)}/runs`, "POST", input);
  const body: unknown = await response.json();
  return { status: response.status, run: isRun(body) ? body : undefined };
}
export async function generationStatus(projectId: string, runId: string, signal: AbortSignal) {
  const response = await fetch(`${generationPath(projectId)}/runs/${runId}`, { ...requestOptions, signal });
  const body: unknown = await response.json();
  return { status: response.status, run: isRun(body) ? body : undefined };
}
export async function publishGenerated(projectId: string, runId: string, expectedRevisionId: string) {
  const response = await change(`${generationPath(projectId)}/runs/${runId}/publish`, "POST", { expectedRevisionId });
  if (!response.ok) return { status: response.status };
  const body: unknown = await response.json();
  if (!isRecord(body) || !isRevisionId(body.revisionId)) throw new Error("Unexpected publication response");
  return { status: response.status, revisionId: body.revisionId };
}
