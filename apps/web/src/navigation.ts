import type { MouseEvent } from "react";
import { isProjectId } from "./api";

export const catalogHref = "/";
export const maxQueryLength = 512;

export function readProjectId(path: string): string | null {
  const segment = /^\/projects\/([^/]+)$/.exec(path)?.[1];
  return segment && isProjectId(segment) ? segment.toLowerCase() : null;
}

export const projectHref = (id: string) => `/projects/${id}`;
export const platformAccessHref = "/?access=platform";
export const projectAccessHref = (id: string) => `${projectHref(id)}?access=project`;
export const platformPromptsHref = "/?prompts=platform";
export const projectPromptsHref = (id: string) => `${projectHref(id)}?prompts=project`;
export const projectSkillsHref = (id: string) => `${projectHref(id)}?skills=project`;

export function readCatalogQuery() {
  return (new URLSearchParams(location.search).get("q") ?? "").slice(0, maxQueryLength);
}

export function updateCatalogUrl(query: string) {
  const url = new URL(location.href);
  if (query) url.searchParams.set("q", query);
  else url.searchParams.delete("q");
  history.replaceState(history.state, "", url);
}

export function plainClick(event: MouseEvent<HTMLAnchorElement>) {
  return !event.defaultPrevented && event.button === 0 &&
    !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
}
