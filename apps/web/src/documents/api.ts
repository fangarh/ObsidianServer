import { isRecord, projectApiPath, requestOptions } from "../api";
import type { Endpoint } from "../api";
import type { GenerationProvenance } from "../generation/api";

const kindLabels = {
  overview: "Обзор",
  requirements: "ТЗ",
  architecture: "Архитектура",
  decision: "Решение",
  roadmap: "Роадмап",
  documentation: "Документация",
};

type DocumentKind = keyof typeof kindLabels;

export type PublishedDocument = {
  key: string;
  kind: DocumentKind;
  currentRevisionId: string;
};

type RevisionSummary = {
  id: string;
  previousRevisionId: string | null;
  kind: DocumentKind;
  origin: "manual" | "vault-import" | "repository-analysis";
  state: {
    role: "fact" | "decision" | "proposal";
    verification: "unverified" | "verified" | "stale";
  };
};

export type HistoryEntry = RevisionSummary & { status?: "published" | "proposed"; createdAt?: string };

export type DocumentRevision = RevisionSummary & {
  key: string;
  markdown: string;
  sources: unknown[];
  codeSymbols: unknown[];
  generationProvenance?: GenerationProvenance[];
};

export type DocumentHeading = { id: string; text: string; level: number; line: number; column: number };

type DocumentLink = { href: string; key: string; fragment?: string };
type DocumentReference = { key: string; kind: DocumentKind; revisionId: string; title: string };

export type DocumentNavigation = {
  headings: DocumentHeading[];
  links: DocumentLink[];
  backlinks: DocumentReference[];
};

type SearchResult = DocumentReference & { snippet: string; match: "text" | "identifier" };

export type ProjectSearch = { total: number; results: SearchResult[] };
export const maxDocumentQueryLength = 200;

export function isDocumentKey(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 && /^[a-z0-9]+(?:[./-][a-z0-9]+)*$/.test(value);
}

export function isRevisionId(value: unknown): value is string {
  return typeof value === "string" && (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ||
    /^(?:00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i.test(value)
  );
}

function isKind(value: unknown): value is DocumentKind {
  return typeof value === "string" && Object.hasOwn(kindLabels, value);
}

function isPublishedDocument(value: unknown): value is PublishedDocument {
  return isRecord(value) && isDocumentKey(value.key) && isKind(value.kind) && isRevisionId(value.currentRevisionId);
}

function isRevisionSummary(value: unknown): value is RevisionSummary {
  if (!isRecord(value) || !isRecord(value.state)) return false;
  const { state, origin } = value;
  return isRevisionId(value.id) && (value.previousRevisionId === null || isRevisionId(value.previousRevisionId)) &&
    isKind(value.kind) && (origin === "manual" || origin === "vault-import" || origin === "repository-analysis") &&
    (state.role === "fact" || state.role === "decision" || state.role === "proposal") &&
    (state.verification === "unverified" || state.verification === "verified" || state.verification === "stale");
}

function isDocumentRevision(value: unknown): value is DocumentRevision {
  if (!isRecord(value)) return false;
  const { key, markdown, sources, codeSymbols } = value;
  return isRevisionSummary(value) && isDocumentKey(key) && typeof markdown === "string" &&
    Array.isArray(sources) && Array.isArray(codeSymbols);
}

function isDocumentList(value: unknown): value is PublishedDocument[] {
  return Array.isArray(value) && value.every(isPublishedDocument);
}

function isHistoryEntry(value: unknown): value is HistoryEntry {
  if (!isRecord(value)) return false;
  const { status, createdAt } = value;
  return isRevisionSummary(value) && (status === undefined || status === "published" || status === "proposed") &&
    (createdAt === undefined || (typeof createdAt === "string" && Number.isFinite(Date.parse(createdAt))));
}

function isDocumentHistory(value: unknown): value is HistoryEntry[] {
  return Array.isArray(value) && value.every(isHistoryEntry);
}

function isIntegerAtLeast(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function isHeading(value: unknown): value is DocumentHeading {
  return isRecord(value) && typeof value.id === "string" && value.id.length > 0 && typeof value.text === "string" &&
    isIntegerAtLeast(value.level, 1) && value.level <= 6 && isIntegerAtLeast(value.line, 1) && isIntegerAtLeast(value.column, 1);
}

function isLink(value: unknown): value is DocumentLink {
  return isRecord(value) && typeof value.href === "string" && isDocumentKey(value.key) &&
    (value.fragment === undefined || typeof value.fragment === "string");
}

function isReference(value: unknown): value is DocumentReference {
  return isRecord(value) && isDocumentKey(value.key) && isKind(value.kind) &&
    isRevisionId(value.revisionId) && typeof value.title === "string";
}

function isNavigation(value: unknown): value is DocumentNavigation {
  return isRecord(value) && Array.isArray(value.headings) && value.headings.every(isHeading) &&
    Array.isArray(value.links) && value.links.every(isLink) &&
    Array.isArray(value.backlinks) && value.backlinks.every(isReference);
}

function isSearchResult(value: unknown): value is SearchResult {
  return isRecord(value) && typeof value.snippet === "string" && (value.match === "text" || value.match === "identifier") &&
    isReference(value);
}

function isProjectSearch(value: unknown): value is ProjectSearch {
  return isRecord(value) && isIntegerAtLeast(value.total, 0) &&
    Array.isArray(value.results) && value.results.every(isSearchResult);
}

const documentsPath = (projectId: string) => `${projectApiPath(projectId)}/documents`;
export const documentPath = (projectId: string, key: string) => `${documentsPath(projectId)}/${encodeURIComponent(key)}`;

export function documentListEndpoint(projectId: string): Endpoint<PublishedDocument[]> {
  return { url: documentsPath(projectId), decode: isDocumentList };
}

export function documentEndpoint(projectId: string, key: string, revision: string | null): Endpoint<DocumentRevision> {
  const search = revision ? `?${new URLSearchParams({ revisionId: revision })}` : "";
  return { url: `${documentPath(projectId, key)}${search}`, decode: isDocumentRevision };
}

export function documentHistoryEndpoint(projectId: string, key: string): Endpoint<HistoryEntry[]> {
  return { url: `${documentPath(projectId, key)}/history`, decode: isDocumentHistory };
}

export async function saveMarkdownProposal(projectId: string, base: DocumentRevision, markdown: string, authorUserId: string) {
  const response = await fetch(`${documentPath(projectId, base.key)}/proposals`, {
    ...requestOptions, method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      expectedRevisionId: base.id, kind: base.kind, origin: "manual", state: { role: "proposal", verification: "unverified" },
      markdown, sources: base.sources, codeSymbols: base.codeSymbols.filter(isRecord)
        .map(({ symbol, source }) => ({ symbol, source, verification: { status: "unverified" } })),
      authorUserId,
    }),
  });
  if (!response.ok) return { status: response.status };
  const body: unknown = await response.json();
  if (!isRecord(body) || !isDocumentRevision(body.revision) || body.revision.key !== base.key) {
    throw new Error("Unexpected proposal response");
  }
  return { status: response.status, revisionId: body.revision.id };
}

export function documentNavigationEndpoint(projectId: string, key: string, revisionId: string): Endpoint<DocumentNavigation> {
  return { url: `${documentPath(projectId, key)}/navigation?${new URLSearchParams({ revisionId })}`, decode: isNavigation };
}

export function projectSearchEndpoint(projectId: string, q: string): Endpoint<ProjectSearch> {
  return { url: `${projectApiPath(projectId)}/search?${new URLSearchParams({ q })}`, decode: isProjectSearch };
}

export function documentTitle({ key, kind }: Pick<PublishedDocument, "key" | "kind">): string {
  if (kind === "documentation") {
    if (key === "documentation/workflows") return "Сценарии и бизнес-правила";
    if (key === "documentation/integrations") return "Интерфейсы и интеграции";
  }
  const label = kindLabels[kind];
  if (key === kind || (kind === "decision" && key === "decisions")) return kind === "decision" ? "Решения" : label;

  const topic = key.startsWith(`${kind}/`) ? key.slice(kind.length + 1) : key;
  const name = topic[0].toLocaleUpperCase("ru") + topic.slice(1).replaceAll("-", " ");
  return `${label} · ${name.replaceAll("/", " / ")}`;
}
