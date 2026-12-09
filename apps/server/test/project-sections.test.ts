import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ProjectId } from "@project-memory/contracts/ids";
import { DocumentKey, DocumentRevision, DocumentWrite } from "@project-memory/contracts/knowledge";
import { App } from "../src/bootstrap/App.ts";
import { CommentRepository } from "../src/comments/CommentRepository.ts";
import { CommentService } from "../src/comments/CommentService.ts";
import { migrate } from "../src/db/Migrations.ts";
import { createPool } from "../src/db/Pool.ts";
import { DocumentRepository } from "../src/documents/DocumentRepository.ts";
import { DocumentService } from "../src/documents/DocumentService.ts";

const database = process.env.R24_SECTIONS_TEST_DATABASE_URL;
const playwright = process.env.R24_SECTIONS_TEST_PLAYWRIGHT;
const origin = "https://r24-sections.example.test";
const issuer = "https://r24-identity.example.test";
const migration = "015-project-sections.sql";
const migrationDirectory = new URL("../migrations/", import.meta.url);
const architectureKey = DocumentKey.parse("system/design");
const architectureA = "# Архитектура\n\n## Загрузка\n\nРаботает исходная очередь.";
const architectureB = "# Архитектура\n\n## Очередь\n\nРаботает исправленная очередь.";
const sectionAnchor = { id: "загрузка", quote: "Работает исходная очередь." };
const commentBody = "Уточнить порядок загрузки.";
const defaults = [
  { key: "documentation", title: "Документация", archived: false },
  { key: "description", title: "Описание", archived: false },
  { key: "architecture", title: "Архитектура", archived: false },
];

test("R2.4 upgrades existing projects and manages sections without changing revision addresses", {
  skip: database ? false : "Set R24_SECTIONS_TEST_DATABASE_URL to an isolated local PostgreSQL database",
}, async (t) => {
  assert.ok(database);
  const schema = `r24_sections_${randomBytes(8).toString("hex")}`;
  const url = new URL(database);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPool(url.href);
  let app: Awaited<ReturnType<typeof App.build>> | undefined;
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
  const baseline = migrationNames.slice(0, 14);
  assert.equal(baseline.length, 14);
  for (const [index, name] of baseline.entries()) {
    const sql = await readFile(new URL(name, migrationDirectory), "utf8");
    const checksum = createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
    await pool.query(sql);
    await pool.query("INSERT INTO schema_migrations VALUES ($1, $2, $3)", [index + 1, name, checksum]);
  }

  async function createProject(name: string) {
    const { rows: [project] } = await pool.query<{ id: string }>(`
      INSERT INTO projects
        (name, description, status, repository_provider, repository_id, repository_name, repository_url, default_branch)
      VALUES ($1, '', 'active', 'github', $2, $1, 'https://example.invalid/repository', 'main') RETURNING id
    `, [name, randomUUID()]);
    return ProjectId.parse(project.id);
  }

  async function session(subject: string, projectId: ProjectId, role: "maintainer" | "reader") {
    const userId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(token).digest();
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, $3)", [userId, issuer, subject]);
    await pool.query("INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')", [hash, userId]);
    await pool.query("INSERT INTO project_memberships VALUES ($1, $2, $3)", [projectId, userId, role]);
    return { userId, platformAdmin: false, token };
  }

  const documents = new DocumentService(new DocumentRepository(pool));
  const comments = new CommentService(documents, new CommentRepository());
  type Session = Awaited<ReturnType<typeof session>>;
  function published(projectId: ProjectId, actor: Session, key: DocumentKey, kind: DocumentWrite["kind"], markdown: string,
    expectedRevisionId: DocumentWrite["expectedRevisionId"] = null) {
    return documents.withAccess(actor, projectId, async (access) => {
      const input = DocumentWrite.parse({ projectId, key, kind, expectedRevisionId, markdown, origin: "manual",
        state: { role: "fact", verification: "unverified" }, sources: [], codeSymbols: [] });
      const result = await documents.write(access, key, input, "published");
      assert.equal(result.status, "accepted");
      return result.revision;
    });
  }

  async function seedArchitecture(projectId: ProjectId, actor: Session) {
    const first = await published(projectId, actor, architectureKey, "architecture", architectureA);
    const comment = await documents.withAccess(actor, projectId, (access) =>
      comments.add(access, architectureKey, { revisionId: first.id, section: sectionAnchor, body: commentBody }));
    const latest = await published(projectId, actor, architectureKey, "architecture", architectureB, first.id);
    const resolved = await documents.withAccess(actor, projectId, (access) =>
      comments.transition(access, architectureKey, comment.id, { expectedVersion: comment.version, resolvedInRevisionId: latest.id }));
    return { first, latest, resolved };
  }

  const legacy = await createProject("R2.4 Legacy");
  const maintainer = await session("legacy-maintainer", legacy, "maintainer");
  const reader = await session("legacy-reader", legacy, "reader");
  await published(legacy, maintainer, DocumentKey.parse("capture/start"), "overview", "# Текущий обзор");
  await published(legacy, maintainer, DocumentKey.parse("guide/setup"), "requirements", "# Справка");
  const { first, latest, resolved } = await seedArchitecture(legacy, maintainer);
  const snapshot = async () => {
    const result = await pool.query(`
      SELECT (SELECT json_agg(d ORDER BY d.key) FROM documents d WHERE d.project_id = $1) AS documents,
             (SELECT jsonb_agg(to_jsonb(r) - 'recorded_by_ci_run_id' ORDER BY r.id)
              FROM document_revisions r WHERE r.project_id = $1) AS revisions,
             (SELECT json_agg(c ORDER BY c.id) FROM document_comments c WHERE c.project_id = $1) AS comments
    `, [legacy]);
    return result.rows[0];
  };
  const before = await snapshot();
  const pendingMigrations = migrationNames.slice(baseline.length);
  assert.equal(pendingMigrations[0], migration);
  assert.deepEqual(await Promise.all([migrate(pool), migrate(pool)]).then((runs) => runs.filter((run) => run.length)), [pendingMigrations]);
  assert.deepEqual(await snapshot(), before);
  const unexpectedCiRecorder = await pool.query(
    "SELECT 1 FROM document_revisions WHERE project_id = $1 AND recorded_by_ci_run_id IS NOT NULL", [legacy]);
  assert.equal(unexpectedCiRecorder.rowCount, 0);
  app = await App.build({ databaseUrl: url.href,
    identity: { issuer, appOrigin: origin, clientId: "sections-test", clientSecret: "sections-test" },
    repositoryFixtureFile: fileURLToPath(new URL("../../../tools/r1-docker/repositories.json", import.meta.url)),
  });

  async function request(url: string, actor: Session | undefined, status: number, method: "GET" | "POST" | "PATCH" | "PUT" = "GET",
    payload?: unknown, requestOrigin = origin) {
    const response = await app!.inject({
      url, method, headers: {
        origin: requestOrigin, ...(actor && { cookie: `__Host-project_memory_session=${actor.token}` }),
        ...(payload !== undefined && { "content-type": "application/json" }),
      },
      payload: JSON.stringify(payload),
    });
    assert.equal(response.statusCode, status, `${method} ${url} returned ${response.body}`);
    assert.equal(response.headers["cache-control"], "no-store");
    return status === 204 ? undefined : response.json();
  }

  const fresh = await createProject("R2.4 Fresh");
  const freshMaintainer = await session("fresh-maintainer", fresh, "maintainer");
  const freshReader = await session("fresh-reader", fresh, "reader");
  const legacyPath = `/api/v1/projects/${legacy}`;
  const path = `${legacyPath}/sections`;
  const document = `${legacyPath}/documents/${encodeURIComponent(architectureKey)}`;
  const binding = `${path}/bindings/${encodeURIComponent(architectureKey)}`;
  assert.deepEqual(await request(`/api/v1/projects/${fresh}/sections`, freshReader, 200),
    { canManage: false, sections: defaults.map((section) => ({ ...section, documentKeys: [] })) });
  assert.deepEqual(await request(path, maintainer, 200), {
    canManage: true, sections: defaults.map((section, index) => ({
      ...section, documentKeys: [["guide/setup"], ["capture/start"], [architectureKey]][index],
    })),
  });
  const hidden = await request(path, freshMaintainer, 404);
  assert.deepEqual(hidden, await request(`/api/v1/projects/${randomUUID()}/sections`, freshMaintainer, 404));
  await request(path, undefined, 401);
  await request(path, reader, 403, "POST", { title: "Denied" });
  await request(path, maintainer, 403, "POST", { title: "Denied" }, issuer);
  await request(path, maintainer, 400, "POST", { title: "     " });
  const { key: foreignSection } = await request(`/api/v1/projects/${fresh}/sections`, freshMaintainer, 201, "POST", { title: "Other project" });
  await request(binding, maintainer, 404, "PUT", { sectionKey: foreignSection });

  const { key: extra } = await request(path, maintainer, 201, "POST", { title: "Диагностика" });
  await request(`${path}/${extra}`, maintainer, 204, "PATCH", { title: "Устройство" });
  await request(`${path}/order`, maintainer, 409, "PUT", { keys: [extra, extra, "description", "architecture"] });
  const order = [extra, "description", "documentation", "architecture"];
  await request(`${path}/order`, maintainer, 204, "PUT", { keys: order });
  await request(binding, reader, 403, "PUT", { sectionKey: extra });
  await request(binding, maintainer, 204, "PUT", { sectionKey: null });
  assert.ok((await request(path, reader, 200)).sections.every((section: { documentKeys: string[] }) => !section.documentKeys.includes(architectureKey)));
  await request(binding, maintainer, 204, "PUT", { sectionKey: extra });
  const reorganized = await request(path, reader, 200);
  assert.equal(reorganized.canManage, false);
  assert.deepEqual(reorganized.sections.map((section: { key: string }) => section.key), order);
  assert.deepEqual(reorganized.sections[0], { key: extra, title: "Устройство", archived: false, documentKeys: [architectureKey] });
  assert.deepEqual(await snapshot(), before);

  const proposalBody = {
    expectedRevisionId: latest.id, kind: "architecture", origin: "manual",
    state: { role: "proposal", verification: "unverified" }, markdown: "# Предлагаемое исправление",
    sources: [], codeSymbols: [], authorUserId: maintainer.userId,
  };
  await request(`${document}/proposals`, reader, 403, "POST", proposalBody);
  await request(`${document}/proposals`, maintainer, 409, "POST", { ...proposalBody, expectedRevisionId: first.id });
  const { revision: proposal } = await request(`${document}/proposals`, maintainer, 201, "POST", proposalBody);
  assert.equal(proposal.previousRevisionId, latest.id);
  assert.equal((await request(`${document}/proposals`, maintainer, 200, "POST", proposalBody)).revision.id, proposal.id);
  assert.equal((await request(document, reader, 200)).id, latest.id);
  await request(`${document}?revisionId=${proposal.id}`, reader, 404);

  await request(`${path}/${extra}/archive`, reader, 403, "POST");
  await request(`${path}/${extra}/archive`, maintainer, 204, "POST");
  await request(`${path}/${extra}/archive`, maintainer, 204, "POST");
  await request(binding, maintainer, 404, "PUT", { sectionKey: extra });
  await request(`${path}/description`, maintainer, 204, "PATCH", { title: "Профиль" });
  await request(`${path}/architecture/archive`, maintainer, 204, "POST");
  const archived = await request(path, maintainer, 200);
  assert.ok(archived.sections.some((section: { key: string; archived: boolean }) => section.key === extra && section.archived));
  await pool.query("SELECT install_standard_project_sections($1)", [legacy]);
  assert.deepEqual(await migrate(pool), []);
  assert.deepEqual(await request(path, maintainer, 200), archived);
  assert.ok((await request(path, reader, 200)).sections.every((section: { archived: boolean }) => !section.archived));
  assert.equal((await request(document, reader, 200)).id, latest.id);
  assert.deepEqual((await request(`${document}/history`, reader, 200)).map(({ id }: { id: string }) => id), [latest.id, first.id]);
  assert.equal((await request(`${document}?revisionId=${first.id}`, reader, 200)).markdown, architectureA);
  const navigation = await request(`${document}/navigation?revisionId=${first.id}`, reader, 200);
  assert.ok(navigation.headings.some(({ id }: { id: string }) => id === sectionAnchor.id));
  assert.deepEqual((await request(`${document}/comments?revisionId=${first.id}`, reader, 200)).comments, [resolved]);

  await t.test("Edge uses the section editor and retains exact comment links after archive", {
    skip: playwright ? false : "Build apps/web and set R24_SECTIONS_TEST_PLAYWRIGHT to playwright-core/index.mjs",
  }, async () => {
    await published(fresh, freshMaintainer, DocumentKey.parse("brief/start"), "overview", "# Обзор из стабильного ключа");
    const fixture = await seedArchitecture(fresh, freshMaintainer);
    const { checkSectionEditor } = await import(new URL("../../web/test/project-sections.browser.mjs", import.meta.url).href);
    await checkSectionEditor({ app, playwright, origin, projectId: fresh, key: architectureKey,
      firstId: fixture.first.id, latestId: fixture.latest.id, maintainer: freshMaintainer.token, reader: freshReader.token });
  });
});
