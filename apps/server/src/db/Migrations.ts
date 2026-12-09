import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { inTransaction } from "./Pool.ts";

const directory = new URL("../../migrations/", import.meta.url);
const migrationName = /^(\d+)-[a-z][a-z0-9-]*\.sql$/;
const migrationLock = "2954404050682759";

export async function migrate(pool: Pool): Promise<string[]> {
  const files = await readdir(directory);
  const migrations = await Promise.all(files.filter((file) => file.endsWith(".sql")).map(async (name) => {
    const match = migrationName.exec(name);
    const version = Number(match?.[1]);
    if (!Number.isSafeInteger(version) || version < 1) throw new Error(`Invalid migration name: ${name}`);
    const sql = await readFile(new URL(name, directory), "utf8");
    const checksum = createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
    return { name, version, sql, checksum };
  }));
  migrations.sort((first, second) => first.version - second.version);
  if (!migrations.length) throw new Error("No database migrations found");
  if (new Set(migrations.map(({ version }) => version)).size !== migrations.length) {
    throw new Error("Duplicate database migration version");
  }

  return inTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [migrationLock]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version bigint PRIMARY KEY,
        name text NOT NULL,
        checksum text NOT NULL
      )
    `);
    const { rows } = await client.query<{ version: string; name: string; checksum: string }>(
      "SELECT version, name, checksum FROM schema_migrations ORDER BY version",
    );
    for (const [index, applied] of rows.entries()) {
      const current = migrations[index];
      if (!current || current.version !== Number(applied.version) ||
          current.name !== applied.name || current.checksum !== applied.checksum) {
        throw new Error(`Database migration history differs at ${applied.name}`);
      }
    }
    const appliedNames = [];
    for (const { version, name, sql, checksum } of migrations.slice(rows.length)) {
      await client.query(sql);
      await client.query(
        "INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
        [version, name, checksum],
      );
      appliedNames.push(name);
    }
    return appliedNames;
  });
}
