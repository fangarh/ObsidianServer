import { isProjectId, isRecord } from "../api";
import type { Endpoint } from "../api";
import { documentPath, isDocumentKey, isRevisionId } from "../documents/api";

type Target = {
  repository: { provider: "github" | "gitlab" | "gitea"; repositoryId: string };
  commitSha: string;
  path: string;
};

type VerifiedLink = { checkedAt: string; openPath: string } & (
  { status: "declaration"; target: Target & { lines: { start: number; end: number } } } |
  { status: "file"; target: Target; reason: "ambiguous" | "no-match" }
);

export type CodeLink = { symbol: string } & (
  VerifiedLink | { status: "unverified" } | { status: "stale"; previous: { revisionId: string; commitSha: string } }
);

type DocumentIdentity = { projectId: string; key: string; revisionId: string };
export type CodeLinks = DocumentIdentity & { links: CodeLink[] };

const codeSymbolPrefix = "code-symbol:";
const validSymbol = (value: string) => value.length <= 300 && Boolean(value.trim()) && !/[\p{Cc}\uD800-\uDFFF]/u.test(value);
const isCommit = (value: unknown) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const isLine = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function decodeMarkdownSymbol(href: string) {
  if (!href.startsWith(codeSymbolPrefix)) return undefined;
  const encoded = href.slice(codeSymbolPrefix.length);
  if (encoded.length > 2700 || !/^(?:[A-Za-z0-9._~-]|%[A-Fa-f0-9]{2})+$/.test(encoded)) return undefined;
  try {
    const symbol = decodeURIComponent(encoded);
    if (validSymbol(symbol)) return symbol;
  } catch {
    // Malformed UTF-8 is ordinary link text.
  }
}

function isTarget(value: unknown): value is Target {
  if (!isRecord(value) || !isRecord(value.repository)) return false;
  const { provider, repositoryId } = value.repository;
  return (provider === "github" || provider === "gitlab" || provider === "gitea") &&
    typeof repositoryId === "string" && repositoryId.length > 0 && isCommit(value.commitSha) &&
    typeof value.path === "string" && Boolean(value.path.trim()) && !/[\\:\p{Cc}\uD800-\uDFFF]/u.test(value.path) &&
    value.path.split("/").every((part) => part && part !== "." && part !== "..");
}

function isOpenPath(value: unknown, { projectId, key, revisionId }: DocumentIdentity, symbol: string) {
  const prefix = `${documentPath(projectId, key)}/code-links/open?revisionId=${revisionId}&symbol=`;
  if (typeof value !== "string" || !value.startsWith(prefix)) return false;
  const encoded = value.slice(prefix.length);
  if (encoded.length > 2700 || !/^(?:[A-Za-z0-9._~+!*'()-]|%[A-Fa-f0-9]{2})+$/.test(encoded)) return false;
  try {
    return decodeURIComponent(encoded.replaceAll("+", " ")) === symbol;
  } catch {
    return false;
  }
}

function isCodeLink(value: unknown, document: DocumentIdentity): value is CodeLink {
  if (!isRecord(value) || typeof value.symbol !== "string" || !validSymbol(value.symbol)) return false;
  if (value.status === "unverified") return true;
  if (value.status === "stale") {
    const { previous } = value;
    return isRecord(previous) && isRevisionId(previous.revisionId) &&
      previous.revisionId.toLowerCase() !== document.revisionId.toLowerCase() && isCommit(previous.commitSha);
  }
  if ((value.status !== "declaration" && value.status !== "file") || !isTarget(value.target) ||
    typeof value.checkedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value.checkedAt) ||
    !Number.isFinite(Date.parse(value.checkedAt)) || !isOpenPath(value.openPath, document, value.symbol)) return false;
  if (value.status === "file") return value.reason === "ambiguous" || value.reason === "no-match";
  const lines = (value.target as Target & { lines?: unknown }).lines;
  return isRecord(lines) && isLine(lines.start) && isLine(lines.end) && lines.end >= lines.start;
}

function isCodeLinks(value: unknown): value is CodeLinks {
  if (!isRecord(value) || typeof value.projectId !== "string" || !isProjectId(value.projectId) || !isDocumentKey(value.key) ||
    !isRevisionId(value.revisionId) || !Array.isArray(value.links)) return false;
  const { projectId, key, revisionId, links } = value;
  const address = { projectId, key, revisionId };
  const symbols = new Set<string>();
  for (const link of links) {
    if (!isCodeLink(link, address) || symbols.has(link.symbol)) return false;
    symbols.add(link.symbol);
  }
  return true;
}

export function codeLinksEndpoint(projectId: string, key: string, revisionId: string): Endpoint<CodeLinks> {
  return { url: `${documentPath(projectId, key)}/code-links?${new URLSearchParams({ revisionId })}`, decode: isCodeLinks };
}
