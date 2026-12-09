import type { ArchitectureDocument, ArchitectureLink } from "@project-memory/contracts/architecture";
import type { CodeSymbolRef, DocumentKey, DocumentRevision } from "@project-memory/contracts/knowledge";
import type { DocumentProjectAccess, DocumentService } from "../documents/DocumentService.ts";
import { parseArchitectureMarkdown } from "./ArchitectureMarkdown.ts";
import { publishedArchitectureTargets, targetId } from "./ArchitectureTargets.ts";

export class ArchitectureDocumentService {
  readonly #documents: DocumentService;

  constructor(documents: DocumentService) {
    this.#documents = documents;
  }

  async get(access: DocumentProjectAccess, key: DocumentKey, id?: DocumentRevision["id"]): Promise<ArchitectureDocument> {
    const revision = await this.#documents.getPublished(access, key, id);
    const { projectId, codeSymbols } = revision;
    const { diagrams, issues } = parseArchitectureMarkdown(revision.markdown);
    const targets = new Map<string, { projectId: typeof projectId; key: DocumentKey; revisionId?: DocumentRevision["id"] }>();
    for (const diagram of diagrams) {
      for (const node of diagram.nodes) {
        for (const link of node.links) {
          if (link.kind !== "document") continue;
          const target = { key: link.key, projectId: link.projectId ?? projectId, revisionId: link.revisionId };
          targets.set(targetId(target), target);
        }
      }
    }

    const approved = await publishedArchitectureTargets(access, targets);
    const symbols = new Map<string, CodeSymbolRef["verification"]["status"] | undefined>();
    for (const { symbol, verification } of codeSymbols) {
      symbols.set(symbol, symbols.has(symbol) ? undefined : verification.status);
    }
    return {
      projectId, key: revision.key, revisionId: revision.id, issues,
      diagrams: diagrams.map(({ nodes, ...diagram }) => ({
        ...diagram,
        nodes: nodes.map(({ links, ...node }) => ({ ...node, links: links.flatMap((link): ArchitectureLink[] => {
          const { kind, label } = link;
          if (kind === "source") {
            const verification = symbols.get(link.symbol);
            return verification ? [{ kind, label, symbol: link.symbol, verification }] : [];
          }
          const target = approved.get(targetId({ ...link, projectId: link.projectId ?? projectId }));
          return target ? [{ kind, label, ...target }] : [];
        }) })),
      })),
    };
  }
}
