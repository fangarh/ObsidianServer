import { isRecord, projectApiPath, requestOptions } from "../api";
import type { Endpoint } from "../api";
import { isDocumentKey } from "../documents/api";

type ProjectSection = { key: string; title: string; archived: boolean; documentKeys: string[] };
type ProjectSections = { canManage: boolean; sections: ProjectSection[] };

function isSection(value: unknown): value is ProjectSection {
  return isRecord(value) && isDocumentKey(value.key) && typeof value.title === "string" &&
    typeof value.archived === "boolean" && Array.isArray(value.documentKeys) && value.documentKeys.every(isDocumentKey);
}

function isSections(value: unknown): value is ProjectSections {
  return isRecord(value) && typeof value.canManage === "boolean" &&
    Array.isArray(value.sections) && value.sections.every(isSection);
}

const sectionsPath = (projectId: string) => `${projectApiPath(projectId)}/sections`;

export function sectionsEndpoint(projectId: string): Endpoint<ProjectSections> {
  return { url: sectionsPath(projectId), decode: isSections };
}

function change(projectId: string, method: "POST" | "PATCH" | "PUT", path: string, body?: unknown) {
  return fetch(`${sectionsPath(projectId)}${path}`, {
    ...requestOptions, method, headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export const sectionChanges = {
  create: (projectId: string, title: string) => change(projectId, "POST", "", { title }),
  rename: (projectId: string, key: string, title: string) => change(projectId, "PATCH", `/${encodeURIComponent(key)}`, { title }),
  order: (projectId: string, keys: string[]) => change(projectId, "PUT", "/order", { keys }),
  bind: (projectId: string, documentKey: string, sectionKey: string | null) =>
    change(projectId, "PUT", `/bindings/${encodeURIComponent(documentKey)}`, { sectionKey }),
  archive: (projectId: string, key: string) => change(projectId, "POST", `/${encodeURIComponent(key)}/archive`),
};
