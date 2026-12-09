import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { publicationRole, VaultImportManifest } from "@project-memory/contracts/vault-import";
import type { VaultImportApply, VaultImportPreview, VaultImportResult, VaultImportReview } from "@project-memory/contracts/vault-import";
import type { PoolClient } from "pg";
import { McpWriteError } from "../access/McpWriteError.ts";
import { ProjectAccessPolicy, ProjectError } from "../access/ProjectAccessPolicy.ts";
import type { ServiceWriteScope } from "../access/ServiceGrantService.ts";
import { compareImport } from "../documents/DocumentService.ts";
import type { DocumentProjectAccess, DocumentReadAccess, DocumentService, McpDocumentWriteAccess } from "../documents/DocumentService.ts";

type ImportActor =
  | { kind: "user"; access: DocumentProjectAccess; recheck: () => Promise<void> }
  | { kind: "service"; access: DocumentReadAccess; grantId: string; publications: () => Promise<(ServiceWriteScope & { id: string })[]> };

function hash(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function sign(client: PoolClient, manifest: VaultImportManifest) {
  const { rows: [key] } = await client.query<{ secret: Buffer }>("SELECT secret FROM vault_import_signing_key");
  return createHmac("sha256", key.secret).update(JSON.stringify(manifest)).digest();
}

export class ProjectImportService {
  readonly #documents: DocumentService;

  constructor(documents: DocumentService) {
    this.#documents = documents;
  }

  async preview(access: DocumentReadAccess, { items }: VaultImportPreview): Promise<VaultImportReview> {
    const positions = [];
    for (const { source, markdown, ...position } of items) {
      if (position.sectionId !== null) throw new McpWriteError("SECTION_SCOPE_UNSUPPORTED");
      if (position.purpose !== publicationRole(position.kind) || position.origin === "repository-analysis") {
        throw new McpWriteError("INVALID_ARGUMENT");
      }
      const current = await this.#documents.currentForImport(access, position.key);
      positions.push({
        ...position,
        sourceHash: hash(source),
        markdownHash: hash(markdown ?? source),
        rewritten: markdown !== undefined,
        expectedRevisionId: current?.id ?? null,
        comparison: compareImport(current, position, markdown ?? source),
      });
    }
    const manifest = VaultImportManifest.parse({
      version: 1, id: randomUUID(), projectId: access.projectId.toLowerCase(), items: positions,
    });
    return { manifest, signature: (await sign(access.client, manifest)).toString("hex") };
  }

  async apply(actor: ImportActor, { manifest, signature, files }: VaultImportApply): Promise<{ items: VaultImportResult[] }> {
    if (actor.kind === "user") ProjectAccessPolicy.assertMaintainsProject(actor.access.role);
    const { client, projectId } = actor.access;
    if (projectId.toLowerCase() !== manifest.projectId ||
        !timingSafeEqual(await sign(client, manifest), Buffer.from(signature, "hex")) ||
        files.length !== manifest.items.length) throw new McpWriteError("INVALID_ARGUMENT");

    const batch = manifest.items.map((position, index) => {
      const { source, markdown, path } = files[index];
      if (path !== position.path || hash(source) !== position.sourceHash ||
          hash(markdown ?? source) !== position.markdownHash || (markdown !== undefined) !== position.rewritten) {
        throw new McpWriteError("INVALID_ARGUMENT");
      }
      return { position, markdown: markdown ?? source, index };
    });
    const { id } = manifest;
    const publications = actor.kind === "service" ? await actor.publications() : [];
    const recheck = async () => {
      if (actor.kind === "user") return actor.recheck();
      const active = new Set((await actor.publications()).map(({ id }) => id));
      for (const { position } of batch) {
        const grant = publications.find(({ key }) => key === position.key);
        if (!grant || !active.has(grant.id)) throw new ProjectError(403, "Forbidden");
      }
    };

    const ordered = batch.sort((a, b) => a.position.key < b.position.key ? -1 : 1);
    const plans = ordered.map(({ position, ...item }) => {
      let access: McpDocumentWriteAccess & { importId: string };
      if (actor.kind === "user") {
        access = { ...actor.access, kind: "user", importId: id, recheck };
      } else {
        const scope = publications.find(({ key }) => key === position.key);
        if (!scope || scope.kind !== position.kind || scope.origin !== position.origin ||
            position.purpose !== "fact" || position.sectionId !== null) throw new ProjectError(403, "Forbidden");
        access = { ...actor.access, kind: "service", grantId: scope.id, scope, importId: id, recheck };
      }
      return { ...item, position, access };
    });

    // Serialize exact retries, then lock keys in a consistent order across different manifests.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`vault-import:${id}`]);
    const { rows: [saved] } = await client.query<{ result: VaultImportResult[] }>(
      "SELECT result FROM vault_import_receipts WHERE project_id = $1 AND id = $2", [projectId, id],
    );
    const locked = [];
    for (const plan of plans) {
      locked.push({ ...plan, head: await this.#documents.lockImportTarget(plan.access, plan.position, !saved) });
    }
    await recheck();
    if (saved) return { items: saved.result };

    await client.query(`
      INSERT INTO vault_import_receipts (id, project_id, applied_by_user_id, applied_by_grant_id, result)
      VALUES ($1, $2, $3, $4, '[]')
    `, [id, projectId, actor.kind === "user" ? actor.access.userId : null, actor.kind === "service" ? actor.grantId : null]);
    const items: VaultImportResult[] = [];
    for (const { access, position, markdown, head, index } of locked) {
      items[index] = await this.#documents.applyImport(access, position, markdown, head);
    }
    await client.query("UPDATE vault_import_receipts SET result = $2 WHERE id = $1", [id, JSON.stringify(items)]);
    await recheck();
    return { items };
  }
}
