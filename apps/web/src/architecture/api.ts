import { isProjectId, isRecord } from "../api";
import type { Endpoint } from "../api";
import { documentPath, isDocumentKey, isRevisionId } from "../documents/api";
import type { DiagramType } from "./diagramSource";

type ArchitectureLink = { label: string } & (
  { kind: "document"; projectId: string; key: string; revisionId: string } |
  { kind: "source"; symbol: string; verification: "unverified" | "stale" | "verified" }
);

export type ArchitectureNode = { id: string; title: string; description?: string; links: ArchitectureLink[] };

export type ArchitectureDiagramModel = {
  id: string;
  type: DiagramType;
  source: string;
  line: number;
  column: number;
  mapStatus: "missing" | "invalid" | "available";
  nodes: ArchitectureNode[];
};

const issues = ["unsupported-diagram", "invalid-diagram", "diagram-too-large", "diagram-limit", "orphan-map", "invalid-map"] as const;
type ArchitectureIssue = { line: number; code: typeof issues[number] };

export type ArchitectureDocument = {
  projectId: string;
  key: string;
  revisionId: string;
  diagrams: ArchitectureDiagramModel[];
  issues: ArchitectureIssue[];
};

const isLine = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

function isLink(value: unknown): value is ArchitectureLink {
  if (!isRecord(value) || typeof value.label !== "string") return false;
  if (value.kind === "document") {
    return typeof value.projectId === "string" && isProjectId(value.projectId) && isDocumentKey(value.key) && isRevisionId(value.revisionId);
  }
  return value.kind === "source" && typeof value.symbol === "string" &&
    (value.verification === "unverified" || value.verification === "stale" || value.verification === "verified");
}

function isNode(value: unknown): value is ArchitectureNode {
  return isRecord(value) && typeof value.id === "string" && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(value.id) &&
    typeof value.title === "string" && (value.description === undefined || typeof value.description === "string") &&
    Array.isArray(value.links) && value.links.every(isLink);
}

function isDiagram(value: unknown): value is ArchitectureDiagramModel {
  return isRecord(value) && typeof value.id === "string" && /^diagram-[1-9][0-9]*$/.test(value.id) &&
    (value.type === "flowchart" || value.type === "sequenceDiagram") && typeof value.source === "string" &&
    isLine(value.line) && isLine(value.column) && (value.mapStatus === "missing" || value.mapStatus === "invalid" || value.mapStatus === "available") &&
    Array.isArray(value.nodes) && value.nodes.every(isNode);
}

function isIssue(value: unknown): value is ArchitectureIssue {
  return isRecord(value) && isLine(value.line) && issues.some((code) => value.code === code);
}

function isArchitecture(value: unknown): value is ArchitectureDocument {
  return isRecord(value) && typeof value.projectId === "string" && isProjectId(value.projectId) && isDocumentKey(value.key) &&
    isRevisionId(value.revisionId) && Array.isArray(value.diagrams) && value.diagrams.every(isDiagram) &&
    Array.isArray(value.issues) && value.issues.every(isIssue);
}

export function architectureEndpoint(projectId: string, key: string, revisionId: string): Endpoint<ArchitectureDocument> {
  return { url: `${documentPath(projectId, key)}/architecture?${new URLSearchParams({ revisionId })}`, decode: isArchitecture };
}
