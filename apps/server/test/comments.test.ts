import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ProjectId } from "@project-memory/contracts/ids";
import { DocumentComment, DocumentCommentList, DocumentCommentThread, DocumentKey, DocumentRevision, DocumentWrite } from "@project-memory/contracts/knowledge";
import { App } from "../src/bootstrap/App.ts";
import { migrate } from "../src/db/Migrations.ts";
import { createPool } from "../src/db/Pool.ts";
import { DocumentRepository } from "../src/documents/DocumentRepository.ts";
import { DocumentService } from "../src/documents/DocumentService.ts";

const database = process.env.R23_COMMENTS_TEST_DATABASE_URL;
const options = { skip: database ? false : "Set R23_COMMENTS_TEST_DATABASE_URL to an isolated PostgreSQL 19 test database" };
const migrations = new URL("../migrations/", import.meta.url);
const issuer = "https://issuer.example.invalid";
const origin = "https://app.example.invalid";
const key = DocumentKey.parse("architecture/backend");
const missingProject = { status: 404, body: { error: "Project not found" } };
const missingDocument = { status: 404, body: { error: "Document not found" } };
const missingComment = { status: 404, body: { error: "Comment not found" } };
const write = { kind: "architecture", origin: "manual", state: { role: "fact", verification: "unverified" },
  sources: [], codeSymbols: [] } as const;

test("R2.3 comments over HTTP on a clean PostgreSQL schema", options, (t) => checkComments(t, false));
test("R2.3 comments over HTTP after 008 with existing published documents", options, (t) => checkComments(t, true));

async function checkComments(t: TestContext, upgrade: boolean) {
  assert.ok(database);
  const schema = `comments_test_${randomBytes(8).toString("hex")}`;
  const url = new URL(database);
  url.searchParams.set("options", `-c search_path=${schema}`);
  url.searchParams.set("application_name", schema);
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

  if (upgrade) {
    await pool.query("CREATE TABLE schema_migrations (version bigint PRIMARY KEY, name text NOT NULL, checksum text NOT NULL)");
    const baseline = (await readdir(migrations)).filter((name) => /^00[1-8]-.*\.sql$/.test(name)).sort();
    assert.equal(baseline.length, 8);
    for (const [index, name] of baseline.entries()) {
      const sql = await readFile(new URL(name, migrations), "utf8");
      const checksum = createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
      await pool.query(sql);
      await pool.query("INSERT INTO schema_migrations VALUES ($1, $2, $3)", [index + 1, name, checksum]);
    }
  } else {
    assert.ok((await migrate(pool)).includes("009-document-comments.sql"));
  }

  async function createProject(name: string) {
    const { rows: [project] } = await pool.query<{ id: string }>(`
      INSERT INTO projects
        (name, description, status, repository_provider, repository_id, repository_name, repository_url, default_branch)
      VALUES ($1, '', 'active', 'github', $2, $1, 'https://example.invalid/repository', 'main') RETURNING id
    `, [name, randomUUID()]);
    return ProjectId.parse(project.id);
  }

  async function session(subject: string, projectId?: string, role?: "reader" | "commenter" | "maintainer") {
    const userId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(token).digest();
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, $3)", [userId, issuer, subject]);
    await pool.query(`INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')`,
      [hash, userId]);
    if (projectId && role) await pool.query("INSERT INTO project_memberships VALUES ($1, $2, $3)", [projectId, userId, role]);
    return { userId, cookie: `__Host-project_memory_session=${token}` };
  }

  const projectId = await createProject("Comments");
  const otherProjectId = await createProject("Private notes");
  const maintainer = await session("maintainer", projectId, "maintainer");
  const commenter = await session("commenter", projectId, "commenter");
  const reader = await session("reader", projectId, "reader");
  const admin = await session("admin");
  const otherMaintainer = await session("other-maintainer", otherProjectId, "maintainer");
  await pool.query("INSERT INTO app_platform_admin (issuer, subject) VALUES ($1, 'admin')", [issuer]);

  const markdownA = [
    "# Каталог", "", "## Загрузка", "", "Ручной режим.", "",
    "## Загрузка", "", "**Каталог** обновляется при запуске. [Справка][docs] содержит детали.", "",
    "> ### Внутри", "> Задача выполняется один раз.", "",
    "## Диагностика", "", "Здесь хранится журнал.", "", "[docs]: https://example.invalid/guide",
  ].join("\n");

  async function baselineSnapshot() {
    return {
      migrations: (await pool.query("SELECT * FROM schema_migrations WHERE version <= 8 ORDER BY version")).rows,
      documents: (await pool.query("SELECT * FROM documents ORDER BY project_id, key")).rows,
      revisions: (await pool.query(`
        SELECT project_id, key, id, previous_revision_id, status, kind, origin, role, verification, content,
          fingerprint, recorded_by, created_at, author_user_id FROM document_revisions ORDER BY project_id, key, id
      `)).rows,
      memberships: (await pool.query("SELECT * FROM project_memberships ORDER BY project_id, user_id")).rows,
    };
  }

  let older: DocumentRevision | undefined;
  let legacyA: DocumentRevision | undefined;
  if (upgrade) {
    const documents = new DocumentService(new DocumentRepository(pool));
    const publishBeforeUpgrade = (markdown: string, expectedRevisionId: DocumentRevision["id"] | null) =>
      documents.withAccess({ userId: maintainer.userId, platformAdmin: false }, projectId, async (access) => {
        const input = DocumentWrite.parse({ ...write, projectId, key, markdown, expectedRevisionId });
        const result = await documents.write(access, key, { ...input, authorUserId: commenter.userId }, "published");
        if (result.status !== "accepted") throw new Error("Could not seed the 008 document");
        return result.revision;
      });
    older = await publishBeforeUpgrade("# Первая редакция", null);
    legacyA = await publishBeforeUpgrade(markdownA, older.id);
  }
  const original = await baselineSnapshot();
  app = await App.build({ databaseUrl: url.href, identity: { issuer, appOrigin: origin, clientId: "comments", clientSecret: "comments" },
    repositoryFixtureFile: fileURLToPath(new URL("../../../tools/r1-docker/repositories.json", import.meta.url)) });
  assert.deepEqual(await baselineSnapshot(), original);
  assert.deepEqual(await migrate(pool), []);
  const endpoint = await app.listen({ host: "127.0.0.1", port: 0 });

  async function request(path: string, actor?: typeof maintainer, method = "GET", body?: unknown, requestOrigin = origin) {
    const headers: Record<string, string> = { Origin: requestOrigin };
    if (actor) headers.Cookie = actor.cookie;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${endpoint}${path}`, { method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    if (path.includes("/comments")) assert.equal(response.headers.get("Cache-Control"), "no-store");
    return { status: response.status, body: response.status === 204 ? undefined : await response.json() };
  }

  const project = `/api/v1/projects/${projectId}`;
  const otherProject = `/api/v1/projects/${otherProjectId}`;
  const document = `${project}/documents/${encodeURIComponent(key)}`;
  const otherDocument = `${otherProject}/documents/${encodeURIComponent(key)}`;
  const otherKey = `${project}/documents/architecture-other`;
  const comments = `${document}/comments`;

  async function publish(path: string, markdown: string, expectedRevisionId: string | null = null,
    actor = maintainer, kind = "architecture") {
    const result = await request(path, actor, "PUT", { ...write, kind, expectedRevisionId, markdown });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return DocumentRevision.parse(result.body.revision);
  }

  async function list(actor: typeof maintainer, revisionId?: string) {
    const response = await request(revisionId ? `${comments}?revisionId=${revisionId}` : comments, actor);
    assert.equal(response.status, 200);
    return DocumentCommentList.parse(response.body);
  }

  const earlier = older ?? await publish(document, "# Первая редакция");
  const a = legacyA ?? await publish(document, markdownA, earlier.id);
  const foreign = await publish(otherDocument, "# Чужой проект", null, otherMaintainer);
  const another = await publish(otherKey, "# Другой документ");
  assert.equal((await request("/health/ready")).status, 200);
  assert.deepEqual(await list(reader), { comments: [], permissions: { canCreate: false, canResolve: false } });
  assert.deepEqual((await list(commenter)).permissions, { canCreate: true, canResolve: false });
  assert.deepEqual((await list(maintainer)).permissions, { canCreate: true, canResolve: true });
  assert.equal((await request(comments)).status, 401);
  assert.deepEqual(await request(comments, admin), missingProject);
  assert.deepEqual(await request(`${otherDocument}/comments?revisionId=garbage`, reader), missingProject);
  assert.deepEqual(await request(`/api/v1/projects/${randomUUID()}/documents/${encodeURIComponent(key)}/comments`, reader), missingProject);
  assert.deepEqual(await request(`${project}/documents/absent/comments`, reader), missingDocument);

  const section = { id: "загрузка-2", quote: "Каталог   обновляется\n при запуске." };
  const anchorWrite = { revisionId: a.id, body: "Уточните способ загрузки.", section };
  const add = (input: unknown, actor = commenter) => request(comments, actor, "POST", input);
  assert.equal((await add(anchorWrite, reader)).status, 403);
  assert.equal((await request(comments, commenter, "POST", anchorWrite, "https://bad.example.invalid")).status, 403);
  for (const invalid of [{ ...anchorWrite, authorUserId: admin.userId }, { ...anchorWrite, markdown: "# Patch" },
    { ...anchorWrite, body: "  " }, { ...anchorWrite, body: "x".repeat(4001) }, { ...anchorWrite, section: { id: section.id } }]) {
    assert.equal((await add(invalid)).status, 400);
  }

  const proposal = await request(`${document}/proposals`, maintainer, "POST", {
    ...write, expectedRevisionId: a.id, markdown: "# Новая структура\n\n## Загрузка\n\nИсправленная инструкция.",
  });
  assert.equal(proposal.status, 201);
  const proposalRevision = DocumentRevision.parse(proposal.body.revision);
  assert.deepEqual(await add({ ...anchorWrite, revisionId: proposalRevision.id }, maintainer), missingDocument);
  assert.deepEqual(await request(`${comments}?revisionId=${proposalRevision.id}`, reader), missingDocument);
  assert.deepEqual(await request(`${comments}?revisionId=${proposalRevision.id}`, maintainer), missingDocument);
  assert.deepEqual(await add({ ...anchorWrite, revisionId: another.id }), missingDocument);
  assert.deepEqual(await add({ ...anchorWrite, revisionId: foreign.id }), missingDocument);

  for (const invalidSection of [{ ...section, id: "загрузка" }, { ...section, id: "неизвестно" },
    { ...section, quote: "Здесь хранится журнал." }, { ...section, quote: "Ручной режим." },
    { ...section, quote: "**Каталог** обновляется при запуске." }]) {
    assert.equal((await add({ ...anchorWrite, section: invalidSection })).status, 422);
  }

  const added = await add(anchorWrite);
  assert.equal(added.status, 201);
  const initial = DocumentCommentThread.parse(added.body);
  assert.deepEqual(initial.anchor, { projectId, key, revisionId: a.id, section });
  assert.equal(initial.authorUserId, commenter.userId);
  assert.equal(initial.body, anchorWrite.body);
  assert.equal(initial.status, "open");
  assert.equal(initial.version, 0);
  assert.deepEqual(initial.history, []);
  assert.equal(DocumentComment.parse({ id: initial.id, anchor: initial.anchor, body: initial.body, status: "open" }).status, "open");
  const idPath = `${comments}/${initial.id}`;
  assert.deepEqual(await request(idPath, reader), { status: 200, body: initial });
  assert.deepEqual(await request(`${otherKey}/comments/${initial.id}`, reader), missingComment);
  assert.deepEqual(await request(`${otherDocument}/comments/${initial.id}`, reader), missingProject);
  const onlyDocument = await add({ revisionId: a.id, body: "Проверьте документ целиком." }, maintainer);
  assert.equal(onlyDocument.status, 201);
  assert.equal(DocumentCommentThread.parse(onlyDocument.body).anchor.section, undefined);
  assert.equal((await add({ revisionId: a.id, body: "Вложенный абзац", section: {
    id: "загрузка-2", quote: "Справка содержит детали. Внутри Задача выполняется один раз.",
  } })).status, 201);
  assert.equal((await list(reader, a.id)).comments.length, 3);
  assert.deepEqual((await list(reader, earlier.id)).comments, []);

  const resolve = (resolvedInRevisionId: string, expectedVersion = 0, actor = maintainer) =>
    request(`${idPath}/resolve`, actor, "POST", { expectedVersion, resolvedInRevisionId });
  const reopen = (expectedVersion: number, actor = maintainer) => request(`${idPath}/reopen`, actor, "POST", { expectedVersion });
  for (const id of [a.id, earlier.id, proposalRevision.id, another.id, foreign.id, randomUUID()]) {
    assert.deepEqual(await resolve(id), { status: 422, body: { error: "Correction must be a later published revision of this document" } });
  }
  assert.equal((await reopen(0)).status, 409);
  assert.equal((await resolve(proposalRevision.id, 0, commenter)).status, 403);
  assert.equal((await resolve(proposalRevision.id, 0, reader)).status, 403);
  assert.deepEqual(await resolve(proposalRevision.id, 0, admin), missingProject);
  assert.deepEqual(await request(idPath, reader), { status: 200, body: initial });

  const b = await publish(document, proposalRevision.markdown, a.id, maintainer, "requirements");
  const c = await publish(document, "# Третья редакция", b.id);
  assert.notEqual(b.id, proposalRevision.id);
  assert.deepEqual((await list(reader, c.id)).comments, []);
  assert.equal((await list(reader)).comments.length, 3);
  assert.deepEqual((await request(`${document}?revisionId=${a.id}`, reader)).body, a);
  const oldNavigation = await request(`${document}/navigation?revisionId=${a.id}`, reader);
  assert.equal(oldNavigation.body.headings.find(({ id }: { id: string }) => id === section.id).line, 7);

  const observer = await pool.connect();
  let blocked = 0;
  let attempts: Promise<Awaited<ReturnType<typeof request>>[]> | undefined;
  try {
    await observer.query("BEGIN");
    await observer.query("SELECT 1 FROM document_comments WHERE (project_id, key, id) = ($1, $2, $3) FOR NO KEY UPDATE",
      [projectId, key, initial.id]);
    attempts = Promise.all([resolve(b.id), resolve(b.id)]);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      await observer.query("SELECT pg_stat_clear_snapshot()");
      const { rows: [{ count }] } = await observer.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = $1 AND cardinality(pg_blocking_pids(pid)) > 0
      `, [schema]);
      blocked = count;
      if (blocked === 2) break;
      await delay(25);
    }
    assert.deepEqual(await request(idPath, reader), { status: 200, body: initial });
  } finally {
    await observer.query("ROLLBACK");
    observer.release();
  }
  assert.ok(attempts);
  const outcomes = (await attempts).sort((a, b) => a.status - b.status);
  assert.equal(blocked, 2);
  assert.deepEqual(outcomes.map(({ status }) => status), [200, 409]);
  const closed = DocumentCommentThread.parse(outcomes[0].body);
  assert.equal(closed.status, "resolved");
  assert.equal(closed.version, 1);
  assert.equal(closed.resolvedInRevisionId, b.id);
  assert.deepEqual(closed.history, [{ action: "resolved", actorUserId: maintainer.userId, version: 1,
    createdAt: closed.history[0].createdAt, resolvedInRevisionId: b.id }]);
  assert.deepEqual(await request(`${document}?revisionId=${b.id}`, reader), { status: 200, body: b });
  assert.equal((await reopen(1, commenter)).status, 403);
  assert.equal((await reopen(0)).status, 409);

  const reopenedResponse = await reopen(1);
  assert.equal(reopenedResponse.status, 200);
  const reopened = DocumentCommentThread.parse(reopenedResponse.body);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.version, 2);
  assert.ok(!("resolvedInRevisionId" in reopened));
  assert.deepEqual(reopened.history, [...closed.history, { action: "reopened", actorUserId: maintainer.userId, version: 2,
    createdAt: reopened.history[1].createdAt }]);
  assert.equal((await resolve(c.id, 0)).status, 409);
  assert.equal((await add({ revisionId: a.id, body: "Историческое замечание" })).status, 201);

  const textLimits = [
    { title: "Кириллица", id: "кириллица", body: "я".repeat(4000), quote: "я".repeat(2000), suffixes: ["я", " "] },
    { title: "Следы", id: "следы", body: "👣".repeat(2000), quote: "👣".repeat(1000), suffixes: ["я", "👣", " "] },
  ];
  const limitsKey = "comment-lengths";
  const limitsDocument = `${project}/documents/${limitsKey}`;
  const limitsComments = `${limitsDocument}/comments`;
  const limitsMarkup = ["# Длина текста", ...textLimits.flatMap(({ title, quote, suffixes }) =>
    [`## ${title}`, ...suffixes.map((suffix) => quote + suffix)])].join("\n\n");
  const limitsRevision = await publish(limitsDocument, limitsMarkup);
  const postLimit = (input: unknown) => request(limitsComments, commenter, "POST", input);

  for (const { id, body, quote, suffixes } of textLimits) {
    assert.equal(body.length, 4000);
    assert.equal(quote.length, 2000);
    const bodyAtLimit = await postLimit({ revisionId: limitsRevision.id, body });
    assert.equal(bodyAtLimit.status, 201);
    assert.equal(DocumentCommentThread.parse(bodyAtLimit.body).body, body);
    const quoteAtLimit = await postLimit({ revisionId: limitsRevision.id, body: "Цитата", section: { id, quote } });
    assert.equal(quoteAtLimit.status, 201);
    assert.equal(DocumentCommentThread.parse(quoteAtLimit.body).anchor.section?.quote, quote);

    for (const suffix of suffixes) {
      const tooLongBody = await postLimit({ revisionId: limitsRevision.id, body: body + suffix });
      assert.equal(tooLongBody.status, 400, `body ${id}, ${body.length + suffix.length} UTF-16 units`);
      assert.deepEqual(tooLongBody.body, { error: "Invalid request" });
      const tooLongQuote = await postLimit({ revisionId: limitsRevision.id, body: "Цитата", section: { id, quote: quote + suffix } });
      assert.equal(tooLongQuote.status, 400, `quote ${id}, ${quote.length + suffix.length} UTF-16 units`);
      assert.deepEqual(tooLongQuote.body, { error: "Invalid request" });
    }
  }
  const { rows: [{ count: limitRows }] } = await pool.query<{ count: number }>(`
    SELECT count(*)::int AS count FROM document_comments WHERE project_id = $1 AND key = $2
  `, [projectId, limitsKey]);
  assert.equal(limitRows, 4);

  // Represent a row accepted before HTTP validation counted UTF-16 units.
  const oldBody = "👣".repeat(2001);
  const oldQuote = "👣".repeat(1001);
  const { rows: [old] } = await pool.query<{ id: string }>(`
    INSERT INTO document_comments (project_id, key, revision_id, revision_kind, section_id, quote, body, author_user_id)
    VALUES ($1, $2, $3, $4, 'следы', $5, $6, $7) RETURNING id
  `, [projectId, limitsKey, limitsRevision.id, limitsRevision.kind, oldQuote, oldBody, commenter.userId]);
  const oldResponse = await request(`${limitsComments}/${old.id}`, reader);
  assert.equal(oldResponse.status, 200);
  const oldComment = DocumentCommentThread.parse(oldResponse.body);
  assert.equal(oldComment.body, oldBody);
  assert.equal(oldComment.anchor.section?.quote, oldQuote);
  const limitsList = await request(`${limitsComments}?revisionId=${limitsRevision.id}`, reader);
  assert.equal(limitsList.status, 200);
  assert.deepEqual(DocumentCommentList.parse(limitsList.body).comments.find(({ id }) => id === old.id), oldComment);

  await pool.query("ALTER TABLE document_comment_events ADD CHECK (version <> 3)");
  assert.equal((await resolve(c.id, 2)).status, 500);
  assert.deepEqual(await request(idPath, reader), { status: 200, body: reopened });
  await assert.rejects(pool.query(`UPDATE document_comments SET revision_id = $1
    WHERE (project_id, key, id) = ($2, $3, $4)`, [proposalRevision.id, projectId, key, initial.id]), { code: "23503" });

  assert.equal((await request(`${document}/archive`, maintainer, "POST", { expectedRevisionId: c.id })).status, 201);
  assert.equal((await list(reader, a.id)).comments.length, 4);
  assert.deepEqual(await request(idPath, reader), { status: 200, body: reopened });
  assert.deepEqual(await request(`${document}?revisionId=${b.id}`, reader), { status: 200, body: b });
  assert.equal((await request(`${project}/members/${commenter.userId}`, maintainer, "DELETE")).status, 204);
  assert.deepEqual(await request(comments, commenter), missingProject);
  assert.deepEqual(await request(idPath, commenter), missingProject);
  assert.deepEqual(await add(anchorWrite), missingProject);
  assert.equal((await request(`${project}/members/${admin.userId}`, maintainer, "PUT", { role: "reader" })).status, 204);
  assert.deepEqual((await list(admin)).permissions, { canCreate: false, canResolve: false });
  assert.equal((await add(anchorWrite, admin)).status, 403);
  assert.equal((await resolve(c.id, 2, admin)).status, 403);
}
