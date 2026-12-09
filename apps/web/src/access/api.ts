import { isProjectId, isRecord, projectApiPath, requestOptions } from "../api";
import type { Endpoint } from "../api";

export type MemberRole = "reader" | "commenter";
type ProjectRole = MemberRole | "maintainer";
export type Member = { userId: string; role: ProjectRole };
export type MembershipEvent = {
  id: string;
  userId: string;
  actorUserId: string;
  previousRole: ProjectRole | null;
  role: ProjectRole | null;
  recordedAt: string;
};
type MemberSettings = { members: Member[]; history: MembershipEvent[] };
type MaintainerAssignment = { projectId: string; projectName: string; maintainerUserId: string | null };
type Permissions = { canManageMembers: boolean };
type AccessChange = { url: string; method: "POST" | "PUT" | "DELETE"; body?: Record<string, string> };

const isId = (value: unknown): value is string => typeof value === "string" && isProjectId(value);
const isRole = (value: unknown): value is ProjectRole =>
  value === "reader" || value === "commenter" || value === "maintainer";
const isOptionalRole = (value: unknown) => value === null || isRole(value);
const isMember = (value: unknown): value is Member =>
  isRecord(value) && isId(value.userId) && isRole(value.role);
const isEvent = (value: unknown): value is MembershipEvent =>
  isRecord(value) && typeof value.id === "string" && isId(value.userId) && isId(value.actorUserId) &&
  isOptionalRole(value.previousRole) && isOptionalRole(value.role) &&
  typeof value.recordedAt === "string" && Number.isFinite(Date.parse(value.recordedAt));
const isHistory = (value: unknown): value is MembershipEvent[] => Array.isArray(value) && value.every(isEvent);
const isSettings = (value: unknown): value is MemberSettings =>
  isRecord(value) && Array.isArray(value.members) && value.members.every(isMember) && isHistory(value.history);
const isPermissions = (value: unknown): value is Permissions =>
  isRecord(value) && typeof value.canManageMembers === "boolean";
const isAssignment = (value: unknown): value is MaintainerAssignment =>
  isRecord(value) && isId(value.projectId) && typeof value.projectName === "string" &&
  (value.maintainerUserId === null || isId(value.maintainerUserId));
const isAssignments = (value: unknown): value is MaintainerAssignment[] => Array.isArray(value) && value.every(isAssignment);

const platformPath = "/api/v1/platform/projects";
const membersPath = (id: string) => `${projectApiPath(id)}/members`;
const maintainerPath = (id: string) => `${platformPath}/${id}/maintainer`;

export const permissionsEndpoint = (id: string): Endpoint<Permissions> =>
  ({ url: `${projectApiPath(id)}/permissions`, decode: isPermissions });
export const membersEndpoint = (id: string): Endpoint<MemberSettings> => ({ url: membersPath(id), decode: isSettings });
export const assignmentsEndpoint: Endpoint<MaintainerAssignment[]> = { url: platformPath, decode: isAssignments };
export const maintainerHistoryEndpoint = (id: string): Endpoint<MembershipEvent[]> =>
  ({ url: `${maintainerPath(id)}/history`, decode: isHistory });

export function changeMember(id: string, userId: string, role: MemberRole | null): AccessChange {
  const url = `${membersPath(id)}/${encodeURIComponent(userId)}`;
  return role === null ? { url, method: "DELETE" } : { url, method: "PUT", body: { role } };
}

export function changeMaintainer(id: string, expectedMaintainerUserId: string, maintainerUserId: string): AccessChange {
  return { url: maintainerPath(id), method: "PUT", body: { expectedMaintainerUserId, maintainerUserId } };
}

export function registerWithMaintainer(provider: string, locator: string, maintainerUserId: string): AccessChange {
  return { url: "/api/v1/projects", method: "POST", body: { provider, locator, maintainerUserId } };
}

export async function saveAccessChange({ url, method, body }: AccessChange): Promise<Response> {
  return fetch(url, {
    ...requestOptions, method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
}
