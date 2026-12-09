import { useCallback, useEffect, useState } from "react";
import type { MouseEvent } from "react";
import { plainClick, projectHref } from "../navigation";
import { isDocumentKey, isRevisionId, maxDocumentQueryLength } from "./api";

type DocumentSelection = { key: string | null; revisionId: string | null };

function readDocumentSelection(search: URLSearchParams): DocumentSelection | null {
  const keys = search.getAll("doc");
  const revisions = search.getAll("revision");
  const key = keys[0] ?? null;
  const revisionId = revisions[0] ?? null;
  if (keys.length > 1 || revisions.length > 1 ||
      (key !== null && !isDocumentKey(key)) || (revisionId !== null && !isRevisionId(revisionId))) return null;
  return { key, revisionId: revisionId?.toLowerCase() ?? null };
}

function readFragment() {
  try {
    return decodeURIComponent(location.hash.slice(1));
  } catch {
    return "";
  }
}

function readDocumentLocation() {
  const search = new URLSearchParams(location.search);
  return {
    selection: readDocumentSelection(search),
    fragment: readFragment(),
    query: (search.get("q") ?? "").slice(0, maxDocumentQueryLength).trim(),
  };
}

export function documentHref(
  projectId: string, key: string | null = null, revisionId: string | null = null, fragment?: string,
) {
  const search = new URLSearchParams();
  if (key) search.set("doc", key);
  if (revisionId) search.set("revision", revisionId);
  return `${projectHref(projectId)}${search.size ? `?${search}` : ""}${fragment ? `#${encodeURIComponent(fragment)}` : ""}`;
}

export function projectSearchHref(projectId: string, q: string) {
  return `${projectHref(projectId)}?${new URLSearchParams({ q })}`;
}

export function useDocumentLocation(projectId: string | null) {
  const [route, setRoute] = useState(readDocumentLocation);

  useEffect(() => {
    if (!projectId) return;
    const restoreRoute = () => setRoute(readDocumentLocation());
    window.addEventListener("popstate", restoreRoute);
    return () => window.removeEventListener("popstate", restoreRoute);
  }, [projectId]);

  const goTo = useCallback((href: string) => {
    history.pushState(null, "", href);
    setRoute(readDocumentLocation());
  }, []);

  const navigate = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    if (!plainClick(event)) return;
    const sameLocation = location.href === event.currentTarget.href;
    if (sameLocation && event.currentTarget.hash) return;
    event.preventDefault();
    if (!sameLocation) goTo(event.currentTarget.href);
  }, [goTo]);

  const search = useCallback((value: string) => {
    const q = value.trim();
    if (!projectId || !q || q === route.query) return false;
    goTo(projectSearchHref(projectId, q));
    return true;
  }, [projectId, route.query, goTo]);

  return { ...route, navigate, search };
}
