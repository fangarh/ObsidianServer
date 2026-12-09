import { CodeLinkSymbol } from "@project-memory/contracts/code-links";
import type { CodeLink, CodeLinks, EvidenceRecord } from "@project-memory/contracts/code-links";
import type { RepositoryBinding } from "@project-memory/contracts/ids";
import { CodeSymbolRef } from "@project-memory/contracts/knowledge";
import type { DocumentKey, DocumentRevision } from "@project-memory/contracts/knowledge";
import { ProjectError } from "../access/ProjectAccessPolicy.ts";
import type { DocumentProjectAccess, DocumentService } from "../documents/DocumentService.ts";
import type { ProjectRepository } from "../projects/ProjectRepository.ts";
import type { RepositoryUrls } from "../projects/RepositoryUrls.ts";
import type { CodeLinkEvidence } from "./CodeLinkEvidence.ts";

type RevisionId = DocumentRevision["id"];
type RepositoryIdentity = EvidenceRecord["repository"];
type Previous = Extract<CodeLink, { status: "stale" }>["previous"];
type Ancestor = { id: RevisionId; previousRevisionId: RevisionId | null; codeSymbols: unknown };

function referencesBySymbol(references: CodeSymbolRef[]): Map<string, CodeSymbolRef | undefined> {
  const index = new Map<string, CodeSymbolRef | undefined>();
  for (const reference of references) {
    const { symbol } = reference;
    if (CodeLinkSymbol.safeParse(symbol).success) index.set(symbol, index.has(symbol) ? undefined : reference);
  }
  return index;
}

function sameRepository(a: RepositoryIdentity, b: RepositoryIdentity): boolean {
  return a.provider === b.provider && a.repositoryId === b.repositoryId;
}

function openPath(revision: DocumentRevision, symbol: string): string {
  const query = new URLSearchParams({ revisionId: revision.id, symbol });
  return `/api/v1/projects/${revision.projectId}/documents/${encodeURIComponent(revision.key)}/code-links/open?${query}`;
}

function linkFor(revision: DocumentRevision, evidence: EvidenceRecord): CodeLink {
  const { symbol, repository, commitSha, path, checkedAt, result } = evidence;
  const available = { symbol, checkedAt, openPath: openPath(revision, symbol) };
  const target = { repository, commitSha, path };
  return result.kind === "declaration"
    ? { ...available, status: "declaration", target: { ...target, lines: result.lines } }
    : { ...available, status: "file", reason: result.reason, target };
}

function permalink(base: string, { repository, commitSha, path, result }: EvidenceRecord): string {
  const encoded = path.split("/").map((part) => encodeURIComponent(part).replace(/[!'()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)).join("/");
  const prefix = { github: "blob", gitlab: "-/blob", gitea: "src/commit" }[repository.provider];
  const url = `${base}/${prefix}/${commitSha}/${encoded}`;
  if (result.kind === "file") return url;
  const { start, end } = result.lines;
  if (start === end) return `${url}#L${start}`;
  return `${url}#L${start}-${repository.provider === "gitlab" ? "" : "L"}${end}`;
}

export class CodeLinkResolver {
  readonly #documents: DocumentService;
  readonly #projects: ProjectRepository;
  readonly #urls: RepositoryUrls;
  readonly #evidence: CodeLinkEvidence;

  constructor(documents: DocumentService, projects: ProjectRepository, urls: RepositoryUrls, evidence: CodeLinkEvidence) {
    this.#documents = documents;
    this.#projects = projects;
    this.#urls = urls;
    this.#evidence = evidence;
  }

  async #repository(access: DocumentProjectAccess): Promise<{ binding: RepositoryBinding; base: string } | undefined> {
    const project = await this.#projects.findVisibleById(access, access.projectId, access.client);
    if (!project) return;
    const base = this.#urls.baseFor(project.repository);
    if (base) return { binding: project.repository, base };
  }

  async #previous(access: DocumentProjectAccess, revision: DocumentRevision, binding: RepositoryBinding,
    pending: Set<string>): Promise<Map<string, Previous>> {
    const previous = new Map<string, Previous>();
    if (!revision.previousRevisionId || !pending.size) return previous;

    const candidates = new Set(this.#evidence.forDocument(revision).filter((record) =>
      record.revisionId.toLowerCase() !== revision.id && pending.has(record.symbol) && sameRepository(record.repository, binding))
      .map(({ revisionId }) => revisionId.toLowerCase()));
    if (!candidates.size) return previous;

    const { rows } = await access.client.query<Ancestor>(`
      WITH RECURSIVE ancestry AS (
        SELECT id, previous_revision_id FROM document_revisions
        WHERE (project_id, key, id) = ($1, $2, $3) AND status = 'published'
        UNION
        SELECT r.id, r.previous_revision_id FROM document_revisions r
        JOIN ancestry a ON a.previous_revision_id = r.id
        WHERE r.project_id = $1 AND r.key = $2 AND r.status = 'published'
      )
      SELECT a.id, a.previous_revision_id AS "previousRevisionId", r.content->'codeSymbols' AS "codeSymbols"
      FROM ancestry a LEFT JOIN document_revisions r
        ON (r.project_id, r.key, r.id) = ($1, $2, a.id) AND a.id = ANY($4::uuid[])
    `, [revision.projectId, revision.key, revision.previousRevisionId, [...candidates]]);

    const lineage = new Map(rows.map((ancestor) => [ancestor.id, ancestor]));
    let id: RevisionId | null = revision.previousRevisionId;
    while (id && id !== revision.id && pending.size) {
      const ancestor = lineage.get(id);
      if (!ancestor) break;
      lineage.delete(id);
      const references = CodeSymbolRef.array().safeParse(ancestor.codeSymbols);
      if (references.success) {
        for (const [symbol, reference] of referencesBySymbol(references.data)) {
          if (!reference || !pending.has(symbol) || !sameRepository(binding, reference.source.repository)) continue;
          const evidence = this.#evidence.find({ ...revision, revisionId: id }, reference);
          if (evidence) {
            previous.set(symbol, { revisionId: id, commitSha: evidence.commitSha });
            pending.delete(symbol);
          }
        }
      }
      id = ancestor.previousRevisionId;
    }
    return previous;
  }

  async list(access: DocumentProjectAccess, key: DocumentKey, id?: RevisionId): Promise<CodeLinks> {
    const revision = await this.#documents.getPublished(access, key, id);
    const references = referencesBySymbol(revision.codeSymbols);
    const permitted = references.size && this.#evidence.forDocument(revision).length ? await this.#repository(access) : undefined;
    const approved = new Map<string, EvidenceRecord>();
    const pending = new Set<string>();
    if (permitted) {
      for (const [symbol, reference] of references) {
        if (!reference || !sameRepository(permitted.binding, reference.source.repository)) continue;
        const evidence = this.#evidence.find({ ...revision, revisionId: revision.id }, reference);
        if (evidence) approved.set(symbol, evidence);
        else pending.add(symbol);
      }
    }
    const previous = permitted && await this.#previous(access, revision, permitted.binding, pending);
    return { projectId: revision.projectId, key: revision.key, revisionId: revision.id,
      links: Array.from(references.keys(), (symbol): CodeLink => {
        const evidence = approved.get(symbol);
        if (evidence) return linkFor(revision, evidence);
        const older = previous?.get(symbol);
        return older ? { symbol, status: "stale", previous: older } : { symbol, status: "unverified" };
      }) };
  }

  async open(access: DocumentProjectAccess, key: DocumentKey, id: RevisionId, symbol: string): Promise<string> {
    const revision = await this.#documents.getPublished(access, key, id);
    const reference = referencesBySymbol(revision.codeSymbols).get(symbol);
    const evidence = reference && this.#evidence.find({ ...revision, revisionId: revision.id }, reference);
    const permitted = evidence && await this.#repository(access);
    if (!evidence || !permitted || !sameRepository(permitted.binding, evidence.repository)) {
      throw new ProjectError(404, "Code link not found");
    }
    return permalink(permitted.base, evidence);
  }
}
