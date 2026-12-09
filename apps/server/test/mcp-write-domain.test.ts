import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Writable } from "node:stream";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { EvidenceManifest } from "@project-memory/contracts/code-links";
import { ProjectId } from "@project-memory/contracts/ids";
import { DocumentKey, DocumentWrite } from "@project-memory/contracts/knowledge";
import type { DocumentRevision } from "@project-memory/contracts/knowledge";
import Fastify from "fastify";
import type { InjectOptions } from "fastify";
import { createIdentity, sessionCookie } from "../src/access/Identity.ts";
import { createMcpReadAccess } from "../src/access/McpReadAccess.ts";
import type { McpReadContext } from "../src/access/McpReadAccess.ts";
import { ProjectError } from "../src/access/ProjectAccessPolicy.ts";
import type { ProjectActor } from "../src/access/ProjectAccessPolicy.ts";
import { registerServiceGrantRoutes } from "../src/access/ServiceGrantRoutes.ts";
import { ServiceGrantService } from "../src/access/ServiceGrantService.ts";
import { ArchitectureDocumentService } from "../src/architecture/ArchitectureDocumentService.ts";
import { CodeLinkEvidence } from "../src/code/CodeLinkEvidence.ts";
import { CodeLinkResolver } from "../src/code/CodeLinkResolver.ts";
import { CommentRepository } from "../src/comments/CommentRepository.ts";
import { CommentService } from "../src/comments/CommentService.ts";
import { migrate } from "../src/db/Migrations.ts";
import { createPool } from "../src/db/Pool.ts";
import { DocumentRepository } from "../src/documents/DocumentRepository.ts";
import { registerDocumentRoutes } from "../src/documents/DocumentRoutes.ts";
import { DocumentService } from "../src/documents/DocumentService.ts";
import { ProjectRepository } from "../src/projects/ProjectRepository.ts";
import { ProjectService } from "../src/projects/ProjectService.ts";
import { RepositoryUrls } from "../src/projects/RepositoryUrls.ts";

const database = process.env.R41_WRITE_DOMAIN_TEST_DATABASE_URL;
const options = { skip: database ? false : "Set R41_WRITE_DOMAIN_TEST_DATABASE_URL to an isolated PostgreSQL 19 test database" };
const migrations = new URL("../migrations/", import.meta.url);
const origin = "https://app.example.invalid";
const issuer = "https://issuer.example.invalid";
const key = DocumentKey.parse("architecture/reactor");
const controlKey = DocumentKey.parse("overview");
const importedKey = DocumentKey.parse("architecture/imported");
const freshKey = DocumentKey.parse("requirements/new");
const expectedProjectError = { statusCode: 404, message: "Project not found" };
const expectedDocumentError = { statusCode: 404, message: "Document not found" };
const forbidden = { statusCode: 403, message: "Forbidden" };
const unauthorized = { statusCode: 401, message: "Unauthorized" };
const digest = (content: string) => createHash("sha256").update(content).digest();
const conflict = (currentRevisionId: DocumentRevision["id"] | null) =>
  ({ name: "Error", statusCode: 409, code: "REVISION_CONFLICT", currentRevisionId });

test("R4.1 write authorization and transactions on a fresh PostgreSQL 19 schema", options, (t) => checkWrites(t, false));
test("R4.1 write upgrade from 011 preserves live read grants and revision history", options, (t) => checkWrites(t, true));

async function checkWrites(t: TestContext, upgrade: boolean) {
  assert.ok(database);
  const schema = `r41_write_test_${randomBytes(8).toString("hex")}`;
  const url = new URL(database);
  url.searchParams.set("options", `-c search_path=${schema}`);
  url.searchParams.set("application_name", schema);
  const pool = createPool(url.href);
  const logs: string[] = [];
  const app = Fastify({ logger: { stream: new Writable({
    write(chunk, _encoding, done) { logs.push(String(chunk)); done(); },
  }) } });
  t.after(async () => {
    try {
      await app.close();
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await pool.query(`CREATE SCHEMA ${schema}`);
  const migrationNames = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort();
  const baseline = migrationNames.slice(0, 11);
  const writeMigrations = migrationNames.slice(baseline.length);
  assert.equal(writeMigrations[0], "012-mcp-document-writes.sql");
  if (upgrade) {
    await pool.query("CREATE TABLE schema_migrations (version bigint PRIMARY KEY, name text NOT NULL, checksum text NOT NULL)");
    for (const [index, name] of baseline.entries()) {
      const sql = await readFile(new URL(name, migrations), "utf8");
      await pool.query(sql);
      await pool.query("INSERT INTO schema_migrations VALUES ($1, $2, $3)", [
        index + 1, name, digest(sql.replaceAll("\r\n", "\n")).toString("hex"),
      ]);
    }
  } else {
    assert.deepEqual(await migrate(pool), [...baseline, ...writeMigrations]);
  }

  const projectRepository = new ProjectRepository(pool);
  const projects = new ProjectService(projectRepository, { async resolve() { return undefined; } });
  const documents = new DocumentService(new DocumentRepository(pool));
  const comments = new CommentService(documents, new CommentRepository());

  async function createProject(name: string, repositoryId: string) {
    const { rows: [project] } = await pool.query<{ id: string }>(`
      INSERT INTO projects
        (name, description, status, repository_provider, repository_id, repository_name, repository_url, default_branch)
      VALUES ($1, '', 'active', 'github', $2, $1, 'https://github.com/project-memory/reactor', 'main') RETURNING id
    `, [name, repositoryId]);
    return ProjectId.parse(project.id);
  }

  async function session(subject: string, projectId: ProjectId, role: "reader" | "commenter" | "maintainer") {
    const userId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const hash = digest(token);
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, $3)", [userId, issuer, subject]);
    await pool.query("INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')",
      [hash, userId]);
    await pool.query("INSERT INTO project_memberships VALUES ($1, $2, $3)", [projectId, userId, role]);
    return { userId, platformAdmin: false, cookie: `${sessionCookie}=${token}`, token, hash };
  }

  const projectId = await createProject("Reactor Alpha", "40721");
  const otherProject = await createProject("Reactor Private", "40722");
  const missingProject = ProjectId.parse(randomUUID());
  const maintainer = await session("maintainer", projectId, "maintainer");
  const reader = await session("reader", projectId, "reader");
  const commenter = await session("commenter", projectId, "commenter");
  const otherMaintainer = await session("other-maintainer", otherProject, "maintainer");
  await pool.query("INSERT INTO app_platform_admin (issuer, subject) VALUES ($1, 'other-maintainer')", [issuer]);
  const checkedAt = "2026-01-01T10:00:00.000Z";
  const reference = {
    symbol: "ReactorCore",
    source: { type: "repository", repository: { provider: "github", repositoryId: "40721" },
      commitSha: "a".repeat(40), path: "src/Reactor.ts", lines: { start: 5, end: 9 } },
    verification: { status: "verified", checkedAt },
  } as const;
  const baseFields = { kind: "architecture", origin: "manual", state: { role: "fact", verification: "verified" },
    sources: [reference.source], codeSymbols: [reference] } as const;
  async function seed(actor: ProjectActor, input: DocumentWrite, status: "published" | "proposed" = "published") {
    const result = await documents.withAccess(actor, input.projectId,
      (access) => documents.write(access, input.key, { ...input, authorUserId: actor.userId }, status));
    assert.equal(result.status, "accepted");
    return result.revision;
  }
  const input = (params: Partial<DocumentWrite>) => DocumentWrite.parse({
    ...baseFields, projectId, key, expectedRevisionId: null, markdown: "# Reactor\n\noriginal baseline\n", ...params,
  });
  const older = await seed(maintainer, input({ markdown: "# Reactor seed" }));
  const original = input({ expectedRevisionId: older.id });
  const base = await seed(maintainer, original);
  const legacyProposal = await seed(maintainer, input({
    expectedRevisionId: base.id, markdown: "# Reactor\n\nlegacy review",
  }), "proposed");
  const otherBase = await seed(otherMaintainer, input({ projectId: otherProject, codeSymbols: [], sources: [] }));
  const control = await seed(maintainer, input({ key: controlKey, kind: "overview", markdown: "# Overview\n\n[Core](./architecture/reactor.md)" }));
  const imported = await seed(maintainer, input({ key: importedKey, origin: "vault-import" }));
  const importedProposal = await seed(maintainer, input({
    expectedRevisionId: base.id, origin: "vault-import", markdown: "# Imported proposal",
  }), "proposed");
  const comment = await documents.withAccess(commenter, projectId, (access) => comments.add(access, key, {
    revisionId: base.id, body: "Preserve the reactor baseline.",
  }));
  const oldReadToken = `pmr_${randomBytes(32).toString("base64url")}`;
  const { rows: [oldReadGrant] } = await pool.query<{ id: string }>(`
    INSERT INTO mcp_service_grants (project_id, action, label, token_hash, issued_by_user_id, issued_at, expires_at)
    VALUES ($1, 'read', 'Legacy read', $2, $3, statement_timestamp(), statement_timestamp() + interval '1 hour')
    RETURNING id
  `, [projectId, digest(oldReadToken), maintainer.userId]);

  if (upgrade) {
    const snapshot = () => Promise.all([
      "SELECT * FROM schema_migrations WHERE version <= 11 ORDER BY version",
      `SELECT project_id, key, id, previous_revision_id, status, kind, origin, role, verification,
        convert_to(content::text, 'UTF8') AS content_bytes, fingerprint, recorded_by, created_at, author_user_id
        FROM document_revisions ORDER BY id`,
      `SELECT id, project_id, action, label, token_hash, issued_by_user_id, issued_at, expires_at,
        revoked_at, revoked_by_user_id FROM mcp_service_grants ORDER BY id`,
      "SELECT * FROM document_comments ORDER BY id",
    ].map(async (statement) => (await pool.query(statement)).rows));
    const before = await snapshot();
    assert.deepEqual(await migrate(pool), writeMigrations);
    assert.deepEqual(await snapshot(), before);
    const { rows: audit } = await pool.query(`
      SELECT recorded_by_service_grant_id, recorded_by_grant_action, published_from_proposal_id, published_from_status
      FROM document_revisions ORDER BY id
    `);
    assert.deepEqual(audit, before[1].map(() => ({
      recorded_by_service_grant_id: null, recorded_by_grant_action: null,
      published_from_proposal_id: null, published_from_status: "proposed",
    })));
    const { rows } = await pool.query(`
      SELECT scope_kind, scope_origin, scope_key FROM mcp_service_grants WHERE id = $1
    `, [oldReadGrant.id]);
    assert.deepEqual(rows, [{ scope_kind: null, scope_origin: null, scope_key: null }]);
  }
  assert.deepEqual(await migrate(pool), []);

  const { repository, commitSha, path } = reference.source;
  const { records } = EvidenceManifest.parse({ version: 1, records: [{
    projectId, key, revisionId: base.id, symbol: reference.symbol, repository, commitSha, path,
    blobSha: "b".repeat(40), checkedAt,
    provenance: { kind: "local-git", snapshotId: "isolated-write-fixture", publishedRef: "refs/tags/demo" },
    extractor: { language: "typescript", version: "fixture-v1" },
    result: { kind: "declaration", declarationId: reference.symbol, lines: { start: 5, end: 9 } },
  }] });
  const links = new CodeLinkResolver(documents, projectRepository, new RepositoryUrls(origin, undefined, () => undefined),
    new CodeLinkEvidence(records));
  const identity = createIdentity(pool, { appOrigin: origin, issuer, clientId: "write-test", clientSecret: "write-test" });
  const grants = new ServiceGrantService(pool);
  const access = createMcpReadAccess({ projects, documents, comments, grants, resolveSession: identity.resolve, origin });
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof ProjectError)) throw error;
    return reply.code(error.statusCode).send({ error: error.message });
  });
  identity.register(app);
  registerServiceGrantRoutes(app, grants, identity.resolve, origin);
  registerDocumentRoutes(app, documents, identity.resolve, origin, new ArchitectureDocumentService(documents), links);
  let context: McpReadContext | null = null;
  app.post("/authenticate-test", async (request, reply) => {
    context = await access.authenticate(request);
    return reply.code(context ? 200 : 401).send();
  });

  const grantsPath = `/api/v1/projects/${projectId}/service-grants`;
  const documentPath = `/api/v1/projects/${projectId}/documents/${encodeURIComponent(key)}`;
  const browser = (actor = maintainer) => ({ origin, cookie: actor.cookie });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  async function request(method: InjectOptions["method"], url: string, headers: InjectOptions["headers"], status: number, payload?: object) {
    const response = await app.inject({ method, url, headers, payload });
    assert.equal(response.statusCode, status);
    assert.equal(response.headers["cache-control"], "no-store");
    return response;
  }
  async function authenticate(headers: InjectOptions["headers"], status: number) {
    context = null;
    const response = await app.inject({ method: "POST", url: "/authenticate-test", headers });
    assert.equal(response.statusCode, status);
    return context;
  }
  async function requireContext(headers: InjectOptions["headers"]): Promise<McpReadContext> {
    const result = await authenticate(headers, 200);
    assert.ok(result);
    return result;
  }
  const scope = { kind: "architecture", origin: "manual", key } as const;
  async function issue(action: "document:propose" | "document:publish", target = key) {
    const response = await request("POST", grantsPath, browser(), 201, { ...scope, key: target, label: action, action });
    const { token, grant } = response.json<{ token: string; grant: { id: string; action: string; key: string } }>();
    assert.match(token, /^pmr_[A-Za-z0-9_-]{43}$/);
    assert.equal(grant.action, action);
    assert.equal(grant.key, target);
    return { token, grant, context: await requireContext(bearer(token)) };
  }

  const human = await requireContext(browser());
  const readOnly = await requireContext(browser(reader));
  const outsider = await requireContext(browser(otherMaintainer));
  const legacyRead = await requireContext(bearer(oldReadToken));
  assert.deepEqual(await human.listWriteTools(), ["document_propose", "document_publish", "import_preview", "import_apply"]);
  assert.deepEqual(await readOnly.listWriteTools(), ["import_preview"]);
  assert.deepEqual(await legacyRead.listWriteTools(), []);
  assert.deepEqual(legacyRead.principal, { kind: "service", projectId, grantId: oldReadGrant.id, action: "read" });
  assert.deepEqual(await legacyRead.documentRead({ projectId, key, revisionId: older.id }), older);
  assert.deepEqual(await legacyRead.commentList({ projectId, key, revisionId: base.id }), { comments: [comment] });
  assert.deepEqual((await request("GET", documentPath, browser(reader), 200)).json(), base);
  const { key: _key, projectId: _project, ...originalPayload } = original;
  const replayHttp = await request("PUT", documentPath, browser(), 200, { ...originalPayload, authorUserId: maintainer.userId });
  assert.deepEqual(replayHttp.json(), { status: "unchanged", revision: base });

  const issueBody = { ...scope, label: "Scoped grant", action: "document:publish" };
  await request("POST", grantsPath, { cookie: maintainer.cookie }, 403, issueBody);
  await request("POST", grantsPath, browser(reader), 403, issueBody);
  await request("POST", grantsPath, browser(otherMaintainer), 404, issueBody);
  assert.deepEqual((await request("POST", grantsPath, browser(), 422, { ...issueBody, sectionId: "core" })).json(), {
    error: "Section scope is unsupported", code: "SECTION_SCOPE_UNSUPPORTED",
  });
  await request("POST", grantsPath, browser(), 400, { ...issueBody, origin: "vault-import" });
  await request("POST", grantsPath, browser(), 400, { ...issueBody, kind: "decision" });
  await request("POST", grantsPath, browser(), 422, { ...issueBody, key: importedKey });
  await request("POST", grantsPath, browser(), 422, { ...issueBody, key: freshKey });
  const drafting = await issue("document:propose");
  const publishing = await issue("document:publish");
  const importedScope = await issue("document:propose", importedKey);
  await assert.rejects(pool.query("UPDATE mcp_service_grants SET scope_key = $1 WHERE id = $2",
    [controlKey, drafting.grant.id]), { code: "55000" });
  assert.deepEqual(await drafting.context.listWriteTools(), ["document_propose"]);
  assert.deepEqual(await publishing.context.listWriteTools(), ["document_publish"]);
  await assert.rejects(drafting.context.projectList({}), forbidden);
  await assert.rejects(publishing.context.documentRead({ projectId, key }), forbidden);

  const atBase = { projectId, key, expectedRevisionId: base.id };
  const proposalInput = { ...atBase, kind: "architecture" as const, markdown: "# Reactor\n\nproposed alpha marker\n" };
  await assert.rejects(legacyRead.propose(proposalInput), forbidden);
  await assert.rejects(legacyRead.publish({ ...atBase, proposalRevisionId: legacyProposal.id }), forbidden);
  await assert.rejects(readOnly.propose(proposalInput), forbidden);
  await assert.rejects(outsider.propose(proposalInput), expectedProjectError);
  await assert.rejects(outsider.propose({ ...proposalInput, projectId: missingProject }), expectedProjectError);
  await assert.rejects(drafting.context.propose({ ...proposalInput, projectId: otherProject, expectedRevisionId: otherBase.id }), expectedProjectError);
  await assert.rejects(drafting.context.propose({ ...proposalInput, key: controlKey, expectedRevisionId: control.id }), forbidden);
  await assert.rejects(drafting.context.propose({ ...proposalInput, kind: "decision" }), forbidden);
  await assert.rejects(drafting.context.propose({ ...proposalInput, authorUserId: reader.userId }),
    { statusCode: 400, code: "INVALID_ARGUMENT" });
  await assert.rejects(importedScope.context.propose({ ...proposalInput, key: importedKey, expectedRevisionId: imported.id }), forbidden);
  await assert.rejects(importedScope.context.propose({ ...proposalInput, key: importedKey, expectedRevisionId: null }), conflict(null));
  await assert.rejects(human.propose({ ...proposalInput, markdown: "\ud800" }), { statusCode: 400, code: "INVALID_ARGUMENT" });
  await assert.rejects(human.propose({ ...proposalInput, authorUserId: otherMaintainer.userId }), { statusCode: 422 });

  const alphaInput = { ...proposalInput, authorUserId: reader.userId };
  const betaInput = { ...alphaInput, markdown: "# Reactor\n\nproposed beta marker\n" };
  const alpha = await human.propose(alphaInput);
  const beta = await human.propose(betaInput);
  const serviceProposal = await drafting.context.propose(proposalInput);
  assert.notEqual(alpha.revisionId, beta.revisionId);
  assert.notEqual(serviceProposal.revisionId, alpha.revisionId);
  assert.deepEqual(await human.propose(alphaInput), { ...alpha, status: "unchanged" });
  const storedProposal = await human.documentRead({ projectId, key, revisionId: alpha.revisionId });
  assert.equal(storedProposal.previousRevisionId, base.id);
  assert.equal(storedProposal.authorUserId, reader.userId);
  assert.equal(storedProposal.recordedByUserId, maintainer.userId);
  assert.deepEqual(storedProposal.state, { role: "proposal", verification: "unverified" });
  assert.deepEqual(storedProposal.codeSymbols[0].verification, { status: "unverified" });
  assert.equal((await human.documentRead({ projectId, key, revisionId: serviceProposal.revisionId })).recordedByUserId, undefined);
  await assert.rejects(legacyRead.documentRead({ projectId, key, revisionId: alpha.revisionId }), expectedDocumentError);
  assert.deepEqual(await legacyRead.documentSearch({ projectId, q: "proposed" }), { total: 0, results: [] });
  assert.equal((await legacyRead.documentRead({ projectId, key })).id, base.id);
  await assert.rejects(drafting.context.publish({ ...atBase, proposalRevisionId: serviceProposal.revisionId }), forbidden);
  await assert.rejects(publishing.context.propose(proposalInput), forbidden);
  await assert.rejects(publishing.context.publish({ ...atBase, proposalRevisionId: importedProposal.id }), expectedDocumentError);
  const decision = await human.propose({ ...proposalInput, kind: "decision", markdown: "# Protected decision" });
  await assert.rejects(publishing.context.publish({ ...atBase, proposalRevisionId: decision.revisionId }), expectedDocumentError);
  await assert.rejects(publishing.context.publish({ ...atBase, proposalRevisionId: otherBase.id }), expectedDocumentError);
  await assert.rejects(publishing.context.publish({ ...atBase, key: controlKey, proposalRevisionId: control.id }), forbidden);

  async function waitForLock(fragment: string, count = 1) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { rows: [{ waiting }] } = await pool.query<{ waiting: number }>(`
        SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE application_name = $1
        AND pid <> pg_backend_pid() AND query LIKE $2 AND wait_event_type = 'Lock'
      `, [schema, `%${fragment}%`]);
      if (waiting >= count) return;
      await delay(20);
    }
    assert.fail("Expected concurrent operation to wait for a database row lock");
  }

  const documentLock = "documents WHERE project_id = $1 AND key = $2 FOR NO KEY UPDATE";
  async function lockDocument() {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT key FROM ${documentLock}`, [projectId, key]);
      return client;
    } catch (error) {
      client.release(true);
      throw error;
    }
  }
  const publicationBarrier = await lockDocument();
  const concurrentPublications = Promise.allSettled([alpha, beta].map(({ revisionId }) =>
    human.publish({ ...atBase, proposalRevisionId: revisionId })));
  try {
    await waitForLock(documentLock, 2);
  } finally {
    try { await publicationBarrier.query("COMMIT"); } finally { publicationBarrier.release(); }
  }
  const outcomes = await concurrentPublications;
  const successful = outcomes.find((outcome) => outcome.status === "fulfilled");
  const failed = outcomes.find((outcome) => outcome.status === "rejected");
  assert.ok(successful && failed);
  const published = successful.value;
  assert.equal(published.revisionStatus, "published");
  assert.deepEqual({ statusCode: failed.reason.statusCode, code: failed.reason.code, currentRevisionId: failed.reason.currentRevisionId },
    { statusCode: 409, code: "REVISION_CONFLICT", currentRevisionId: published.revisionId });
  const winner = outcomes[0].status === "fulfilled" ? alpha : beta;
  const loser = outcomes[0].status === "fulfilled" ? beta : alpha;
  const publishInput = { ...atBase, proposalRevisionId: winner.revisionId };
  assert.deepEqual(await human.publish(publishInput), { ...published, status: "unchanged" });
  await assert.rejects(publishing.context.publish({ ...atBase, proposalRevisionId: loser.revisionId }),
    conflict(published.revisionId));
  await assert.rejects(human.publish({ ...atBase, expectedRevisionId: published.revisionId, proposalRevisionId: loser.revisionId }),
    conflict(published.revisionId));
  const nowPublished = await legacyRead.documentRead({ projectId, key });
  assert.equal(nowPublished.authorUserId, reader.userId);
  assert.equal(nowPublished.recordedByUserId, maintainer.userId);
  assert.equal(nowPublished.previousRevisionId, base.id);
  assert.equal(nowPublished.markdown, (winner === alpha ? alphaInput : betaInput).markdown);
  assert.deepEqual(await legacyRead.documentRead({ projectId, key, revisionId: base.id }), base);
  assert.equal((await legacyRead.documentSearch({ projectId, q: "proposed marker" })).results[0].revisionId, nowPublished.id);
  assert.deepEqual(await legacyRead.commentList({ projectId, key, revisionId: base.id }), { comments: [comment] });
  const previousLinks = (await request("GET", `${documentPath}/code-links?revisionId=${base.id}`, browser(reader), 200)).json();
  const currentLinks = (await request("GET", `${documentPath}/code-links`, browser(reader), 200)).json();
  assert.equal(previousLinks.links[0].status, "declaration");
  assert.deepEqual(currentLinks.links, [{ symbol: reference.symbol, status: "stale", previous: { revisionId: base.id, commitSha: reference.source.commitSha } }]);
  assert.deepEqual(nowPublished.codeSymbols[0].verification, { status: "unverified" });
  const navigation = (await request("GET", `${documentPath}/navigation`, browser(reader), 200)).json();
  assert.equal(navigation.backlinks[0].revisionId, control.id);
  const storedAudit = (await pool.query(`
    SELECT recorded_by, recorded_by_service_grant_id, published_from_proposal_id
    FROM document_revisions WHERE id = $1
  `, [published.revisionId])).rows[0];
  assert.deepEqual(storedAudit, { recorded_by: maintainer.userId, recorded_by_service_grant_id: null,
    published_from_proposal_id: winner.revisionId });

  const next = { ...proposalInput, expectedRevisionId: nowPublished.id, markdown: "# Reactor\n\nservice update marker\n" };
  const serviceNext = await drafting.context.propose(next);
  const servicePublishInput = { projectId, key, expectedRevisionId: nowPublished.id, proposalRevisionId: serviceNext.revisionId };
  const servicePublished = await publishing.context.publish(servicePublishInput);
  assert.deepEqual(await publishing.context.publish(servicePublishInput), { ...servicePublished, status: "unchanged" });
  assert.deepEqual(await drafting.context.propose(next), { ...serviceNext, status: "unchanged" });
  const serviceRevision = (await request("GET", documentPath, browser(reader), 200)).json();
  assert.equal(serviceRevision.authorUserId, null);
  assert.equal(Object.hasOwn(serviceRevision, "recordedByUserId"), false);
  const serviceAudit = (await pool.query(`
     SELECT id, recorded_by, recorded_by_service_grant_id, recorded_by_grant_action, published_from_proposal_id
     FROM document_revisions WHERE id IN ($1, $2) ORDER BY status
  `, [serviceNext.revisionId, servicePublished.revisionId])).rows;
  assert.deepEqual(serviceAudit, [
    { id: serviceNext.revisionId, recorded_by: null, recorded_by_service_grant_id: drafting.grant.id,
      recorded_by_grant_action: "document:propose", published_from_proposal_id: null },
    { id: servicePublished.revisionId, recorded_by: null, recorded_by_service_grant_id: publishing.grant.id,
      recorded_by_grant_action: "document:publish", published_from_proposal_id: serviceNext.revisionId },
  ]);
  await assert.rejects(pool.query("UPDATE document_revisions SET recorded_by = $1 WHERE id = $2",
    [maintainer.userId, servicePublished.revisionId]), { code: "55000" });

  await pool.query(`
    UPDATE mcp_service_grants SET issued_at = now() - interval '2 seconds', expires_at = now() - interval '1 second'
    WHERE id = $1
  `, [publishing.grant.id]);
  await authenticate(bearer(publishing.token), 401);
  await assert.rejects(publishing.context.publish(servicePublishInput), unauthorized);
  const protectedInput = { ...proposalInput, key: freshKey, expectedRevisionId: null, kind: "requirements" as const };
  const requirements = await human.propose(protectedInput);
  const approvedRequirements = await human.publish({
    projectId, key: freshKey, expectedRevisionId: null, proposalRevisionId: requirements.revisionId,
  });
  assert.equal((await human.documentRead({ projectId, key: freshKey, revisionId: approvedRequirements.revisionId })).state.role, "decision");

  const holder = await lockDocument();
  try {
    const lockedInput = { ...next, expectedRevisionId: servicePublished.revisionId, markdown: "# Proposal in progress" };
    const queuedWrite = drafting.context.propose(lockedInput);
    let revoke: ReturnType<typeof request> | undefined;
    try {
      await waitForLock(documentLock);
      revoke = request("DELETE", `${grantsPath}/${drafting.grant.id}`, browser(), 204);
      await waitForLock("AND id = $2 FOR NO KEY UPDATE");
    } finally {
      await holder.query("COMMIT");
      await Promise.all([queuedWrite, revoke]);
    }
    assert.equal((await queuedWrite).revisionStatus, "proposed");
    await authenticate(bearer(drafting.token), 401);
    await assert.rejects(drafting.context.propose(lockedInput), unauthorized);
  } finally {
    holder.release();
  }

  const revokedFirst = await issue("document:propose");
  const revokeHolder = await pool.connect();
  let blockedWrite: Promise<void> | undefined;
  try {
    await revokeHolder.query("BEGIN");
    await revokeHolder.query("SELECT id FROM projects WHERE id = $1 FOR KEY SHARE", [projectId]);
    await revokeHolder.query(`
      UPDATE mcp_service_grants SET revoked_at = statement_timestamp(), revoked_by_user_id = $2 WHERE id = $1
    `, [revokedFirst.grant.id, maintainer.userId]);
    blockedWrite = assert.rejects(revokedFirst.context.propose({
      ...next, expectedRevisionId: servicePublished.revisionId,
    }), unauthorized);
    await waitForLock("WITH locked_grant");
  } finally {
    try { await revokeHolder.query("COMMIT"); } finally { revokeHolder.release(); }
    await blockedWrite;
  }
  await authenticate(bearer(revokedFirst.token), 401);

  if (!upgrade) {
    const expiresWhileWaiting = await issue("document:propose");
    const expiryBarrier = await lockDocument();
    let waitingForExpiry: Promise<void> | undefined;
    try {
      await pool.query("UPDATE mcp_service_grants SET expires_at = statement_timestamp() + interval '2 seconds' WHERE id = $1",
        [expiresWhileWaiting.grant.id]);
      waitingForExpiry = assert.rejects(expiresWhileWaiting.context.propose({
        ...next, expectedRevisionId: servicePublished.revisionId,
      }), unauthorized);
      await waitForLock(documentLock);
      await pool.query(`
        SELECT pg_sleep(GREATEST(0, EXTRACT(epoch FROM expires_at - clock_timestamp()))::double precision)
        FROM mcp_service_grants WHERE id = $1
      `, [expiresWhileWaiting.grant.id]);
    } finally {
      try { await expiryBarrier.query("COMMIT"); } finally { expiryBarrier.release(); }
      await waitingForExpiry;
    }
  }

  await projects.replaceMaintainer({ ...otherMaintainer, platformAdmin: true }, projectId, maintainer.userId, commenter.userId);
  assert.deepEqual(await human.listWriteTools(), ["import_preview"]);
  await assert.rejects(human.publish(publishInput), expectedProjectError);
  const newMaintainer = await requireContext(browser(commenter));
  assert.deepEqual(await newMaintainer.publish(publishInput), { ...published, status: "unchanged" });
  await request("POST", `${documentPath}/archive`, browser(commenter), 201, { expectedRevisionId: servicePublished.revisionId });
  assert.deepEqual(await newMaintainer.publish(publishInput), { ...published, status: "unchanged" });
  await assert.rejects(newMaintainer.publish({ ...atBase, proposalRevisionId: loser.revisionId }), conflict(null));
  assert.equal((await legacyRead.documentRead({ projectId, key, revisionId: servicePublished.revisionId })).id,
    servicePublished.revisionId);
  const listed = (await request("GET", grantsPath, browser(commenter), 200)).body;
  const logged = logs.join("");
  for (const secret of [drafting.token, publishing.token, importedScope.token, oldReadToken, maintainer.token]) {
    assert.equal(logged.includes(secret), false);
    assert.equal(logged.includes(digest(secret).toString("hex")), false);
    assert.equal(listed.includes(secret), false);
  }
  assert.doesNotMatch(logged, /"authorization":|"cookie":|"token_hash":|proposed alpha marker|service update marker/i);
}
