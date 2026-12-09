import assert from "node:assert/strict";
import type pg from "pg";

export const database = "r0_demo";
export const roles = { admin: "r0_local", migration: "r0_migration", runtime: "r0_runtime" };

export async function provisionDatabase(admin: pg.Client, passwords: Record<"migration" | "runtime", string>) {
  for (const role of ["migration", "runtime"] as const) {
    await admin.query(`CREATE ROLE ${roles[role]} LOGIN PASSWORD ${admin.escapeLiteral(passwords[role])}`);
  }
  await admin.query(`CREATE DATABASE ${database} OWNER ${roles.migration} TEMPLATE template0`);
  await admin.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
  await admin.query(`GRANT CONNECT ON DATABASE ${database} TO ${roles.runtime}`);
}

export async function grantRuntime(migration: pg.Client) {
  await migration.query(`
    REVOKE ALL ON SCHEMA public FROM PUBLIC;
    GRANT USAGE ON SCHEMA public TO ${roles.runtime};
    GRANT SELECT ON r0_schema_version, projects, documents, revisions, comments TO ${roles.runtime};
    GRANT INSERT ON documents, revisions, comments TO ${roles.runtime};
    GRANT UPDATE (current_revision_id) ON documents TO ${roles.runtime};
  `);
}

export async function verifyRuntimePermissions(runtime: pg.Client, admin: pg.Client) {
  const { rows: [identity] } = await runtime.query("SELECT session_user, current_user");
  assert.deepEqual(identity, { session_user: roles.runtime, current_user: roles.runtime });
  assert.deepEqual((await runtime.query("SELECT version FROM r0_schema_version")).rows, [{ version: 1 }]);
  const { rows: owners } = await admin.query<{ owner: string }>(`
    SELECT tableowner AS owner FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
  `);
  assert.deepEqual(owners, Array.from({ length: 6 }, () => ({ owner: roles.migration })));
  const { rows: privileges } = await admin.query(`
    SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
    FROM pg_roles WHERE rolname IN ($1, $2) ORDER BY rolname
  `, [roles.migration, roles.runtime]);
  assert.deepEqual(privileges, [roles.migration, roles.runtime].map((rolname) => ({
    rolname, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false,
  })));
  const denied = {
    createTable: "CREATE TABLE public.permission_probe (id int)",
    createTempTable: "CREATE TEMP TABLE permission_probe (id int)",
    alterTable: "ALTER TABLE public.revisions ADD COLUMN permission_probe int",
    writeSchemaVersion: "INSERT INTO r0_schema_version VALUES (2)",
    deleteRevision: "DELETE FROM revisions WHERE false",
    changeDocumentKey: "UPDATE documents SET key = 'permission-probe' WHERE false",
    readBinding: "SELECT * FROM repository_bindings",
    assumeMigrationRole: `SET ROLE ${roles.migration}`,
  };
  for (const [operation, sql] of Object.entries(denied)) {
    await assert.rejects(runtime.query(sql), { code: "42501" }, operation);
  }
  console.log("Restored roles", JSON.stringify({
    identity, owner: roles.migration, tables: owners.length, privileges,
    denied: Object.fromEntries(Object.keys(denied).map((operation) => [operation, "42501"])),
  }));
}
