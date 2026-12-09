import type { ProjectId } from "@project-memory/contracts/ids";
import { DocumentKey } from "@project-memory/contracts/knowledge";
import type { DocumentRevision } from "@project-memory/contracts/knowledge";
import { McpDocumentProposal } from "@project-memory/contracts/memory-mcp";
import type { McpDocumentHead } from "@project-memory/contracts/memory-mcp";
import { McpToolError } from "./McpMemoryClient.ts";
import type { McpMemoryClient } from "./McpMemoryClient.ts";
import type { ObsidianMemoryStore } from "./ObsidianMemoryStore.ts";
import { PendingWriteStore } from "./PendingWriteStore.ts";

export type MemoryScope = "working" | "shared";
type Progress = Awaited<ReturnType<PendingWriteStore["get"]>>;
type Connection = { client: McpMemoryClient; projectId: ProjectId };

function summary({ edit, phase, proposalRevisionId, publicationRevisionId }: Progress) {
  const { id, endpoint, projectId, key, kind, expectedRevisionId } = edit;
  return { id, endpoint, projectId, key, kind, expectedRevisionId, phase, proposalRevisionId, publicationRevisionId };
}

export class ProjectMemoryRouter {
  readonly #vault: ObsidianMemoryStore;
  readonly #pending: PendingWriteStore;
  readonly #connection?: Connection;

  constructor(vault: ObsidianMemoryStore, connection?: Connection) {
    this.#vault = vault;
    this.#pending = new PendingWriteStore(vault.root);
    this.#connection = connection;
  }

  async read(scope: MemoryScope, address: string) {
    const connection = scope === "shared" && this.#connection;
    if (!connection) return { route: "vault", path: address, markdown: await this.#vault.read(address) } as const;
    const key = DocumentKey.parse(address);
    const { client, projectId } = connection;
    const revision = await client.readDocument(projectId, key);
    return { route: "mcp", endpoint: client.endpoint, projectId, key, baseRevisionId: revision?.id ?? null, revision } as const;
  }

  async write(scope: MemoryScope, address: string, markdown: string, base?: { kind: string; expectedRevisionId: string | null }) {
    if (scope === "working" || !this.#connection) {
      await this.#vault.write(address, markdown);
      return { route: "vault", path: address, status: "saved" } as const;
    }
    const { client, projectId } = this.#connection;
    const proposal = McpDocumentProposal.parse({ projectId, key: address, markdown, ...base });
    const edit = await this.#pending.stage(client.endpoint, proposal);
    return this.reconcile(edit.id);
  }

  async status() {
    if (!this.#connection) return { mode: "local", vault: this.#vault.root } as const;
    const target = this.#target();
    return { mode: "connected", vault: this.#vault.root, ...target, edits: (await this.#pending.list(target)).map(summary) } as const;
  }

  async show(id: string) {
    const progress = await this.#pending.get(id, this.#target());
    return { ...summary(progress), markdown: progress.edit.markdown };
  }

  reconcile(id: string) { return this.#deliver(id, false); }

  publish(id: string) { return this.#deliver(id, true); }

  #target() {
    const { client, projectId } = this.#requireConnection();
    return { endpoint: client.endpoint, projectId };
  }

  #requireConnection() {
    if (!this.#connection) throw new Error("This operation requires connected mode");
    return this.#connection;
  }

  async #deliver(id: string, confirmPublication: boolean) {
    const { client } = this.#requireConnection();
    const target = this.#target();
    const get = () => this.#pending.get(id, target);
    let progress = await get();
    const { edit } = progress;
    const { projectId, key, kind, markdown, expectedRevisionId } = edit;
    const address = { projectId, key, expectedRevisionId };
    const baseChanged = (head: McpDocumentHead) => head.state === "archived" || head.currentRevisionId !== expectedRevisionId;
    const state = (saved: Progress) => ({ route: "mcp" as const, ...summary(saved) });
    const conflict = async (currentRevisionId: DocumentRevision["id"] | null) => {
      const saved = state(await get());
      if (saved.phase === "published") return { ...saved, status: "published" as const };
      return { ...saved, status: "conflict" as const, currentRevisionId };
    };

    try {
      if (progress.phase === "published") return { ...state(progress), status: "published" as const };
      if (confirmPublication && !progress.proposalRevisionId) {
        throw new Error("Reconcile the edit and review its proposal before publishing");
      }

      // A publication may already have moved the head. Replay its exact request to recover the receipt.
      const head = progress.phase === "publishing" ? undefined : await client.readDocumentHead(projectId, key);
      progress = await get();
      const { phase, proposalRevisionId } = progress;
      if (phase === "published") return { ...state(progress), status: "published" as const };
      if (head && baseChanged(head) && phase !== "proposing" && phase !== "publishing") return conflict(head.currentRevisionId);

      if (!proposalRevisionId) {
        // An interrupted proposal can have a receipt even after the head changed.
        const proposal = await client.proposeDocument({ ...address, kind, markdown }, edit.id,
          (binding) => this.#pending.startProposal(edit.id, binding));
        await this.#pending.recordProposal(edit.id, proposal.revisionId);
        if (proposal.status === "unchanged") {
          const current = await client.readDocumentHead(projectId, key);
          if (baseChanged(current)) return conflict(current.currentRevisionId);
        }
      } else if (confirmPublication || phase === "publishing") {
        const publication = await client.publishDocument({ ...address, proposalRevisionId },
          () => this.#pending.startPublication(edit.id));
        await this.#pending.recordPublication(edit.id, publication);
      }

      const saved = state(await get());
      return { ...saved, status: saved.publicationRevisionId ? "published" : "proposed" } as const;
    } catch (error) {
      if (error instanceof McpToolError && error.details.code === "REVISION_CONFLICT" && error.details.status === 409 &&
        error.details.currentRevisionId !== undefined) return conflict(error.details.currentRevisionId);
      const saved = state(await get());
      if (saved.phase === "published") return { ...saved, status: "published" as const };
      return { ...saved, status: "pending" as const,
        error: error instanceof Error ? error.message : "Unable to deliver pending write" };
    }
  }
}
