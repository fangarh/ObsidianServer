import { isProjectId, isRecord, projectApiPath, requestOptions } from "../api";
import type { Endpoint } from "../api";

export type Kind = "system" | "user";
export type PromptPermissions = { canManage: boolean; canPrepare: boolean; canApply: boolean };
export type Prompt = {
  id: string; kind: Kind; title: string; stateVersion: number; activeVersionId: string | null; purpose?: string | null;
};
type VersionInfo = { id: string; number: number; authorUserId: string | null; createdAt: string };
type Version = VersionInfo & { text: string };
type Activation = { stateVersion: number; versionId: string; previousVersionId: string | null; actorUserId: string | null; recordedAt: string };
type History = Prompt & { versions: VersionInfo[]; activations: Activation[] };
type Preparer = { userId: string };
type Assignment = { id: string; projectId: string; projectName: string; grantedAt: string; revokedAt: string | null };
type AvailableVersion = { promptId: string; versionId: string; kind: Kind; title: string; number: number };
type Receipt = { id: string; versionId: string };
export type Change = { url: string; method: "POST" | "PUT" | "DELETE"; body?: Record<string, string | number> };

const isId = (value: unknown) => typeof value === "string" && isProjectId(value);
const isDate = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
const isKind = (value: unknown) => value === "system" || value === "user";
const isNumber = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value > 0;
const isPrompt = (value: unknown): value is Prompt => isRecord(value) && isId(value.id) && isKind(value.kind) &&
  typeof value.title === "string" && isNumber(value.stateVersion) && (value.activeVersionId === null || isId(value.activeVersionId)) &&
  (value.purpose == null || typeof value.purpose === "string");
const isVersionInfo = (value: unknown): value is VersionInfo => isRecord(value) && isId(value.id) && isNumber(value.number) &&
  (value.authorUserId === null || isId(value.authorUserId)) && isDate(value.createdAt);
const isVersion = (value: unknown): value is Version => isRecord(value) && typeof value.text === "string" && isVersionInfo(value);
const isActivation = (value: unknown): value is Activation => isRecord(value) && isNumber(value.stateVersion) && isId(value.versionId) &&
  (value.previousVersionId === null || isId(value.previousVersionId)) &&
  (value.actorUserId === null || isId(value.actorUserId)) && isDate(value.recordedAt);
const isHistory = (value: unknown): value is History => isRecord(value) && Array.isArray(value.versions) &&
  value.versions.every(isVersionInfo) && Array.isArray(value.activations) && value.activations.every(isActivation) && isPrompt(value);
const isPermissions = (value: unknown): value is PromptPermissions => isRecord(value) && typeof value.canManage === "boolean" &&
  typeof value.canPrepare === "boolean" && typeof value.canApply === "boolean";
const isPreparer = (value: unknown): value is Preparer => isRecord(value) && isId(value.userId);
const isAssignment = (value: unknown): value is Assignment => isRecord(value) && isId(value.id) && isId(value.projectId) &&
  typeof value.projectName === "string" && isDate(value.grantedAt) && (value.revokedAt === null || isDate(value.revokedAt));
const isAvailable = (value: unknown): value is AvailableVersion => isRecord(value) && isId(value.promptId) && isId(value.versionId) &&
  isKind(value.kind) && typeof value.title === "string" && isNumber(value.number);
const isReceipt = (value: unknown): value is Receipt => isRecord(value) && isId(value.id) && isId(value.versionId);
const isList = (value: unknown): value is Prompt[] => Array.isArray(value) && value.every(isPrompt);
const isPreparers = (value: unknown): value is Preparer[] => Array.isArray(value) && value.every(isPreparer);
const isAssignments = (value: unknown): value is Assignment[] => Array.isArray(value) && value.every(isAssignment);
const isAvailableList = (value: unknown): value is AvailableVersion[] => Array.isArray(value) && value.every(isAvailable);

export const promptPath = (projectId?: string) => projectId ? `${projectApiPath(projectId)}/prompts` : "/api/v1/platform/prompts";
export const promptPermissions = (path: string): Endpoint<PromptPermissions> => ({ url: `${path}/permissions`, decode: isPermissions });
export const promptList = (path: string): Endpoint<Prompt[]> => ({ url: path, decode: isList });
export const promptHistory = (path: string, id: string): Endpoint<History> => ({ url: `${path}/${id}`, decode: isHistory });
export const promptVersion = (path: string, id: string, versionId: string): Endpoint<Version> =>
  ({ url: `${path}/${id}/versions/${versionId}`, decode: isVersion });
export const preparerList = (path: string): Endpoint<Preparer[]> => ({ url: `${path}/preparers`, decode: isPreparers });
export const versionAssignments = (path: string, id: string, versionId: string): Endpoint<Assignment[]> =>
  ({ url: `${path}/${id}/versions/${versionId}/projects`, decode: isAssignments });
export const availablePlatformPrompts = (path: string): Endpoint<AvailableVersion[]> =>
  ({ url: `${path}/available-platform`, decode: isAvailableList });
export const applicationVersion = (path: string, id: string, versionId: string): Endpoint<Version> =>
  ({ url: `${path}/application/${id}/versions/${versionId}`, decode: isVersion });

export async function changePrompt({ url, method, body }: Change) {
  const response = await fetch(url, {
    ...requestOptions, method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status !== 201) return { status: response.status };
  const receipt: unknown = await response.json();
  if (!isReceipt(receipt)) throw new Error("Unexpected prompt response");
  return { status: response.status, receipt };
}
