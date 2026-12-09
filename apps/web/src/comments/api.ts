import { isProjectId, isRecord, requestOptions } from "../api";
import type { Endpoint } from "../api";
import { documentPath, isDocumentKey, isRevisionId } from "../documents/api";
import type { HistoryEntry } from "../documents/api";

export const maxCommentLength = 4000;
export const maxQuoteLength = 2000;

export type CommentSection = { id: string; quote: string };
type CommentAddress = { projectId: string; key: string };
export type CommentOrigin = CommentAddress & { revisionId: string; section?: CommentSection };

type CommentEvent = { version: number; actorUserId: string; createdAt: string } & (
  | { action: "resolved"; resolvedInRevisionId: string }
  | { action: "reopened" }
);

export type DocumentComment = {
  id: string;
  anchor: CommentOrigin;
  authorUserId: string;
  body: string;
  version: number;
  createdAt: string;
  history: CommentEvent[];
} & ({ status: "open" } | { status: "resolved"; resolvedInRevisionId: string });

export type CommentList = { comments: DocumentComment[]; permissions: { canCreate: boolean; canResolve: boolean } };

function version(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function date(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isCommentEvent(value: unknown): value is CommentEvent {
  return isRecord(value) && version(value.version) && isRevisionId(value.actorUserId) && date(value.createdAt) &&
    (value.action === "reopened" || (value.action === "resolved" && isRevisionId(value.resolvedInRevisionId)));
}

function isOrigin(value: unknown): value is CommentOrigin {
  return isRecord(value) && typeof value.projectId === "string" && isProjectId(value.projectId) &&
    isDocumentKey(value.key) && isRevisionId(value.revisionId) && (value.section === undefined || (
      isRecord(value.section) && typeof value.section.id === "string" && Boolean(value.section.id) &&
      typeof value.section.quote === "string"
    ));
}

function isDocumentComment(value: unknown): value is DocumentComment {
  return isRecord(value) && isRevisionId(value.id) && isOrigin(value.anchor) && isRevisionId(value.authorUserId) &&
    typeof value.body === "string" && version(value.version) && date(value.createdAt) &&
    Array.isArray(value.history) && value.history.every(isCommentEvent) &&
    (value.status === "open" || (value.status === "resolved" && isRevisionId(value.resolvedInRevisionId)));
}

function isCommentList(value: unknown): value is CommentList {
  return isRecord(value) && isRecord(value.permissions) && typeof value.permissions.canCreate === "boolean" &&
    typeof value.permissions.canResolve === "boolean" && Array.isArray(value.comments) && value.comments.every(isDocumentComment);
}

const commentsPath = ({ projectId, key }: CommentAddress) => `${documentPath(projectId, key)}/comments`;
const commentPath = (address: CommentAddress, id: string) => `${commentsPath(address)}/${encodeURIComponent(id)}`;

export function commentsEndpoint(address: CommentAddress): Endpoint<CommentList> {
  return { url: commentsPath(address), decode: isCommentList };
}

type CommentResponse = { ok: true; comment: DocumentComment } | { ok: false; status: number };

async function commentRequest(address: CommentAddress, url: string, body?: object): Promise<CommentResponse> {
  try {
    const response = await fetch(url, body === undefined ? {
      ...requestOptions, headers: { Accept: "application/json" },
    } : {
      ...requestOptions, method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) return { ok: false, status: response.status };
    const comment: unknown = await response.json();
    if (isDocumentComment(comment) && comment.anchor.projectId === address.projectId && comment.anchor.key === address.key) {
      return { ok: true, comment };
    }
  } catch {
    // The caller can keep the form open and retry or reload the list.
  }
  return { ok: false, status: 0 };
}

export function createComment({ projectId, key, revisionId, section }: CommentOrigin, body: string) {
  const address = { projectId, key };
  return commentRequest(address, commentsPath(address), { revisionId, body, section });
}

export function readComment({ anchor, id }: DocumentComment) {
  return commentRequest(anchor, commentPath(anchor, id));
}

export function changeComment({ anchor, id, version }: DocumentComment, correction?: string) {
  const action = correction ? "resolve" : "reopen";
  return commentRequest(anchor, `${commentPath(anchor, id)}/${action}`, {
    expectedVersion: version, resolvedInRevisionId: correction,
  });
}

export function laterPublishedRevisions(history: HistoryEntry[], origin: string) {
  const next = new Map(history.filter(({ status }) => status === "published")
    .map((entry) => [entry.previousRevisionId, entry]));
  const candidates: HistoryEntry[] = [];
  const visited = new Set([origin]);
  for (let item = next.get(origin); item && !visited.has(item.id); item = next.get(item.id)) {
    candidates.push(item);
    visited.add(item.id);
  }
  return candidates.reverse();
}
