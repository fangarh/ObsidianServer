import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DocumentKey, DocumentRevision, DocumentWriteResult } from "@project-memory/contracts/knowledge";
import type { PoolClient } from "pg";
import { App } from "../src/bootstrap/App.ts";
import { migrate } from "../src/db/Migrations.ts";
import { createPool } from "../src/db/Pool.ts";
import { MarkdownParser } from "../src/documents/MarkdownParser.ts";

const database = process.env.R2_DOCUMENTS_TEST_DATABASE_URL;
const plainLocaleDatabase = process.env.R2_PLAIN_C_TEST_DATABASE_URL;
const issuer = "https://issuer.example.invalid";
const origin = "https://app.example.invalid";
const migrations = new URL("../migrations/", import.meta.url);
const expectedProjectError = { status: 404, body: { error: "Project not found" } };
const expectedDocumentError = { status: 404, body: { error: "Document not found" } };

const testOptions = {
  skip: database ? false : "Set R2_DOCUMENTS_TEST_DATABASE_URL to a local test database",
};

test("R2 documents and search on a fresh PostgreSQL schema", testOptions, (t) => checkDocuments(t));
test("R2 documents and startup search backfill after upgrading migration 006", testOptions,
  (t) => checkDocuments(t, 6));
test("R2 reindexes previously published identifiers and Russian terms after upgrading migration 007", testOptions,
  (t) => checkDocuments(t, 7));

const appConfigFor = (databaseUrl: string) => ({
  databaseUrl,
  repositoryFixtureFile: fileURLToPath(new URL("../../../tools/r1-docker/repositories.json", import.meta.url)),
  identity: { issuer, appOrigin: origin, clientId: "documents-test", clientSecret: "documents-test" },
});

test("R2 refuses startup when the PostgreSQL plain C locale cannot index Russian words", {
  skip: plainLocaleDatabase ? false : "Set R2_PLAIN_C_TEST_DATABASE_URL to an isolated plain C test database",
}, async (t) => {
  assert.ok(plainLocaleDatabase);
  const { pool, appUrl } = await createTestSchema(t, plainLocaleDatabase);
  await assert.rejects(App.build(appConfigFor(appUrl.href)), /Russian full-text search probe failed.*locale C \(UTF8\)/);
  const { rows } = await pool.query("SELECT name FROM schema_migrations WHERE version = 8");
  assert.deepEqual(rows, [{ name: "008-document-search-projection-version.sql" }]);
});

test("Markdown AST preserves heading positions and isolates Mermaid and code", () => {
  const parsed = new MarkdownParser().parse(DocumentKey.parse("architecture/backend"), [
    "> ### Раздел", "", "Раздел", "======", "", "# Раздел-2", "", "~~~mermaid", "# Literal", "~~~",
    "", "    # Indented", "", "[В начало](../overview.md#раздел)",
  ].join("\n"));
  assert.deepEqual(parsed.headings, [
    { id: "раздел", text: "Раздел", level: 3, line: 1, column: 3 },
    { id: "раздел-2", text: "Раздел", level: 1, line: 3, column: 1 },
    { id: "раздел-2-2", text: "Раздел-2", level: 1, line: 6, column: 1 },
  ]);
  assert.deepEqual(parsed.codeBlocks, [
    { value: "# Literal", language: "mermaid", mermaid: true },
    { value: "# Indented", language: null, mermaid: false },
  ]);
  assert.deepEqual(parsed.links, [{ href: "../overview.md#раздел", key: "overview", fragment: "раздел" }]);
});

async function createTestSchema(t: TestContext, database: string, closeApp?: () => Promise<void> | undefined) {
  const schema = `documents_test_${randomBytes(8).toString("hex")}`;
  const appUrl = new URL(database);
  appUrl.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPool(appUrl.href);
  appUrl.searchParams.set("application_name", schema);
  t.after(async () => {
    try {
      await closeApp?.();
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await pool.query(`CREATE SCHEMA ${schema}`);
  return { pool, appUrl, schema };
}

async function checkDocuments(t: TestContext, upgradeFrom?: 6 | 7) {
  assert.ok(database);
  let app: Awaited<ReturnType<typeof App.build>> | undefined;
  const { pool, appUrl, schema } = await createTestSchema(t, database, () => app?.close());
  const upgrade = upgradeFrom !== undefined;

  const migrationFiles = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort();
  const baseline = migrationFiles.filter((name) => /^00[1-5]-/.test(name));
  const authorshipMigration = "006-document-authorship.sql";
  const searchMigration = "007-document-search.sql";
  const projectionMigration = "008-document-search-projection-version.sql";
  async function applyBaselineMigration(name: string, version: number) {
    const sql = await readFile(new URL(name, migrations), "utf8");
    const checksum = createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
    await pool.query(sql);
    await pool.query("INSERT INTO schema_migrations VALUES ($1, $2, $3)", [version, name, checksum]);
  }
  assert.equal(baseline.length, 5);
  if (upgrade) {
    await pool.query("CREATE TABLE schema_migrations (version bigint PRIMARY KEY, name text NOT NULL, checksum text NOT NULL)");
    for (const [index, name] of baseline.entries()) {
      await applyBaselineMigration(name, index + 1);
    }
  } else {
    assert.deepEqual(migrationFiles.slice(0, 8), [...baseline, authorshipMigration, searchMigration, projectionMigration]);
    assert.deepEqual(await migrate(pool), migrationFiles);
  }
  const baselineHistory = () => pool.query("SELECT * FROM schema_migrations WHERE version <= $1 ORDER BY version", [upgradeFrom ?? 8])
    .then(({ rows }) => rows);

  async function createProject(name: string) {
    const { rows: [project] } = await pool.query<{ id: string }>(`
      INSERT INTO projects
        (name, description, status, repository_provider, repository_id, repository_name, repository_url, default_branch)
      VALUES ($1, '', 'active', 'github', $2, $1, 'https://example.invalid/repository', 'main')
      RETURNING id
    `, [name, randomUUID()]);
    return project.id;
  }

  async function session(subject: string, projectId?: string, role?: "reader" | "commenter" | "maintainer") {
    const userId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(token).digest();
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, $3)", [userId, issuer, subject]);
    await pool.query(`
      INSERT INTO app_sessions (token_hash, user_id, expires_at)
      VALUES ($1, $2, statement_timestamp() + interval '10 minutes')
    `, [hash, userId]);
    if (projectId && role) {
      await pool.query("INSERT INTO project_memberships VALUES ($1, $2, $3)", [projectId, userId, role]);
    }
    return { userId, cookie: `__Host-project_memory_session=${token}` };
  }

  const projectId = await createProject("Project A");
  const otherProjectId = await createProject("Project B");
  const maintainer = await session("maintainer", projectId, "maintainer");
  const reader = await session("reader", projectId, "reader");
  const commenter = await session("commenter", projectId, "commenter");
  const admin = await session("admin");
  const otherMaintainer = await session("other-maintainer", otherProjectId, "maintainer");
  await pool.query("INSERT INTO app_platform_admin (issuer, subject) VALUES ($1, 'admin')", [issuer]);

  const legacyKey = "architecture/legacy";
  const legacySource = "architecture/legacy-source";
  const legacyWrite = {
    expectedRevisionId: null, kind: "architecture", origin: "manual",
    state: { role: "fact", verification: "unverified" },
    markdown: "# История публикаций\n\nИнвентаризация включала XMLParser и `LegacySourceMap`.",
    sources: [], codeSymbols: [],
  };
  async function seedLegacyRevision(key: string, input: typeof legacyWrite, status = "published") {
    const { kind, origin, state, markdown, sources, codeSymbols } = input;
    const content = JSON.stringify({ markdown, sources, codeSymbols });
    const fingerprint = createHash("sha256").update(JSON.stringify([kind, origin, state, content])).digest();
    await pool.query("INSERT INTO documents (project_id, key) VALUES ($1, $2)", [otherProjectId, key]);
    const { rows: [legacy] } = await pool.query<{ id: string; snapshot: unknown }>(`
      INSERT INTO document_revisions AS r
        (project_id, key, status, kind, origin, role, verification, content, fingerprint, recorded_by)
      VALUES ($1, $2, $10, $3, $4, $5, $6, $7, $8, $9)
      RETURNING r.id, to_jsonb(r) AS snapshot
    `, [otherProjectId, key, kind, origin, state.role, state.verification, content, fingerprint, otherMaintainer.userId, status]);
    if (status === "published") {
      await pool.query(`
        UPDATE documents SET published_revision_id = $3, published_kind = $4 WHERE (project_id, key) = ($1, $2)
      `, [otherProjectId, key, legacy.id, kind]);
    }
    return legacy;
  }
  const legacy = upgrade ? await seedLegacyRevision(legacyKey, legacyWrite) : undefined;

  const snapshot = () => pool.query(`
    SELECT to_jsonb(p) AS project, m.role, s.user_id, s.token_hash, s.expires_at
    FROM projects p JOIN project_memberships m ON m.project_id = p.id JOIN app_sessions s ON s.user_id = m.user_id
    ORDER BY p.id, s.user_id
  `).then(({ rows }) => rows);
  if (legacy) {
    await applyBaselineMigration(authorshipMigration, 6);
    const { rows: [stored] } = await pool.query(`
      SELECT author_user_id, to_jsonb(r) - 'author_user_id' AS snapshot FROM document_revisions r WHERE id = $1
    `, [legacy.id]);
    assert.deepEqual(stored, { author_user_id: null, snapshot: legacy.snapshot });
    const source = await seedLegacyRevision(legacySource, { ...legacyWrite, markdown: "# Ссылка\n\n[Ранее](./legacy.md)" });
    await seedLegacyRevision("architecture/legacy-proposal", {
      ...legacyWrite, markdown: "# LegacyProposal\n\n[Ранее](./legacy.md)",
    }, "proposed");
    await seedLegacyRevision("architecture/legacy-archived", {
      ...legacyWrite, markdown: "# LegacyArchived\n\n[Ранее](./legacy.md)",
    });
    await pool.query("UPDATE documents SET archived_at = now() WHERE key = 'architecture/legacy-archived'");
    if (upgradeFrom === 7) {
      await applyBaselineMigration(searchMigration, 7);
      await pool.query(`
        INSERT INTO document_search (project_id, key, revision_id, title, prose, display_text, identifiers)
        VALUES ($1, $2, $3, 'История публикаций', 'История публикаций Инвентаризация включала XMLParser и .',
                'История публикаций Инвентаризация включала XMLParser и LegacySourceMap.', ARRAY['LegacySourceMap']),
               ($1, $4, $5, 'Ссылка', 'Ссылка Ранее', 'Ссылка Ранее', ARRAY[]::text[])
      `, [otherProjectId, legacyKey, legacy.id, legacySource, source.id]);
      await pool.query("INSERT INTO document_links VALUES ($1, $2, $3)", [otherProjectId, legacySource, legacyKey]);
      const { rows } = await pool.query(`
        SELECT revision_id, search_vector @@ plainto_tsquery('pg_catalog.russian', 'xmlparser') AS text_match,
          identifiers @> ARRAY['XMLParser'] AS identifier_match
        FROM document_search WHERE project_id = $1 AND key = $2
      `, [otherProjectId, legacyKey]);
      assert.deepEqual(rows, [{ revision_id: legacy.id, text_match: true, identifier_match: false }]);
    }
  }

  const documentSnapshot = async () => ({
    documents: (await pool.query("SELECT * FROM documents WHERE project_id = $1 ORDER BY key", [otherProjectId])).rows,
    revisions: (await pool.query(`
      SELECT project_id, key, id, previous_revision_id, status, kind, origin, role, verification, content,
        fingerprint, recorded_by, created_at, author_user_id FROM document_revisions WHERE project_id = $1 ORDER BY key, id
    `, [otherProjectId])).rows,
  });
  const beforeUpgrade = await snapshot();
  const beforeDocuments = await documentSnapshot();
  const originalMigrations = await baselineHistory();
  const appConfig = appConfigFor(appUrl.href);
  app = await App.build(appConfig);
  assert.deepEqual(await migrate(pool), []);
  assert.deepEqual(await baselineHistory(), originalMigrations);
  assert.deepEqual(await snapshot(), beforeUpgrade);
  assert.deepEqual(await documentSnapshot(), beforeDocuments);
  const base = await app.listen({ host: "127.0.0.1", port: 0 });

  async function request(
    path: string, actor?: typeof maintainer, method = "GET", payload?: unknown, requestOrigin = origin,
  ) {
    const headers: Record<string, string> = { Origin: requestOrigin };
    if (actor) headers.Cookie = actor.cookie;
    if (payload !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${base}${path}`, {
      method, headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    return { status: response.status, body: response.status === 204 ? undefined : await response.json() };
  }

  const projects = "/api/v1/projects";
  const project = `${projects}/${projectId}`;
  const listing = `${project}/documents`;
  const key = `xx${"/x".repeat(99)}`;
  const document = `${listing}/${encodeURIComponent(key)}`;
  const proposalOnly = `${listing}/draft%2Fnote`;
  const missing = `${projects}/${randomUUID()}/documents`;
  const newDocument = {
    expectedRevisionId: null, kind: "overview", origin: "vault-import",
    state: { role: "fact", verification: "stale" }, markdown: "# Обзор\n",
    sources: [{ type: "vault", path: "Notes/Обзор.md" }], codeSymbols: [],
  };
  const publish = (payload: unknown) => request(document, maintainer, "PUT", payload);

  if (legacy) {
    const oldProject = `${projects}/${otherProjectId}`;
    const path = `${oldProject}/documents/${encodeURIComponent(legacyKey)}`;
    const read = await request(path, otherMaintainer);
    assert.equal(read.status, 200);
    const revision = DocumentRevision.parse(read.body);
    assert.equal(revision.id, legacy.id);
    assert.equal(revision.authorUserId, null);
    assert.equal(revision.recordedByUserId, otherMaintainer.userId);
    for (const [q, match] of [
      ["публикация", "text"], ["инвентаризации", "text"], ["LegacySourceMap", "identifier"], ["XMLParser", "identifier"],
    ]) {
      const { status, body } = await request(`${oldProject}/search?q=${encodeURIComponent(q)}`, otherMaintainer);
      assert.equal(status, 200);
      assert.equal(body.total, 1);
      assert.equal(body.results[0].revisionId, legacy.id);
      assert.equal(body.results[0].match, match);
    }
    for (const q of ["LegacyProposal", "LegacyArchived", "xmlparser", "XMLPar", "XMLParserExtra"]) {
      assert.deepEqual(await request(`${oldProject}/search?q=${q}`, otherMaintainer), {
        status: 200, body: { total: 0, results: [] },
      });
    }
    assert.deepEqual(await request(`${oldProject}/search?q=XMLParser`, reader), expectedProjectError);
    assert.deepEqual((await request(`${path}/navigation`, otherMaintainer)).body.backlinks.map(({ key }: { key: string }) => key),
      [legacySource]);
    if (upgradeFrom === 7) {
      const { rows } = await pool.query(`
        SELECT projection_version, projection_version_revision_id AS revision_id, identifiers
        FROM document_search WHERE project_id = $1 AND key = $2
      `, [otherProjectId, legacyKey]);
      assert.deepEqual(rows, [{ projection_version: 2, revision_id: legacy.id, identifiers: ["XMLParser", "LegacySourceMap"] }]);
    }
    const assertProjectionUnchanged = async () => ({
      ...await documentSnapshot(),
      index: (await pool.query("SELECT s.*, xmin AS write_transaction FROM document_search s WHERE project_id = $1 ORDER BY key", [otherProjectId])).rows,
    });
    const beforeRestart = await assertProjectionUnchanged();
    const restarted = await App.build(appConfig);
    await restarted.close();
    assert.deepEqual(await assertProjectionUnchanged(), beforeRestart);
    if (upgradeFrom === 7) return;
    const successor = await request(path, otherMaintainer, "PUT", {
      ...legacyWrite, expectedRevisionId: legacy.id, markdown: "# Later revision", authorUserId: otherMaintainer.userId,
    });
    assert.equal(successor.status, 201);
    assert.deepEqual(await request(path, otherMaintainer, "PUT", legacyWrite), {
      status: 200, body: { status: "unchanged", revision },
    });
    assert.deepEqual(await request(path, otherMaintainer), { status: 200, body: successor.body.revision });
  }

  async function race(
    block: (observer: PoolClient) => Promise<unknown>,
    first: () => ReturnType<typeof request>, second: () => ReturnType<typeof request>,
  ) {
    const observer = await pool.connect();
    let responses: Promise<PromiseSettledResult<Awaited<ReturnType<typeof request>>>[]> | undefined;
    let blocked = 0;
    try {
      await observer.query("BEGIN");
      await block(observer);
      responses = Promise.allSettled([first(), second()]);
      const deadline = Date.now() + 5_000;
      do {
        await observer.query("SELECT pg_stat_clear_snapshot()");
        const { rows: [{ blockedCount }] } = await observer.query<{ blockedCount: number }>(`
          SELECT count(*)::int AS "blockedCount" FROM pg_stat_activity
          WHERE application_name = $1 AND cardinality(pg_blocking_pids(pid)) > 0
        `, [schema]);
        blocked = blockedCount;
        if (blocked === 2) break;
        await delay(25);
      } while (Date.now() < deadline);
    } finally {
      await observer.query("ROLLBACK");
      observer.release();
    }
    const outcomes = await responses;
    assert.ok(outcomes);
    assert.equal(blocked, 2, "Both requests waited on distinct PostgreSQL connections");
    return outcomes.map((outcome) => {
      if (outcome.status === "rejected") throw outcome.reason;
      return outcome.value;
    }).sort((left, right) => left.status - right.status);
  }

  assert.equal((await request(listing)).status, 401);
  assert.deepEqual(await request(listing, reader), { status: 200, body: [] });
  assert.deepEqual(await request(listing, admin), expectedProjectError);
  assert.deepEqual(await request(missing, admin), expectedProjectError);
  assert.deepEqual(await request(`${document}/history`, admin), expectedProjectError);
  assert.deepEqual(await request(`${missing}/no-such-key/history`, admin), expectedProjectError);
  assert.deepEqual(await request(document, admin, "PUT", { invalid: true }), expectedProjectError);
  assert.deepEqual(await request(`${missing}/no-such-key`, admin, "PUT", { invalid: true }), expectedProjectError);
  assert.equal((await request(document, reader, "PUT", newDocument)).status, 403);
  assert.equal((await request(document, maintainer, "PUT", newDocument, "https://elsewhere.invalid")).status, 403);
  assert.equal((await publish({ ...newDocument, key })).status, 400);

  const [duplicate, created] = await race(
    (observer) => observer.query("INSERT INTO documents (project_id, key) VALUES ($1, $2)", [projectId, key]),
    () => publish(newDocument), () => publish(newDocument),
  );
  assert.equal(created.status, 201);
  const first = DocumentRevision.parse(created.body.revision);
  assert.equal(first.authorUserId, null);
  assert.equal(first.recordedByUserId, maintainer.userId);
  assert.deepEqual(duplicate, { status: 200, body: { status: "unchanged", revision: first } });
  assert.equal(first.key, key);
  assert.deepEqual(await request(document, reader), { status: 200, body: first });
  assert.deepEqual(await request(listing, commenter), {
    status: 200, body: [{ key, kind: "overview", currentRevisionId: first.id }],
  });
  assert.equal((await request(`${listing}/other-overview`, maintainer, "PUT", newDocument)).status, 422);
  assert.deepEqual(await request(`${listing}/other-overview/history`, maintainer), expectedDocumentError);

  const update = {
    ...newDocument, expectedRevisionId: first.id.toUpperCase(), origin: "repository-analysis",
    state: { role: "decision", verification: "verified" }, authorUserId: commenter.userId.toUpperCase(),
  };
  const proposedWrite = { ...update, markdown: "# Proposed" };
  for (const [path, method] of [[document, "PUT"], [`${document}/proposals`, "POST"]]) {
    assert.deepEqual(await request(path, maintainer, method, { ...update, recordedByUserId: commenter.userId }), {
      status: 400, body: { error: "Invalid request" },
    });
    for (const authorUserId of [randomUUID(), otherMaintainer.userId, admin.userId]) {
      assert.deepEqual(await request(path, maintainer, method, { ...update, authorUserId }), {
        status: 422, body: { error: "Author must be a project member" },
      });
    }
  }
  const proposed = await request(`${document}/proposals`, maintainer, "POST", proposedWrite);
  assert.equal(proposed.status, 201);
  const proposal = DocumentRevision.parse(proposed.body.revision);
  assert.equal(proposal.previousRevisionId, first.id);
  assert.equal(proposal.authorUserId, commenter.userId);
  assert.equal(proposal.recordedByUserId, maintainer.userId);
  const otherAuthorWrite = { ...proposedWrite, authorUserId: reader.userId };
  const otherProposal = await request(`${document}/proposals`, maintainer, "POST", otherAuthorWrite);
  assert.equal(otherProposal.status, 201);
  const proposalByReader = DocumentRevision.parse(otherProposal.body.revision);
  assert.equal(proposalByReader.authorUserId, reader.userId);
  assert.equal(proposalByReader.recordedByUserId, maintainer.userId);
  assert.notEqual(proposalByReader.id, proposal.id);
  assert.deepEqual(await request(`${document}?revisionId=${proposal.id}`, maintainer), { status: 200, body: proposal });
  assert.deepEqual(await request(`${document}?revisionId=${proposal.id}`, commenter), expectedDocumentError);
  assert.deepEqual(await request(`${document}?revisionId=${proposalByReader.id}`, reader), expectedDocumentError);
  assert.deepEqual(await request(`${document}?revisionId=${randomUUID()}`, reader), expectedDocumentError);
  assert.deepEqual(await request(document, reader), { status: 200, body: first });
  assert.equal((await request(`${document}/proposals`, commenter, "POST", update)).status, 403);
  assert.equal((await request(`${proposalOnly}/proposals`, maintainer, "POST", newDocument)).status, 201);
  assert.deepEqual(await request(`${proposalOnly}/history`, reader), expectedDocumentError);
  assert.deepEqual(await request(`${listing}/missing/history`, reader), expectedDocumentError);

  const [winner, loser] = await race(
    (observer) => observer.query("SELECT 1 FROM documents WHERE (project_id, key) = ($1, $2) FOR UPDATE", [projectId, key]),
    () => publish({ ...update, markdown: "# Proposed" }), () => publish({ ...update, markdown: "# Alternative" }),
  );
  assert.equal(winner.status, 201);
  const accepted = DocumentWriteResult.parse(winner.body);
  assert.equal(accepted.status, "accepted");
  const second = accepted.revision;
  assert.equal(second.previousRevisionId, first.id);
  assert.equal(second.authorUserId, commenter.userId);
  assert.equal(second.recordedByUserId, maintainer.userId);
  assert.notEqual(second.id, proposal.id);
  assert.deepEqual(loser, { status: 409, body: { status: "conflict", currentRevisionId: second.id } });
  assert.deepEqual(await publish(newDocument), duplicate);
  assert.deepEqual(await request(`${document}/proposals`, maintainer, "POST", { ...proposedWrite, authorUserId: commenter.userId }), {
    status: 200, body: { status: "unchanged", revision: proposal },
  });
  assert.deepEqual(await publish({ ...update, markdown: second.markdown, authorUserId: reader.userId }), {
    status: 409, body: { status: "conflict", currentRevisionId: second.id },
  });

  const summary = ({ id, previousRevisionId, kind, origin, state, authorUserId, recordedByUserId }: DocumentRevision,
    status = "published") => ({ id, previousRevisionId, kind, origin, state, status, authorUserId, recordedByUserId });
  for (const actor of [reader, commenter, maintainer]) {
    assert.deepEqual(await request(`${document}?revisionId=${first.id}`, actor), { status: 200, body: first });
    const history = await request(`${document}/history`, actor);
    assert.equal(history.status, 200);
    const expected = actor === maintainer
      ? [summary(second), summary(proposalByReader, "proposed"), summary(proposal, "proposed"), summary(first)]
      : [summary(second), summary(first)];
    assert.deepEqual(history.body.map(({ createdAt: _createdAt, ...record }: Record<string, unknown>) => record), expected);
  }

  const otherDocument = `${projects}/${otherProjectId}/documents/${encodeURIComponent(key)}`;
  const foreign = DocumentRevision.parse((await request(otherDocument, otherMaintainer, "PUT", newDocument)).body.revision);
  assert.deepEqual(await request(`${document}?revisionId=${foreign.id}`, maintainer), expectedDocumentError);
  assert.deepEqual(await request(otherDocument, maintainer), expectedProjectError);
  for (const invalidTarget of [foreign.id, proposal.id]) {
    await assert.rejects(pool.query(`
      UPDATE documents SET published_revision_id = $3 WHERE project_id = $1 AND key = $2
    `, [projectId, key, invalidTarget]), { code: "23503" });
  }
  await assert.rejects(pool.query(`
    INSERT INTO document_revisions
      (project_id, key, previous_revision_id, status, kind, origin, role, verification, content, fingerprint, recorded_by)
    SELECT project_id, key, $3, status, kind, origin, role, verification, content, fingerprint, recorded_by
    FROM document_revisions WHERE (project_id, key, id) = ($1, $2, $4)
  `, [projectId, key, foreign.id, second.id]), { code: "23503" });
  await assert.rejects(pool.query("UPDATE document_revisions SET origin = 'manual' WHERE id = $1", [first.id]), {
    code: "55000",
  });

  const archive = (actor: typeof maintainer, id: string) =>
    request(`${document}/archive`, actor, "POST", { expectedRevisionId: id });
  assert.equal((await archive(reader, second.id)).status, 403);
  assert.deepEqual(await archive(maintainer, first.id), {
    status: 409, body: { status: "conflict", currentRevisionId: second.id },
  });
  assert.deepEqual(await archive(maintainer, second.id), { status: 201, body: { status: "accepted", revision: second } });
  assert.deepEqual(await archive(maintainer, second.id), { status: 200, body: { status: "unchanged", revision: second } });
  assert.deepEqual(await request(listing, reader), { status: 200, body: [] });
  assert.deepEqual(await request(document, reader), expectedDocumentError);
  assert.deepEqual(await request(`${document}?revisionId=${first.id}`, reader), { status: 200, body: first });
  assert.deepEqual(await request(`${document}?revisionId=${second.id}`, reader), { status: 200, body: second });
  assert.equal((await request(`${document}/history`, reader)).status, 200);
  assert.deepEqual(await publish(newDocument), duplicate);
  assert.deepEqual(await publish({ ...newDocument, markdown: "# Archived" }), {
    status: 409, body: { status: "conflict", currentRevisionId: null },
  });
  assert.equal((await request(`${listing}/other-overview`, maintainer, "PUT", newDocument)).status, 201);

  const search = (q: string, actor = reader, scope = project) =>
    request(`${scope}/search?q=${encodeURIComponent(q)}`, actor);
  const navigate = (key: string, actor = reader, revisionId?: string, scope = project) =>
    request(`${scope}/documents/${encodeURIComponent(key)}/navigation${revisionId ? `?revisionId=${revisionId}` : ""}`, actor);
  const publishDocument = async (target: string, markdown: string, expectedRevisionId: string | null = null) => {
    const result = await request(`${listing}/${encodeURIComponent(target)}`, maintainer, "PUT", {
      ...legacyWrite, markdown, expectedRevisionId,
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return DocumentRevision.parse(result.body.revision);
  };
  const noMatches = { status: 200, body: { total: 0, results: [] } };
  const unknownProject = `${projects}/${randomUUID()}`;
  const hiddenProject = `${projects}/${otherProjectId}`;
  const architecture = await publishDocument("architecture", "# Устройство");
  const backend = await publishDocument("architecture/backend", "# Работа\n\n[Устройство](../architecture.md)");
  await publishDocument("fake", "# Код");
  const readerNotes = "reader-notes";
  const notesLink = "./architecture.md";
  const backendLink = "architecture/backend.md#%D1%80%D0%B0%D0%B1%D0%BE%D1%82%D0%B0";
  const notes = await publishDocument(readerNotes, [
    "# Как *работает* читатель",
    "Локальная обработка документов применяется здесь. `SourceMap`, ReaderActivity и (XMLParser).",
    "## Чтение",
    "## Чтение",
    `[Архитектура](${notesLink}) и [запуск](${backendLink}).`,
    "[Место](#чтение-2) и [неизвестный якорь](#missing).",
    "[Нет документа](./missing.md) [Чужой](../../foreign.md) [Сайт](https://example.invalid/).",
    "[Небезопасный](javascript:alert) [Обход](%2e%2e/foreign.md) [Ссылка по определению][ref]",
    "",
    "[ref]: ./architecture.md#устройство",
    "",
    "`[Код](./fake.md)` и [[architecture#устройство|Wiki]].",
    "```mermaid",
    "# Служебное",
    "[Код](./fake.md)",
    "```",
    "<div><a href='./fake.md'>Сырой HTML</a></div>",
    "```kotlin",
    "val symbols = LongerSourceMap SourceMap.Inner ReaderActivityFactory ReaderActivity.State PreReaderActivity SourceMapExtra",
    "```",
  ].join("\n"));
  const falseMatch = await publishDocument("identifier-lookalikes", [
    "# Похожие имена", "`LongerSourceMap` `models.SourceMap` `SourceMap.Inner`",
    "`PreReaderActivity` `ReaderActivityFactory` `ReaderActivity.State` `SourceMap_legacy`",
    "XMLParse, XMLParserFactory и org.XMLParser.",
  ].join("\n"));
  const hidden = await request(`${hiddenProject}/documents/${readerNotes}`, otherMaintainer, "PUT", {
    ...legacyWrite, markdown: "# Секретная документация\n\nЛокальная обработка документа и `SourceMap`.",
  });
  assert.equal(hidden.status, 201);
  assert.equal((await request(`${project}/search?q=SourceMap`)).status, 401);
  for (const scope of [hiddenProject, unknownProject]) {
    assert.deepEqual(await search("SourceMap", reader, scope), expectedProjectError);
    assert.deepEqual(await navigate(readerNotes, reader, undefined, scope), expectedProjectError);
  }
  assert.deepEqual(await request(`${hiddenProject}/search?q=`, reader), expectedProjectError);
  for (const path of ["search", "search?q=", "search?q=%00", "search?q=x&q=y", `search?q=${"x".repeat(201)}`]) {
    assert.equal((await request(`${project}/${path}`, reader)).status, 400);
  }
  assert.deepEqual(await search("' OR 1 = 1 --"), noMatches);
  const foundByText = await search("документом");
  assert.equal(foundByText.status, 200);
  assert.equal(foundByText.body.total, 1);
  assert.deepEqual(foundByText.body.results.map(({ key, revisionId, match, title }: Record<string, string>) =>
    ({ key, revisionId, match, title })), [
    { key: readerNotes, revisionId: notes.id, match: "text", title: "Как работает читатель" },
  ]);
  assert.match(foundByText.body.results[0].snippet, /обработка документов/);
  assert.doesNotMatch(foundByText.body.results[0].snippet, /<\/?b>|\*работает\*/);

  const reading = await publishDocument("snippet-reading", [
    "# Привязка выделения", "", "```text", "Карта проекции. Пример только в блоке кода.", "```", "",
    "Иллюстрация: `карта проекции`. За ней описан алгоритм.", "",
    "В читалке диапазон выделения задаётся в UTF-16. Карта проекции учитывает границы исходных &lt;label&gt; фрагментов.",
    "Смещение сохраняет `RangeMap`.",
  ].join("\n"));
  const readingResult = await search("КАРТАМИ  ПРОЕКЦИЙ");
  assert.equal(readingResult.status, 200);
  assert.equal(readingResult.body.total, 1);
  const [readingHit] = readingResult.body.results;
  assert.equal(readingHit.revisionId, reading.id);
  assert.equal(readingHit.match, "text");
  assert.match(readingHit.snippet, /задаётся в UTF-16\. Карта проекции/);
  assert.match(readingHit.snippet, /исходных <label> фрагментов/);
  assert.doesNotMatch(readingHit.snippet, /Пример только в блоке кода|задаётся в\s+-16/);
  assert.ok(Array.from(readingHit.snippet).length <= 320);
  const exactRangeMap = await search("RangeMap");
  assert.equal(exactRangeMap.body.total, 1);
  assert.equal(exactRangeMap.body.results[0].revisionId, reading.id);
  assert.equal(exactRangeMap.body.results[0].match, "identifier");
  assert.match(exactRangeMap.body.results[0].snippet, /RangeMap/);
  assert.deepEqual(await search("rangeMap"), noMatches);

  const literal = await publishDocument("snippet-literal", "# Проверочная запись\n\n" +
    "В формате UTF-16 значение &lt;label&gt; описано резервными сегментами. Резервные сегменты хранятся отдельно.");
  const literalMatch = await search("РЕЗЕРВНЫМИ СЕГМЕНТАМИ");
  assert.equal(literalMatch.status, 200);
  assert.equal(literalMatch.body.total, 1);
  assert.equal(literalMatch.body.results[0].revisionId, literal.id);
  assert.match(literalMatch.body.results[0].snippet, /UTF-16 значение <label> описано резервными сегментами/);

  if (!upgrade) {
    const grapheme = "🧑‍🔬";
    for (let offset = 0; offset < 3; offset++) {
      await publishDocument(`snippet-grapheme-${offset}`, "# Проверка составных символов\n\n" +
        `Северная панорама описывает путь. Кодировка UTF-16 сохраняет поле ${"ж".repeat(5 + offset)} ` +
        `\`${grapheme.repeat(150)}\`. Запись с результатом полностью перепроверена и сохранена отдельно.`);
    }
    const graphemeMatch = await search("СЕВЕРНАЯ ПАНОРАМА");
    assert.equal(graphemeMatch.status, 200);
    assert.equal(graphemeMatch.body.total, 3);
    for (const { snippet } of graphemeMatch.body.results) {
      assert.match(snippet, /UTF-16/);
      assert.match(snippet.slice(snippet.indexOf(grapheme)), /^(?:🧑‍🔬)+$/u);
      assert.ok(Array.from(snippet).length >= 318 && Array.from(snippet).length <= 320);
    }
  }

  for (const q of ["SourceMap", "ReaderActivity", "XMLParser"]) {
    const result = await search(q);
    assert.equal(result.status, 200);
    assert.equal(result.body.total, 1);
    assert.equal(result.body.results[0].key, readerNotes);
    assert.equal(result.body.results[0].match, "identifier");
    assert.ok(result.body.results[0].snippet.includes(q));
  }
  for (const q of ["Source", "sourceMap", "sourcemap", "readeractivity", "Reader", "Inner", "Map", "xmlparser", "XmlParser"]) {
    assert.deepEqual(await search(q), noMatches);
  }
  for (const q of ["models.SourceMap", "org.XMLParser", "XMLParse", "XMLParserFactory"]) {
    const result = await search(q);
    assert.equal(result.body.total, 1);
    assert.equal(result.body.results[0].revisionId, falseMatch.id);
    assert.equal(result.body.results[0].match, "identifier");
  }
  const symbolResponse = await request(`${listing}/symbol-metadata`, maintainer, "PUT", {
    ...legacyWrite, markdown: "# Каталог", codeSymbols: [{
      symbol: "library::SourceMap", verification: { status: "unverified" },
      source: { type: "repository", repository: { provider: "github", repositoryId: "library" },
        commitSha: "a".repeat(40), path: "src/map.ts", lines: { start: 5, end: 9 } },
    }],
  });
  assert.equal(symbolResponse.status, 201);
  assert.equal((await search("library::SourceMap")).body.results[0].key, "symbol-metadata");

  const currentNavigation = await navigate(readerNotes);
  assert.deepEqual(currentNavigation, { status: 200, body: {
    headings: [
      { id: "как-работает-читатель", text: "Как работает читатель", level: 1, line: 1, column: 1 },
      { id: "чтение", text: "Чтение", level: 2, line: 3, column: 1 },
      { id: "чтение-2", text: "Чтение", level: 2, line: 4, column: 1 },
    ],
    links: [
      { href: notesLink, key: "architecture" },
      { href: backendLink, key: "architecture/backend", fragment: "работа" },
      { href: "#чтение-2", key: readerNotes, fragment: "чтение-2" },
      { href: "./architecture.md#устройство", key: "architecture", fragment: "устройство" },
    ],
    backlinks: [],
  } });
  const related = { key: readerNotes, kind: notes.kind, revisionId: notes.id, title: "Как работает читатель" };
  assert.deepEqual((await navigate("fake")).body.backlinks, []);
  assert.deepEqual((await navigate("architecture/backend")).body.backlinks, [related]);
  assert.deepEqual((await navigate("architecture")).body.backlinks, [
    { key: "architecture/backend", kind: backend.kind, revisionId: backend.id, title: "Работа" }, related,
  ]);

  const onlyProposal = await request(`${listing}/unpublished/proposals`, maintainer, "POST", {
    ...legacyWrite, markdown: "# ProposalOnly\n\n[Backend](./architecture/backend.md) `SourceMap`",
  });
  assert.equal(onlyProposal.status, 201);
  const proposedId = onlyProposal.body.revision.id;
  assert.deepEqual(await search("ProposalOnly", maintainer), noMatches);
  assert.deepEqual(await navigate("unpublished", reader, proposedId), expectedDocumentError);
  assert.equal((await navigate("unpublished", maintainer, proposedId)).status, 200);
  assert.deepEqual((await navigate("architecture/backend")).body.backlinks, [related]);

  const bridge = await publishDocument("bridge", "[Читатель](reader-notes.md)");
  const updatedNotes = await publishDocument(readerNotes, "# Revised\n\n[Backend](./architecture/backend.md)", notes.id);
  assert.deepEqual(await search("ReaderActivity"), noMatches);
  assert.deepEqual(await search("SourceMap"), noMatches);
  assert.deepEqual((await navigate("architecture/backend")).body.backlinks, [
    { ...related, revisionId: updatedNotes.id, title: "Revised" },
  ]);
  const historicalNavigation = await navigate(readerNotes, reader, notes.id);
  assert.deepEqual(historicalNavigation.body.headings, currentNavigation.body.headings);
  assert.deepEqual(historicalNavigation.body.links, currentNavigation.body.links);
  assert.deepEqual(historicalNavigation.body.backlinks, [
    { key: "bridge", kind: bridge.kind, revisionId: bridge.id, title: "bridge" },
  ]);
  const archiveNamed = (key: string, expectedRevisionId: string) =>
    request(`${listing}/${encodeURIComponent(key)}/archive`, maintainer, "POST", { expectedRevisionId });
  assert.equal((await archiveNamed(readerNotes, updatedNotes.id)).status, 201);
  assert.deepEqual(await search("Revised"), noMatches);
  assert.deepEqual((await navigate("architecture/backend")).body.backlinks, []);
  assert.deepEqual((await navigate("bridge")).body.links, []);
  assert.deepEqual(await navigate(readerNotes), expectedDocumentError);
  assert.deepEqual((await navigate(readerNotes, reader, notes.id)).body.backlinks, []);
  assert.equal((await archiveNamed("architecture", architecture.id)).status, 201);
  assert.deepEqual((await navigate("architecture/backend")).body.links, []);
  assert.deepEqual((await navigate("architecture", reader, architecture.id)).body.backlinks, []);

  await Promise.all(Array.from({ length: 21 }, (_, index) => publishDocument(`catalog-${index}`, "# Терминология")));
  const limited = await search("терминологии");
  assert.equal(limited.status, 200);
  assert.equal(limited.body.total, 21);
  assert.equal(limited.body.results.length, 20);

  if (!upgrade) {
    // This fits the HTTP write limit, but a single PostgreSQL tsvector would exceed its one-megabyte limit.
    const words = Array.from({ length: 140_000 }, (_, index) => `e${(index + 1).toString(16).padStart(5, "0")}`).join(" ");
    const markdown = [
      "```text", "Таблица диапазонов. Пример только в блоке кода.", "```", "", "Раннее упоминание таблицы.", "", words, "",
      "Формат UTF-32 определяет кодировку. Таблица диапазонов используется для вычисления смещения `ColumnAnchor`.",
      `Для проверки используется значение \`${"x".repeat(400)}\`. Результат записывается в журнал.`,
    ].join("\n");
    const longDocument = await publishDocument("long-document", markdown);
    const result = await search("e00021 e222e0");
    assert.equal(result.status, 200);
    assert.equal(result.body.total, 1);
    assert.equal(result.body.results[0].revisionId, longDocument.id);
    const longTextMatch = await search("ТАБЛИЦАМИ ДИАПАЗОНА");
    assert.equal(longTextMatch.status, 200);
    assert.equal(longTextMatch.body.total, 1);
    const [longHit] = longTextMatch.body.results;
    assert.equal(longHit.revisionId, longDocument.id);
    assert.equal(longHit.match, "text");
    assert.match(longHit.snippet, /UTF-32 определяет кодировку\. Таблица диапазонов/);
    assert.doesNotMatch(longHit.snippet, /Пример только в блоке кода|Раннее упоминание/);
    assert.equal(Array.from(longHit.snippet).length, 320);
  }

  await pool.query("ALTER TABLE document_links ADD CHECK (target_key <> 'rollback-target')");
  const failed = await request(`${listing}/rollback-source`, maintainer, "PUT", {
    ...legacyWrite, markdown: "# RollbackIdentifier\n\n[Link](rollback-target.md)",
  });
  assert.equal(failed.status, 500);
  assert.deepEqual(await navigate("rollback-source"), expectedDocumentError);
  assert.deepEqual(await search("RollbackIdentifier"), noMatches);
  const invalidRows = await pool.query("SELECT 1 FROM documents WHERE project_id = $1 AND key = 'rollback-source'", [projectId]);
  assert.equal(invalidRows.rowCount, 0);

  assert.equal((await request(`${project}/members/${reader.userId}`, maintainer, "DELETE")).status, 204);
  assert.deepEqual(await request(`${listing}/new-architecture`, maintainer, "PUT", {
    ...newDocument, kind: "architecture", authorUserId: reader.userId,
  }), { status: 422, body: { error: "Author must be a project member" } });
  for (const path of [listing, document, `${document}?revisionId=${first.id}`, `${document}/history`]) {
    assert.deepEqual(await request(path, reader), expectedProjectError);
  }
  assert.deepEqual(await search("терминологии"), expectedProjectError);
  assert.deepEqual(await navigate("architecture/backend"), expectedProjectError);
  assert.equal((await request(`${project}/maintainer`, admin, "PUT", {
    expectedMaintainerUserId: maintainer.userId, maintainerUserId: admin.userId,
  })).status, 204);
  assert.deepEqual(await archive(maintainer, second.id), expectedProjectError);
  assert.deepEqual(await publish(newDocument), expectedProjectError);
  assert.deepEqual(await request(`${document}?revisionId=${proposal.id}`, admin), { status: 200, body: proposal });
  assert.deepEqual(await request(`${document}?revisionId=${proposalByReader.id}`, admin), {
    status: 200, body: proposalByReader,
  });
  assert.deepEqual(await request(`${document}/proposals`, admin, "POST", otherAuthorWrite), {
    status: 200, body: { status: "unchanged", revision: proposalByReader },
  });
  assert.deepEqual(await request(document, admin, "PUT", { ...update, markdown: second.markdown }), {
    status: 200, body: { status: "unchanged", revision: second },
  });
}
