import { useEffect, useState } from "react";

export type Session = { userId: string; platformAdmin: boolean };

export type ProjectSummary = {
  id: string;
  name: string;
  description: string;
  status: string;
};

export type Project = ProjectSummary & { repository: { name: string; url: string } };

export type Resource<T> =
  | { state: "loading" }
  | { state: "ready"; data: T }
  | { state: "error"; status: number };

export type Endpoint<T> = { url: string; decode: (body: unknown) => body is T };

export const isProjectId = (value: string) =>
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSession(value: unknown): value is Session {
  return isRecord(value) && typeof value.userId === "string" && typeof value.platformAdmin === "boolean";
}

function isSummary(value: unknown): value is ProjectSummary {
  return isRecord(value) && typeof value.id === "string" && isProjectId(value.id) &&
    typeof value.name === "string" && typeof value.description === "string" && typeof value.status === "string";
}

function isProject(value: unknown): value is Project {
  if (!isRecord(value) || !isRecord(value.repository)) return false;
  const { repository } = value;
  return isSummary(value) && typeof repository.name === "string" &&
    typeof repository.url === "string" && URL.parse(repository.url)?.protocol === "https:";
}

function isProjectList(value: unknown): value is ProjectSummary[] {
  return Array.isArray(value) && value.every(isSummary);
}

const projectsPath = "/api/v1/projects";
export const projectApiPath = (id: string) => `${projectsPath}/${id}`;
export const sessionEndpoint: Endpoint<Session> = { url: "/api/v1/session", decode: isSession };

export function projectListEndpoint(query: string): Endpoint<ProjectSummary[]> {
  const search = query.trim();
  const url = search ? `${projectsPath}?${new URLSearchParams({ q: search })}` : projectsPath;
  return { url, decode: isProjectList };
}

export function projectEndpoint(id: string): Endpoint<Project> {
  return { url: projectApiPath(id), decode: isProject };
}

export const requestOptions = { cache: "no-store", credentials: "same-origin", mode: "same-origin" } as const;
const loading = { state: "loading" } as const;

type ApiResource<T> = Resource<T> & { checkedRevision?: number };

export function useApiResource<T>(endpoint: Endpoint<T> | null, revision: number, delay = 0, fetchEnabled = true): ApiResource<T> {
  const url = endpoint?.url;
  const decode = endpoint?.decode;
  const [result, setResult] = useState<{ url: string; resource: ApiResource<T> }>();

  useEffect(() => {
    if (!url || !decode || !fetchEnabled) return;
    const requestUrl = url;
    const decodeResponse = decode;
    const controller = new AbortController();

    function publish(resource: Resource<T>) {
      if (!controller.signal.aborted) setResult({ url: requestUrl, resource: { ...resource, checkedRevision: revision } });
    }

    async function load() {
      try {
        const response = await fetch(requestUrl, {
          ...requestOptions,
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!response.ok) {
          publish({ state: "error", status: response.status });
          return;
        }
        const body: unknown = await response.json();
        if (!decodeResponse(body)) throw new Error("Unexpected API response");
        publish({ state: "ready", data: body });
      } catch {
        publish({ state: "error", status: 0 });
      }
    }

    const timer = window.setTimeout(load, delay);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [url, decode, revision, delay, fetchEnabled]);

  if (!result || result.url !== url) return loading;
  if (result.resource.state === "error" && result.resource.checkedRevision !== revision && result.resource.status !== 401) return loading;
  return result.resource;
}

export async function logout() {
  const response = await fetch("/auth/logout", { ...requestOptions, method: "POST" });
  if (!response.ok && response.status !== 401) throw new Error("Sign-out failed");
}
