import { isRecord, projectApiPath, requestOptions } from "../api";

type Permission = "vault:markdown" | "memory:mcp" | "memory:list" | "memory:read";
export type Manifest = {
  skillId: string; version: string; name: string; description: string; source: string;
  sha256: string; runtime: "local" | "server"; permissions: Permission[]; ciProfile: string | null;
};
export type Installation = {
  id: string; projectId: string; skillId: string; version: string; manifestHash: string;
  state: "pending" | "approved" | "active" | "superseded" | "revoked"; baseId: string | null;
};
type Catalog = { versions: Manifest[]; installations: Installation[]; canManage: boolean };
export type Review = { installation: Installation; manifest: Manifest; added: Permission[]; removed: Permission[] };
type Grant = { id: string; token: string; expiresAt: string };

export const permissionLabels: Record<Permission, string> = {
  "vault:markdown": "Чтение и запись Markdown выбранного vault",
  "memory:mcp": "Общая память проекта через выданные полномочия MCP",
  "memory:list": "Ключи и редакции опубликованных документов проекта",
  "memory:read": "Чтение Markdown одного опубликованного документа",
};
const isString = (value: unknown): value is string => typeof value === "string";
const permissions = (value: unknown): value is Permission[] => Array.isArray(value) &&
  value.every((item) => isString(item) && Object.hasOwn(permissionLabels, item));
const hasStrings = (record: Record<string, unknown>, fields: string[]) => fields.every((field) => isString(record[field]));
const isManifest = (value: unknown): value is Manifest => isRecord(value) &&
  hasStrings(value, ["skillId", "version", "name", "description", "source", "sha256"]) &&
  (value.runtime === "local" || value.runtime === "server") &&
  (value.ciProfile === null || isString(value.ciProfile)) && permissions(value.permissions);
const isInstallation = (value: unknown): value is Installation => isRecord(value) &&
  hasStrings(value, ["id", "projectId", "skillId", "version", "manifestHash"]) &&
  isString(value.state) && ["pending", "approved", "active", "superseded", "revoked"].includes(value.state) &&
  (value.baseId === null || isString(value.baseId));
const isCatalog = (value: unknown): value is Catalog => isRecord(value) && typeof value.canManage === "boolean" &&
  Array.isArray(value.versions) && value.versions.every(isManifest) &&
  Array.isArray(value.installations) && value.installations.every(isInstallation);
const isReview = (value: unknown): value is Review => isRecord(value) && isInstallation(value.installation) &&
  isManifest(value.manifest) && permissions(value.added) && permissions(value.removed);
const isGrant = (value: unknown): value is Grant => isRecord(value) && hasStrings(value, ["id", "token", "expiresAt"]);

const skillPath = (projectId: string) => `${projectApiPath(projectId)}/skills`;
export const catalogEndpoint = (projectId: string) => ({ url: skillPath(projectId), decode: isCatalog });

async function change(projectId: string, suffix: string, method: string, body?: object): Promise<unknown> {
  const response = await fetch(skillPath(projectId) + suffix, {
    ...requestOptions, method, headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(response.status === 409
    ? "Подключение уже изменилось. Откройте проверку версии заново."
    : "Не удалось выполнить действие. Проверьте проект и действующие полномочия.");
  return response.status === 204 ? undefined : response.json();
}

export async function previewVersion(projectId: string, { skillId, version }: Manifest) {
  const review = await change(projectId, "/preview", "POST", { skillId, version });
  if (!isReview(review)) throw new Error("Сервер не вернул сведения для согласования.");
  return review;
}

export async function approveVersion(projectId: string, installation: Installation) {
  const result = await change(projectId, `/installations/${installation.id}/approval`, "PUT",
    { manifestHash: installation.manifestHash });
  if (!isInstallation(result)) throw new Error("Сервер не вернул состояние подключения.");
  return result;
}

export const activateVersion = (projectId: string, id: string) =>
  change(projectId, `/installations/${id}/activation`, "PUT");
export const revokeVersion = (projectId: string, id: string) => change(projectId, `/installations/${id}`, "DELETE");
export async function issueGrant(projectId: string, installationId: string, documentKey: string) {
  const grant = await change(projectId, "/ci-grants", "POST", { installationId, documentKey: documentKey || undefined });
  if (!isGrant(grant)) throw new Error("Сервер не вернул полномочие CI.");
  return grant;
}

export function downloadJson(name: string, value: object) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + "\n"], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
