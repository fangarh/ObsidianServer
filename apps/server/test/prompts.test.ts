import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ModelPromptPurpose, documentationIntegrationsPrompt, documentationIntegrationsStepsPrompt,
  documentationWorkflowsPrompt, documentationWorkflowsStepsPrompt,
} from "@project-memory/contracts/prompts";
import type { FastifyInstance } from "fastify";
import { App } from "../src/bootstrap/App.ts";
import { migrate } from "../src/db/Migrations.ts";
import { createPool } from "../src/db/Pool.ts";
import { seedModelPrompts, selectModelPrompt, selectModelPromptVersion } from "../src/prompts/ModelPrompts.ts";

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
  async function applyBaseline(from: number, through: number) {
    for (const [index, name] of migrationNames.slice(from, through).entries()) {
      const sql = await readFile(new URL(name, migrationDirectory), "utf8");
      const checksum = createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
      await pool.query(sql);
      await pool.query("INSERT INTO schema_migrations VALUES ($1, $2, $3)", [from + index + 1, name, checksum]);
    }
  }
  await applyBaseline(0, 15);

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
  await applyBaseline(15, 21);
  const { rows: [{ id: existingPromptId }] } = await pool.query(`
    INSERT INTO prompts (kind, title, created_by) VALUES ('system', 'Existing platform prompt', $1) RETURNING id
  `, [admin.userId]);
  const { rows: [{ id: existingVersionId }] } = await pool.query(`
    INSERT INTO prompt_versions (prompt_id, number, body, author_user_id)
    VALUES ($1, 1, 'Existing immutable text', $2) RETURNING id
  `, [existingPromptId, admin.userId]);
  await pool.query("UPDATE prompts SET state_version = 2, active_version_id = $2 WHERE id = $1", [existingPromptId, existingVersionId]);
  await pool.query(`
    INSERT INTO prompt_activation_events (prompt_id, state_version, version_id, actor_user_id)
    VALUES ($1, 2, $2, $3)
  `, [existingPromptId, existingVersionId, admin.userId]);
  assert.equal(migrationNames[21], "022-model-prompts.sql");
  await applyBaseline(21, 22);
  const { rows: [{ id: incumbentId }] } = await pool.query<{ id: string }>(`
    INSERT INTO prompts (kind, title, purpose)
    VALUES ('system', 'Existing repository refresh profile', 'repository-refresh-v1') RETURNING id
  `);
  const { rows: [incumbentDefault, incumbentEdit] } = await pool.query<{ id: string }>(`
    INSERT INTO prompt_versions (prompt_id, number, body, author_user_id)
    VALUES ($1, 1, 'Incumbent default', NULL), ($1, 2, 'Incumbent active edit', $2) RETURNING id
  `, [incumbentId, admin.userId]);
  await pool.query("UPDATE prompts SET state_version = 3, active_version_id = $2 WHERE id = $1", [incumbentId, incumbentEdit.id]);
  await pool.query(`
    INSERT INTO prompt_activation_events (prompt_id, state_version, version_id, previous_version_id, actor_user_id)
    VALUES ($1, 1, $2, NULL, NULL), ($1, 3, $3, $2, $4)
  `, [incumbentId, incumbentDefault.id, incumbentEdit.id, admin.userId]);
  await pool.query(`
    INSERT INTO prompt_project_assignments (prompt_id, version_id, project_id, granted_by) VALUES ($1, $2, $3, $4)
  `, [incumbentId, incumbentDefault.id, right.id, admin.userId]);
  assert.equal(migrationNames[22], "023-documentation-prompts.sql");
  assert.equal(migrationNames[25], "026-documentation-step-prompts.sql");
  assert.deepEqual(await migrate(pool), migrationNames.slice(22));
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
  const platformPrompts: { id: string; kind: string; purpose?: string; activeVersionId: string; stateVersion: number }[] =
    await expect(200, platform, admin);
  assert.deepEqual(platformPrompts.filter(({ purpose }) => !purpose).map(({ kind }) => kind).sort(), ["system", "system", "user"]);
  const existing = await expect(200, `${platform}/${existingPromptId}`, admin);
  assert.equal(existing.purpose, undefined);
  assert.equal(existing.activeVersionId, existingVersionId);
  assert.equal(existing.versions[0].authorUserId, admin.userId);
  assert.equal(existing.activations[0].actorUserId, admin.userId);
  assert.equal((await expect(200, `${platform}/${existingPromptId}/versions/${existingVersionId}`, admin)).text,
    "Existing immutable text");
  const incumbent = await expect(200, `${platform}/${incumbentId}`, admin);
  assert.equal(incumbent.purpose, "repository-refresh-v1");
  assert.equal(incumbent.activeVersionId, incumbentEdit.id);
  assert.deepEqual(incumbent.versions.map(({ id }: { id: string }) => id), [incumbentEdit.id, incumbentDefault.id]);
  assert.deepEqual(incumbent.activations.map(({ versionId }: { versionId: string }) => versionId), [incumbentEdit.id, incumbentDefault.id]);
  assert.equal((await expect(200, `${platform}/${incumbentId}/versions/${incumbentDefault.id}/projects`, admin))[0].projectId, right.id);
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

  await t.test("system seeds are active, immutable, attributable and safe to reseed after activation", async () => {
    const seeded = platformPrompts.filter(({ purpose }) => purpose);
    assert.deepEqual(seeded.map(({ purpose }) => purpose).sort(), [...ModelPromptPurpose.options].sort());
    const model = seeded.find(({ purpose }) => purpose === "repository-bootstrap")!;
    const path = `${platform}/${model.id}`;
    const first = await expect(200, `${path}/versions/${model.activeVersionId}`, admin);
    const history = await expect(200, path, admin);
    assert.equal(first.authorUserId, null);
    assert.equal(first.number, 1);
    assert.equal(history.purpose, model.purpose);
    assert.deepEqual(history.versions.map(({ id, authorUserId }: { id: string; authorUserId: string | null }) =>
      [id, authorUserId]), [[model.activeVersionId, null]]);
    assert.equal(history.activations[0].actorUserId, null);
    assert.equal(history.activations[0].versionId, first.id);
    await expect(404, path, leftOwner);
    await expect(400, platform, admin, "POST", { kind: "system", title: "Conflicting purpose", text: "Test", purpose: model.purpose });
    await assert.rejects(pool.query("UPDATE prompt_versions SET body = 'changed' WHERE id = $1", [first.id]),
      { code: "55000" });

    const text = "Editable model instructions";
    const edited = await expect(201, `${path}/versions`, admin, "POST", { expectedVersion: model.stateVersion, text });
    await expect(204, `${path}/active`, admin, "PUT", { expectedVersion: model.stateVersion + 1, versionId: edited.versionId });
    const updated = await expect(200, path, admin);
    await Promise.all([seedModelPrompts(pool), seedModelPrompts(pool)]);
    assert.deepEqual(await expect(200, path, admin), updated);
    assert.equal(updated.versions[0].authorUserId, admin.userId);
    assert.equal(updated.activations[0].actorUserId, admin.userId);
    const client = await pool.connect();
    try {
      assert.deepEqual(await selectModelPrompt(client, "repository-bootstrap"), { versionId: edited.versionId, text });
      assert.deepEqual(await selectModelPromptVersion(client, "repository-bootstrap", first.id), { versionId: first.id, text: first.text });
      await assert.rejects(selectModelPromptVersion(client, "repository-refresh", first.id), /Pinned model prompt unavailable/);
      await assert.rejects(selectModelPromptVersion(client, "repository-bootstrap", projectSystem.versionId),
        /Pinned model prompt unavailable/);
    } finally {
      client.release();
    }
  });

  await t.test("Documentation defaults have independent version histories and support rollback", async () => {
    const defaults = [
      ["documentation-workflows", documentationWorkflowsPrompt],
      ["documentation-integrations", documentationIntegrationsPrompt],
      ["documentation-workflows-steps", documentationWorkflowsStepsPrompt],
      ["documentation-integrations-steps", documentationIntegrationsStepsPrompt],
    ] as const;
    const client = await pool.connect();
    try {
      for (const [purpose, initialText] of defaults) {
        const model = platformPrompts.find((prompt) => prompt.purpose === purpose)!;
        const path = `${platform}/${model.id}`;
        const initial = { versionId: model.activeVersionId, text: initialText };
        assert.deepEqual(await selectModelPrompt(client, purpose), initial);
        const draft = await expect(201, `${path}/versions`, admin, "POST", {
          expectedVersion: model.stateVersion, text: `Edited ${purpose}`,
        });
        assert.deepEqual(await selectModelPrompt(client, purpose), initial);
        await expect(204, `${path}/active`, admin, "PUT", { expectedVersion: model.stateVersion + 1, versionId: draft.versionId });
        assert.deepEqual(await selectModelPrompt(client, purpose), { versionId: draft.versionId, text: `Edited ${purpose}` });
        assert.deepEqual(await selectModelPromptVersion(client, purpose, initial.versionId), initial);
        for (const [otherPurpose, otherText] of defaults) {
          if (otherPurpose === purpose) continue;
          const other = platformPrompts.find((prompt) => prompt.purpose === otherPurpose)!;
          assert.deepEqual(await selectModelPrompt(client, otherPurpose), { versionId: other.activeVersionId, text: otherText });
          await assert.rejects(selectModelPromptVersion(client, otherPurpose, draft.versionId), /Pinned model prompt unavailable/);
        }
        await expect(204, `${path}/active`, admin, "PUT", { expectedVersion: model.stateVersion + 2, versionId: initial.versionId });
        assert.deepEqual(await selectModelPrompt(client, purpose), initial);
      }
    } finally {
      client.release();
    }
  });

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
