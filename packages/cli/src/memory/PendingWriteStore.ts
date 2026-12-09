import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { RevisionId } from "@project-memory/contracts/knowledge";
import { McpDocumentProposal } from "@project-memory/contracts/memory-mcp";
import { z } from "zod";
import { ensureDirectory, inspectPath, installText, readText } from "./files.ts";

const EditId = z.uuid().transform((id) => id.toLowerCase());
const Target = z.strictObject({ endpoint: z.string(), projectId: McpDocumentProposal.shape.projectId });
export type MemoryTarget = z.infer<typeof Target>;
const Edit = McpDocumentProposal.extend({ id: EditId, endpoint: Target.shape.endpoint, version: z.literal(1) });
const CredentialBinding = z.string().regex(/^[a-f0-9]{64}$/);
export type PendingEdit = z.infer<typeof Edit>;
type Checkpoint = "edit" | "proposing" | "proposal" | "publishing" | "publication";

export class PendingWriteStore {
  readonly #directory: string;

  constructor(vault: string) { this.#directory = join(vault, ".project-memory"); }

  async stage(endpoint: string, proposal: McpDocumentProposal) {
    await ensureDirectory(this.#directory, 0o700);
    const edit = Edit.parse({ version: 1, id: randomUUID(), endpoint, ...proposal });
    if (!await this.#add(edit.id, "edit", edit)) throw new Error("Pending write ID already exists");
    return edit;
  }

  async get(id: string, target: MemoryTarget) {
    id = EditId.parse(id);
    if (await this.#exists()) {
      const edit = await this.#read(id, "edit", Edit);
      if (edit?.id === id && edit.endpoint === target.endpoint && edit.projectId === target.projectId) {
        return this.#withProgress(edit);
      }
    }
    throw new Error("Pending write not found for this endpoint and project");
  }

  async list(target: MemoryTarget) {
    if (!await this.#exists()) return [];
    const edits = [];
    for (const name of (await readdir(this.#directory)).sort()) {
      if (!name.endsWith(".edit.json")) continue;
      const id = EditId.parse(name.slice(0, -".edit.json".length));
      const edit = await this.#read(id, "edit", Edit);
      if (edit?.id !== id) throw new Error(`Invalid pending write ${id}`);
      if (edit.endpoint === target.endpoint && edit.projectId === target.projectId) {
        edits.push(await this.#withProgress(edit));
      }
    }
    return edits;
  }

  async startProposal(id: string, binding: string) {
    if (await this.#add(id, "proposing", binding)) return;
    if (await this.#read(id, "proposing", CredentialBinding) !== binding) {
      throw new Error("Proposal retry requires the original credential");
    }
  }

  async recordProposal(id: string, revisionId: z.infer<typeof RevisionId>) {
    await this.#recordRevision(id, "proposal", revisionId);
  }

  async startPublication(id: string) {
    await this.#add(id, "publishing", true);
  }

  async recordPublication(id: string, revisionId: z.infer<typeof RevisionId>) {
    await this.#recordRevision(id, "publication", revisionId);
  }

  async #recordRevision(id: string, step: "proposal" | "publication", revisionId: z.infer<typeof RevisionId>) {
    if (!await this.#add(id, step, revisionId) && await this.#read(id, step, RevisionId) !== revisionId) {
      throw new Error(`Inconsistent ${step} receipt for pending write ${id}`);
    }
  }

  async #withProgress(edit: PendingEdit) {
    // Read newest first so a concurrent writer cannot make a child appear without its parent.
    const publicationRevisionId = await this.#read(edit.id, "publication", RevisionId);
    const publishing = await this.#read(edit.id, "publishing", z.literal(true));
    const proposalRevisionId = await this.#read(edit.id, "proposal", RevisionId);
    const proposing = await this.#read(edit.id, "proposing", CredentialBinding);
    if ((publicationRevisionId && !publishing) || (publishing && !proposalRevisionId) || (proposalRevisionId && !proposing)) {
      throw new Error(`Incomplete checkpoints for pending write ${edit.id}`);
    }
    const phase = publicationRevisionId ? "published" : publishing ? "publishing" : proposalRevisionId ? "proposed" :
      proposing ? "proposing" : "queued";
    return { edit, phase, proposalRevisionId, publicationRevisionId } as const;
  }

  async #exists() {
    const stats = await inspectPath(this.#directory);
    if (stats && !stats.isDirectory()) throw new Error("Pending writes require an ordinary .project-memory directory");
    return stats !== undefined;
  }

  #path(id: string, step: Checkpoint) {
    return join(this.#directory, `${EditId.parse(id)}.${step}.json`);
  }

  async #read<Schema extends z.ZodType>(id: string, step: Checkpoint, schema: Schema): Promise<z.infer<Schema> | undefined> {
    const path = this.#path(id, step);
    const stats = await inspectPath(path);
    if (!stats) return undefined;
    if (!stats.isFile()) throw new Error(`Invalid ${step} checkpoint for pending write ${id}`);
    return schema.parse(JSON.parse(await readText(path)));
  }

  #add(id: string, step: Checkpoint, value: unknown) {
    return installText(this.#path(id, step), JSON.stringify(value) + "\n", 0o600, false);
  }
}
