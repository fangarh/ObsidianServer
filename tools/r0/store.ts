import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PoolConfig } from "pg";
import type { Principal } from "@project-memory/contracts/access";
import type { ProjectId } from "@project-memory/contracts/ids";
import { DocumentRevision, DocumentWrite } from "@project-memory/contracts/knowledge";
import type { CommentAnchor, DocumentKey } from "@project-memory/contracts/knowledge";
import { openDatabase } from "./database.ts";
import type { Connection } from "./database.ts";
import { binding, bookId, demoDocuments, hiddenId } from "./demo.ts";

type Project = { id: ProjectId; name: string };
type Comment = { id: string; anchor: CommentAnchor; body: string; status: "open" };
type Permission = "read" | "comment" | "publish";

function permitted(principal: Principal, projectId: ProjectId, permission: Permission, input?: DocumentWrite) {
  if (principal.kind === "user") {
    const membership = principal.memberships.find((entry) => entry.projectId === projectId);
    if (!membership) return false;
    if (permission === "read") return true;
    if (permission === "comment") return membership.role !== "reader";
    return membership.role === "maintainer";
  }
  return principal.capabilities.some((capability) => {
    if (capability.projectId !== projectId) return false;
    if (permission === "read") return capability.action === "read";
    return permission === "publish" && input !== undefined && capability.action === "document:publish" &&
      capability.kind === input.kind && capability.origin === input.origin && capability.key === input.key &&
      capability.sectionId === undefined;
  });
}

export async function openStore(kotlinFixtureHref?: string, postgres?: PoolConfig) {
  const db = openDatabase(postgres);

  function write(input: DocumentWrite, transaction?: Connection) {
    const { expectedRevisionId, projectId, key, ...content } = DocumentWrite.parse(input);
    const fingerprint = createHash("sha256").update(JSON.stringify(content)).digest("hex");
    async function apply(tx: Connection) {
      if (expectedRevisionId === null) {
        await tx.query("INSERT INTO documents (project_id, key) VALUES ($1, $2) ON CONFLICT DO NOTHING", [projectId, key]);
      }
      const { rows: [current] } = await tx.query<{ id: string | null }>(
        "SELECT current_revision_id AS id FROM documents WHERE project_id = $1 AND key = $2 FOR UPDATE",
        [projectId, key],
      );
      if (!current) return { status: "conflict" as const, currentRevisionId: null };
      const { rows: [match] } = await tx.query<{ content: unknown }>(`
        SELECT content FROM revisions WHERE project_id = $1 AND key = $2 AND fingerprint = $3
          AND (id = $4 OR previous_revision_id IS NOT DISTINCT FROM $5::uuid)
        ORDER BY (id = $4) DESC NULLS LAST LIMIT 1
      `, [projectId, key, fingerprint, current.id, expectedRevisionId]);
      if (match) return { status: "unchanged" as const, revision: DocumentRevision.parse(match.content) };
      if (current.id !== expectedRevisionId) {
        return { status: "conflict" as const, currentRevisionId: current.id };
      }

      const revision = DocumentRevision.parse({
        ...content, id: randomUUID(), projectId, key, previousRevisionId: current.id,
      });
      await tx.query("INSERT INTO revisions VALUES ($1, $2, $3, $4, $5, $6::jsonb)", [
        projectId, key, revision.id, current.id, fingerprint, JSON.stringify(revision),
      ]);
      await tx.query("UPDATE documents SET current_revision_id = $3 WHERE project_id = $1 AND key = $2", [
        projectId, key, revision.id,
      ]);
      return { status: "accepted" as const, revision };
    }
    return transaction ? apply(transaction) : db.transaction(apply);
  }

  try {
    await db.transaction(async (tx) => {
      // Serialize schema installation across demo servers sharing one database.
      if (postgres) await tx.query("SELECT pg_advisory_xact_lock(174327899, 0)");
      // An already migrated database can be opened by a runtime role without schema CREATE.
      const { rows: [schema] } = await tx.query<{ installed: boolean }>(
        "SELECT to_regclass('r0_schema_version') IS NOT NULL AS installed",
      );
      if (!schema.installed) await tx.exec("CREATE TABLE IF NOT EXISTS r0_schema_version (version integer PRIMARY KEY)");
      const { rows } = await tx.query<{ version: number }>("SELECT version FROM r0_schema_version ORDER BY version");
      if (rows.length === 1 && rows[0].version === 1) return;
      if (rows.length !== 0) throw new Error("Unsupported R0 schema version");

      await tx.exec(await readFile(new URL("schema.sql", import.meta.url), "utf8"));
      await tx.query("INSERT INTO projects VALUES ($1, $2), ($3, $4)", [
        bookId, "BookReader", hiddenId, "Скрытый демопроект",
      ]);
      await tx.query("INSERT INTO repository_bindings VALUES ($1, $2, $3, $4, $5, $6, $7)", [
        binding.projectId, binding.provider, binding.repositoryId, binding.name, binding.url,
        binding.defaultBranch, binding.version,
      ]);
      for (const note of await demoDocuments(kotlinFixtureHref)) await write(note, tx);
      await tx.query("INSERT INTO r0_schema_version VALUES (1)");
    });
  } catch (error) {
    await db.close();
    throw error;
  }

  async function read(projectId: ProjectId, key: DocumentKey, revisionId?: string) {
    const { rows: [row] } = await db.query<{ content: unknown }>(`
      SELECT r.content FROM documents d JOIN revisions r
        ON r.project_id = d.project_id AND r.key = d.key AND r.id = COALESCE($3::uuid, d.current_revision_id)
      WHERE d.project_id = $1 AND d.key = $2
    `, [projectId, key, revisionId ?? null]);
    return row && DocumentRevision.parse(row.content);
  }

  return {
    async version() {
      const { rows: [row] } = await db.query<{ version: string }>("SELECT version()");
      return row.version;
    },
    async list(principal: Principal) {
      const { rows } = await db.query<Project>("SELECT id, name FROM projects ORDER BY name");
      return rows.filter(({ id }) => permitted(principal, id, "read"));
    },
    read(principal: Principal, projectId: ProjectId, key: DocumentKey, revisionId?: string) {
      return permitted(principal, projectId, "read") ? read(projectId, key, revisionId) : undefined;
    },
    publish(principal: Principal, input: DocumentWrite) {
      return permitted(principal, input.projectId, "publish", input) ? write(input) : undefined;
    },
    async addComment(principal: Principal, anchor: CommentAnchor, body: string) {
      if (!permitted(principal, anchor.projectId, "comment")) return undefined;
      const revision = await read(anchor.projectId, anchor.key, anchor.revisionId);
      if (!revision) return undefined;
      if (anchor.section) {
        // The demo exposes one stable identifier for its "Поток" section.
        const section = revision.markdown.split("\n## Поток\n")[1]?.split(/\n#{1,2} /)[0];
        if (anchor.section.id !== "flow" || !section?.includes(anchor.section.quote)) return null;
      }
      const id = randomUUID();
      await db.query("INSERT INTO comments VALUES ($1, $2, $3, $4, $5::jsonb, $6)", [
        id, anchor.projectId, anchor.key, anchor.revisionId, anchor.section ? JSON.stringify(anchor.section) : null, body,
      ]);
      return { id, anchor, body, status: "open" as const };
    },
    async comments(principal: Principal, projectId: ProjectId, key: DocumentKey) {
      if (!permitted(principal, projectId, "read") || !await read(projectId, key)) return undefined;
      const { rows } = await db.query<Comment>(`
        SELECT id, body, 'open' AS status, jsonb_build_object('projectId', project_id, 'key', key, 'revisionId', revision_id)
          || CASE WHEN section IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('section', section) END AS anchor
        FROM comments WHERE project_id = $1 AND key = $2 ORDER BY id
      `, [projectId, key]);
      return rows;
    },
    close: () => db.close(),
  };
}

export type Store = Awaited<ReturnType<typeof openStore>>;
