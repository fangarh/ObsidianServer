import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { App } from "../src/bootstrap/App.ts";
import { migrate } from "../src/db/Migrations.ts";
import { createPool } from "../src/db/Pool.ts";

const database = process.env.R25_PROMPTS_TEST_DATABASE_URL;
const playwright = process.env.R25_PROMPTS_TEST_PLAYWRIGHT;
const origin = "https://prompts.example.test";
const issuer = "https://identity.example.test";
const platform = "/api/v1/platform/prompts";
const migrationDirectory = new URL("../migrations/", import.meta.url);
type Method = "GET" | "POST" | "PUT" | "DELETE";
type Session = { userId: string; token: string };

test("R2.5 preserves exact prompt versions and enforces scoped preparation, activation and use", {
  skip: database ? false : "Set R25_PROMPTS_TEST_DATABASE_URL to an isolated local PostgreSQL database",
}, async (t) => {
  const schema = `r25_${randomBytes(8).toString("hex")}`;
  const databaseUrl = new URL(database!);
  databaseUrl.searchParams.set("options", `-csearch_path=${schema}`);
  const pool = createPool(databaseUrl.href);
  let app: FastifyInstance | undefined;
  t.after(async () => {
    try {
      await app?.close();
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await pool.query(`CREATE SCHEMA ${schema}`);
  await pool.query("CREATE TABLE schema_migrations (version bigint PRIMARY KEY, name text NOT NULL, checksum text NOT NULL)");
  const migrationNames = (await readdir(migrationDirectory)).filter((name) => name.endsWith(".sql")).sort();
  for (const [index, name] of migrationNames.slice(0, 15).entries()) {
    const sql = await readFile(new URL(name, migrationDirectory), "utf8");
    const checksum = createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
    await pool.query(sql);
    await pool.query("INSERT INTO schema_migrations VALUES ($1, $2, $3)", [index + 1, name, checksum]);
  }

  async function project(name: string) {
    const { rows: [{ id }] } = await pool.query<{ id: string }>(`
      INSERT INTO projects (name, description, status, repository_provider, repository_id, repository_name, repository_url, default_branch)
      VALUES ($1, '', 'active', 'github', $2, $1, 'https://example.test/repo', 'main') RETURNING id
    `, [name, randomUUID()]);
    return { id, name, path: `/api/v1/projects/${id}/prompts` };
  }

  async function session(subject: string, projectId?: string, role = "maintainer"): Promise<Session> {
    const userId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(token).digest();
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, $3)", [userId, issuer, subject]);
    await pool.query("INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')", [hash, userId]);
    if (projectId) await pool.query("INSERT INTO project_memberships VALUES ($1, $2, $3)", [projectId, userId, role]);
    return { userId, token };
  }

  const left = await project("R2.5 Project A");
  const right = await project("R2.5 Project B");
  const admin = await session("admin");
  await pool.query("INSERT INTO app_platform_admin (issuer, subject) VALUES ($1, 'admin')", [issuer]);
  const leftOwner = await session("owner-a", left.id);
  const rightOwner = await session("owner-b", right.id);
  const preparer = await session("preparer", left.id, "commenter");
  const reader = await session("reader", left.id, "reader");
  const projectSnapshot = () => pool.query(`
    SELECT (SELECT json_agg(p ORDER BY id) FROM projects p) AS projects,
           (SELECT json_agg(s ORDER BY project_id, position) FROM project_sections s) AS sections,
           (SELECT json_agg(m ORDER BY project_id, user_id) FROM project_memberships m) AS members
  `).then(({ rows }) => rows[0]);
  const before = await projectSnapshot();
  assert.equal(migrationNames[15], "016-prompt-versions.sql");
  assert.deepEqual(await migrate(pool), migrationNames.slice(15));
  assert.deepEqual(await projectSnapshot(), before);
  app = await App.build({ databaseUrl: databaseUrl.href,
    identity: { issuer, appOrigin: origin, clientId: "prompt-test", clientSecret: "prompt-test" },
    repositoryFixtureFile: fileURLToPath(new URL("../../../tools/r1-docker/repositories.json", import.meta.url)),
  });

  async function request(url: string, actor?: Session, method: Method = "GET", payload?: unknown, requestOrigin = origin) {
    return app!.inject({ url, method, headers: {
      origin: requestOrigin, ...(actor && { cookie: `__Host-project_memory_session=${actor.token}` }),
      ...(payload !== undefined && { "content-type": "application/json" }),
    }, payload: payload === undefined ? undefined : JSON.stringify(payload) });
  }

  async function expect(status: number, ...args: Parameters<typeof request>) {
    const response = await request(...args);
    assert.equal(response.statusCode, status, `${args[2] ?? "GET"} ${args[0]} returned ${response.body}`);
    assert.equal(response.headers["cache-control"], "no-store");
    return status === 204 ? undefined : response.json();
  }

  async function create(path: string, actor: Session, kind: "system" | "user", title: string) {
    return expect(201, path, actor, "POST", { kind, title, text: "  Исходный текст 📝\r\n\n" });
  }

  const platformSystem = await create(platform, admin, "system", "Правила платформы");
  await create(platform, admin, "user", "Уточнение платформы");
  const projectSystem = await create(left.path, leftOwner, "system", "Правила проекта");
  await create(left.path, leftOwner, "user", "Уточнение проекта");
  const foreignSystem = await create(right.path, rightOwner, "system", "Другой проект");
  assert.deepEqual((await expect(200, platform, admin)).map(({ kind }: { kind: string }) => kind).sort(), ["system", "user"]);
  assert.deepEqual((await expect(200, left.path, leftOwner)).map(({ kind }: { kind: string }) => kind).sort(), ["system", "user"]);
  await expect(401, platform);
  await expect(403, platform, leftOwner);
  await expect(403, left.path, reader);
  const inaccessible = await expect(404, left.path, admin);
  assert.deepEqual(await expect(404, `/api/v1/projects/${randomUUID()}/prompts`, admin), inaccessible);
  await expect(404, `${left.path}/${foreignSystem.id}`, leftOwner);
  await expect(403, left.path, leftOwner, "POST", { kind: "user", title: "No", text: "Denied" }, issuer);
  await expect(400, left.path, leftOwner, "POST", { kind: "user", title: "No", text: "\n\t " });
  await expect(400, left.path, leftOwner, "POST", { kind: "user", title: "No", text: "Текст с \ud800" });

  const prompt = `${platform}/${platformSystem.id}`;
  const firstVersion = platformSystem.versionId;
  const initial = await expect(200, prompt, admin);
  assert.equal(initial.activeVersionId, null);
  assert.equal(initial.stateVersion, 1);
  assert.equal(initial.versions[0].authorUserId, admin.userId);
  assert.ok(Number.isFinite(Date.parse(initial.versions[0].createdAt)));
  assert.equal((await expect(200, `${prompt}/versions/${firstVersion}`, admin)).text, "  Исходный текст 📝\r\n\n");
  const concurrent = await Promise.all(["Изменение A", "Изменение B"].map((text) =>
    request(`${prompt}/versions`, admin, "POST", { text, expectedVersion: initial.stateVersion })));
  assert.deepEqual(concurrent.map(({ statusCode }) => statusCode).sort(), [201, 409]);
  const secondVersion = concurrent.find(({ statusCode }) => statusCode === 201)!.json().versionId;
  await expect(404, `${prompt}/active`, admin, "PUT", { versionId: projectSystem.versionId, expectedVersion: 2 });
  await expect(204, `${prompt}/active`, admin, "PUT", { versionId: secondVersion, expectedVersion: 2 });
  await expect(409, `${prompt}/active`, admin, "PUT", { versionId: firstVersion, expectedVersion: 2 });
  await expect(204, `${prompt}/active`, admin, "PUT", { versionId: firstVersion, expectedVersion: 3 });
  await expect(204, `${prompt}/active`, admin, "PUT", { versionId: firstVersion.toUpperCase(), expectedVersion: 4 });
  const reactivated = await expect(200, prompt, admin);
  assert.equal(reactivated.activeVersionId, firstVersion);
  assert.equal(reactivated.stateVersion, 4);
  assert.deepEqual(reactivated.versions.map(({ id }: { id: string }) => id), [secondVersion, firstVersion]);
  assert.deepEqual(reactivated.activations.map(({ versionId }: { versionId: string }) => versionId), [firstVersion, secondVersion]);
  assert.equal((await expect(200, `${prompt}/versions/${firstVersion}`, admin)).text, "  Исходный текст 📝\r\n\n");
  await assert.rejects(pool.query("UPDATE prompt_versions SET body = 'changed' WHERE prompt_id = $1", [platformSystem.id]), /immutable/);
  await assert.rejects(pool.query("DELETE FROM prompt_versions WHERE prompt_id = $1", [platformSystem.id]), /immutable/);
  await assert.rejects(pool.query("UPDATE prompt_activation_events SET recorded_at = now() WHERE prompt_id = $1", [platformSystem.id]), /immutable/);

  await expect(403, `${left.path}/preparers/${reader.userId}`, preparer, "PUT");
  await expect(422, `${left.path}/preparers/${rightOwner.userId}`, leftOwner, "PUT");
  await expect(204, `${left.path}/preparers/${preparer.userId}`, leftOwner, "PUT");
  assert.deepEqual(await expect(200, `${left.path}/permissions`, preparer), { canManage: false, canPrepare: true, canApply: false });
  await expect(403, platform, preparer);
  await expect(403, left.path, preparer, "POST", { kind: "system", title: "Denied", text: "Denied" });
  await expect(404, `${left.path}/${projectSystem.id}`, preparer);
  const projectDraft = await create(left.path, preparer, "user", "Черновик проекта");
  const draftPath = `${left.path}/${projectDraft.id}`;
  await expect(403, `${draftPath}/active`, preparer, "PUT", { versionId: projectDraft.versionId, expectedVersion: 1 });
  const ownerVersion = await expect(201, `${draftPath}/versions`, leftOwner, "POST", { text: "Текст сопровождающего", expectedVersion: 1 });
  assert.equal((await expect(200, draftPath, preparer)).versions.length, 1);
  await expect(404, `${draftPath}/versions/${ownerVersion.versionId}`, preparer);
  const draftUpdate = await expect(201, `${draftPath}/versions`, preparer, "POST", { text: "Уточнённый черновик", expectedVersion: 2 });
  await expect(204, `${draftPath}/active`, leftOwner, "PUT", { versionId: draftUpdate.versionId, expectedVersion: 3 });
  await expect(204, `${left.path}/preparers/${preparer.userId}`, leftOwner, "DELETE");
  await expect(403, left.path, preparer);
  assert.equal((await expect(200, draftPath, leftOwner)).versions.length, 3);

  await expect(204, `${platform}/preparers/${preparer.userId}`, admin, "PUT");
  const platformDraft = await create(platform, preparer, "user", "Черновик платформы");
  assert.equal((await expect(200, platform, preparer))[0].id, platformDraft.id);
  await expect(404, prompt, preparer);
  await expect(403, left.path, preparer);
  await expect(204, `${platform}/preparers/${preparer.userId}`, admin, "DELETE");
  await expect(404, `${platform}/${platformDraft.id}`, preparer);
  await expect(204, `${left.path}/preparers/${preparer.userId}`, leftOwner, "PUT");
  await pool.query("DELETE FROM project_memberships WHERE project_id = $1 AND user_id = $2", [left.id, preparer.userId]);
  await expect(404, left.path, preparer);
  await pool.query("INSERT INTO project_memberships VALUES ($1, $2, 'commenter')", [left.id, preparer.userId]);
  await expect(403, left.path, preparer);

  const grants = `${prompt}/versions/${firstVersion}/projects`;
  const available = `${left.path}/available-platform`;
  const apply = (path: string, promptId: string, versionId: string) => `${path}/application/${promptId}/versions/${versionId}`;
  const exact = apply(left.path, platformSystem.id, firstVersion);
  await expect(404, exact, leftOwner);
  await expect(403, `${grants}/${left.id}`, leftOwner, "PUT");
  await expect(404, `${grants}/${randomUUID()}`, admin, "PUT");
  await expect(204, `${grants}/${left.id}`, admin, "PUT");
  await expect(204, `${grants}/${left.id}`, admin, "PUT");
  assert.equal((await expect(200, grants, admin)).length, 1);
  await expect(204, `${prompt}/active`, admin, "PUT", { versionId: secondVersion, expectedVersion: 4 });
  assert.deepEqual((await expect(200, available, leftOwner)).map(({ versionId }: { versionId: string }) => versionId), [firstVersion]);
  assert.equal((await expect(200, exact, leftOwner)).text, "  Исходный текст 📝\r\n\n");
  assert.equal((await expect(200, apply(left.path, projectSystem.id, projectSystem.versionId), leftOwner)).number, 1);
  await expect(403, exact, reader);
  await expect(404, exact, admin);
  await expect(404, exact, rightOwner);
  await expect(404, apply(right.path, platformSystem.id, firstVersion), rightOwner);
  await expect(404, apply(left.path, platformSystem.id, secondVersion), leftOwner);
  await expect(404, apply(left.path, foreignSystem.id, foreignSystem.versionId), leftOwner);
  await expect(204, `${grants}/${left.id}`, admin, "DELETE");
  await expect(404, exact, leftOwner);
  assert.deepEqual(await expect(200, available, leftOwner), []);
  assert.equal((await expect(200, grants, admin))[0].revokedBy, admin.userId);
  await expect(204, `${grants}/${left.id}`, admin, "PUT");
  assert.equal((await expect(200, grants, admin)).length, 2);

  await t.test("platform and project prompt editor flows in Edge", {
    skip: playwright ? false : "Build apps/web and set R25_PROMPTS_TEST_PLAYWRIGHT to playwright-core/index.mjs",
  }, async () => {
    const { checkPromptEditors } = await import(new URL("../../web/test/prompts.browser.mjs", import.meta.url).href);
    await checkPromptEditors({ app, playwright, origin, project: left, admin: admin.token, owner: leftOwner.token, preparer, reader: reader.token });
  });
});
