import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Writable } from "node:stream";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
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
import { App } from "../src/bootstrap/App.ts";
import { CommentRepository } from "../src/comments/CommentRepository.ts";
import { CommentService } from "../src/comments/CommentService.ts";
import { migrate } from "../src/db/Migrations.ts";
import { createPool } from "../src/db/Pool.ts";
import { DocumentRepository } from "../src/documents/DocumentRepository.ts";
import { DocumentService } from "../src/documents/DocumentService.ts";
import { ProjectRepository } from "../src/projects/ProjectRepository.ts";
import { ProjectService } from "../src/projects/ProjectService.ts";

const database = process.env.R41_ACCESS_TEST_DATABASE_URL;
const options = { skip: database ? false : "Set R41_ACCESS_TEST_DATABASE_URL to an isolated PostgreSQL 19 test database" };
const migrations = new URL("../migrations/", import.meta.url);
const origin = "https://app.example.invalid";
const issuer = "https://issuer.example.invalid";
const key = DocumentKey.parse("architecture/reactor");
const hash = (token: string) => createHash("sha256").update(token).digest();

test("R4.1 grants and read access on a fresh PostgreSQL schema", options, (t) => checkAccess(t, false));
test("R4.1 upgrades 010 without changing project, revision or session data", options, (t) => checkAccess(t, true));

async function checkAccess(t: TestContext, upgrade: boolean) {
  assert.ok(database);
  const schema = `r41_access_test_${randomBytes(8).toString("hex")}`;
  const url = new URL(database);
  url.searchParams.set("options", `-c search_path=${schema}`);
  url.searchParams.set("application_name", schema);
  const pool = createPool(url.href);
  const log: string[] = [];
  const app = Fastify({ logger: { stream: new Writable({
    write(chunk, _encoding, done) { log.push(String(chunk)); done(); },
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
  const baseline = migrationNames.slice(0, 10);
  const accessMigrations = migrationNames.slice(baseline.length);
  assert.equal(accessMigrations[0], "011-mcp-service-grants.sql");
  if (upgrade) {
    await pool.query("CREATE TABLE schema_migrations (version bigint PRIMARY KEY, name text NOT NULL, checksum text NOT NULL)");
    for (const [index, name] of baseline.entries()) {
      const sql = await readFile(new URL(name, migrations), "utf8");
      await pool.query(sql);
      await pool.query("INSERT INTO schema_migrations VALUES ($1, $2, $3)", [
        index + 1, name, hash(sql.replaceAll("\r\n", "\n")).toString("hex"),
      ]);
    }
  } else {
    assert.deepEqual(await migrate(pool), [...baseline, ...accessMigrations]);
  }

  const projects = new ProjectService(new ProjectRepository(pool), { async resolve() { return undefined; } });
  const documents = new DocumentService(new DocumentRepository(pool));
  const comments = new CommentService(documents, new CommentRepository());

  async function createProject(name: string) {
    const { rows: [project] } = await pool.query<{ id: string }>(`
      INSERT INTO projects
        (name, description, status, repository_provider, repository_id, repository_name, repository_url, default_branch)
      VALUES ($1, '', 'active', 'github', $2, $1, 'https://example.invalid/repository', 'main') RETURNING id
    `, [name, randomUUID()]);
    return ProjectId.parse(project.id);
  }

  async function session(subject: string, projectId?: ProjectId, role?: "reader" | "commenter" | "maintainer") {
    const userId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const digest = hash(token);
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, $3)", [userId, issuer, subject]);
    await pool.query("INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')",
      [digest, userId]);
    if (projectId && role) await pool.query("INSERT INTO project_memberships VALUES ($1, $2, $3)", [projectId, userId, role]);
    return { userId, platformAdmin: subject === "admin", cookie: `${sessionCookie}=${token}`, token, digest };
  }

  async function write(actor: ProjectActor, projectId: ProjectId, markdown: string,
    expectedRevisionId: DocumentRevision["id"] | null = null, status: "published" | "proposed" = "published") {
    const input = DocumentWrite.parse({
      projectId, key, markdown, expectedRevisionId, kind: "architecture", origin: "manual",
      state: { role: "fact", verification: "unverified" }, sources: [], codeSymbols: [],
    });
    const result = await documents.withAccess(actor, projectId, (access) => documents.write(access, key, input, status));
    assert.equal(result.status, "accepted");
    return result.revision;
  }

  const projectId = await createProject("Reactor Alpha");
  const otherProject = await createProject("Reactor Private");
  const missing = ProjectId.parse(randomUUID());
  const maintainer = await session("maintainer", projectId, "maintainer");
  const reader = await session("reader", projectId, "reader");
  const commenter = await session("commenter", projectId, "commenter");
  const otherMaintainer = await session("other-maintainer", otherProject, "maintainer");
  const admin = await session("admin");
  await pool.query("INSERT INTO app_platform_admin (issuer, subject) VALUES ($1, 'admin')", [issuer]);
  const first = await write(maintainer, projectId, "# Earlier reactor\n\n## Coolant\n\nCheck coolant pressure.");
  const current = await write(maintainer, projectId, "# Current reactor\n\nThe reactor monitors coolant.", first.id);
  const proposal = await write(maintainer, projectId, "# Reactor proposal\n\nUnpublished improvement.", current.id, "proposed");
  const foreign = await write(otherMaintainer, otherProject, "# Private reactor\n\nPrivate operations.");
  const note = await documents.withAccess(commenter, projectId, (access) => comments.add(access, key, {
    revisionId: first.id, body: "Check the setup", section: { id: "coolant", quote: "Check coolant pressure." },
  }));
  const resolved = await documents.withAccess(maintainer, projectId, (access) => comments.transition(access, key, note.id, {
    expectedVersion: 0, resolvedInRevisionId: current.id,
  }));

  if (upgrade) {
    const snapshot = () => Promise.all([
      "SELECT * FROM schema_migrations WHERE version <= 10 ORDER BY version",
      "SELECT * FROM projects ORDER BY id",
      "SELECT * FROM project_memberships ORDER BY project_id, user_id",
      `SELECT project_id, key, id, previous_revision_id, status, kind, origin, role, verification,
        convert_to(content::text, 'UTF8') AS content_bytes, fingerprint, recorded_by, created_at, author_user_id
        FROM document_revisions ORDER BY id`,
      "SELECT * FROM document_comment_events ORDER BY comment_id, version",
      "SELECT * FROM app_sessions ORDER BY user_id",
    ].map(async (statement) => (await pool.query(statement)).rows));
    const before = await snapshot();
    assert.deepEqual(await migrate(pool), accessMigrations);
    assert.deepEqual(await snapshot(), before);
    const { rows: audit } = await pool.query(`
      SELECT recorded_by_service_grant_id, recorded_by_grant_action, published_from_proposal_id, published_from_status
      FROM document_revisions ORDER BY id
    `);
    assert.deepEqual(audit, before[3].map(() => ({
      recorded_by_service_grant_id: null, recorded_by_grant_action: null,
      published_from_proposal_id: null, published_from_status: "proposed",
    })));
  }
  assert.deepEqual(await migrate(pool), []);

  const identity = createIdentity(pool, { appOrigin: origin, issuer, clientId: "access-test", clientSecret: "access-test" });
  const grants = new ServiceGrantService(pool);
  const access = createMcpReadAccess({ projects, documents, comments, grants, resolveSession: identity.resolve, origin });
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof ProjectError)) throw error;
    return reply.code(error.statusCode).send({ error: error.message });
  });
  identity.register(app);
  registerServiceGrantRoutes(app, grants, identity.resolve, origin);
  let context: McpReadContext | null = null;
  app.post("/authenticate-test", async (request, reply) => {
    context = await access.authenticate(request);
    if (!context) return reply.code(401).send();
    return reply.code(200).send();
  });

  const urlFor = (id: ProjectId, grantId?: string) =>
    `/api/v1/projects/${id}/service-grants${grantId ? `/${grantId}` : ""}`;
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const browser = (actor: { cookie: string }) => ({ cookie: actor.cookie, origin });
  async function manage(method: InjectOptions["method"], url: string, headers: InjectOptions["headers"], status: number, payload?: object) {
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
  const ownGrants = urlFor(projectId);
  const forbidden = { error: "Forbidden" };
  const noProject = { error: "Project not found" };
  const noGrant = { error: "Service grant not found" };
  const noProjectError = { statusCode: 404, message: noProject.error };
  const noDocument = { statusCode: 404, message: "Document not found" };
  const unauthorized = { statusCode: 401, message: "Unauthorized" };

  await manage("GET", ownGrants, {}, 401);
  await manage("POST", ownGrants, { cookie: maintainer.cookie }, 403, { label: "Reader" });
  await manage("POST", ownGrants, { ...browser(maintainer), origin: "https://other.invalid" }, 403, { label: "Reader" });
  for (const member of [reader, commenter]) {
    assert.deepEqual((await manage("GET", ownGrants, browser(member), 403)).json(), forbidden);
    await manage("POST", ownGrants, browser(member), 403, { label: "Reader" });
    await manage("DELETE", urlFor(projectId, randomUUID()), browser(member), 403);
  }
  const hidden = await manage("GET", ownGrants, browser(admin), 404);
  assert.deepEqual(hidden.json(), noProject);
  assert.deepEqual((await manage("GET", urlFor(missing), browser(admin), 404)).json(), hidden.json());
  assert.deepEqual((await manage("POST", urlFor(otherProject), browser(maintainer), 404, { label: "Reader" })).json(), noProject);
  for (const payload of [
    { label: " " }, { label: "😀".repeat(61) }, { label: "x\0" }, { label: "Reader", expiresInSeconds: 0 },
    { label: "Reader", expiresInSeconds: 86401 }, { label: "Reader", expiresInSeconds: 1.5 },
    { label: "Reader", action: "write" }, { label: "Reader", projectId: otherProject },
  ]) await manage("POST", ownGrants, browser(maintainer), 400, payload);
  assert.deepEqual((await manage("GET", ownGrants, { cookie: maintainer.cookie }, 200)).json(), { grants: [] });

  const issued = (await manage("POST", ownGrants, browser(maintainer), 201, { label: " Reactor reader " })).json();
  const { grant, token } = issued;
  assert.match(token, /^pmr_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(issued).sort(), ["grant", "token"]);
  assert.deepEqual(grant, {
    id: grant.id, action: "read", projectId, label: "Reactor reader", issuedByUserId: maintainer.userId,
    issuedAt: grant.issuedAt, expiresAt: grant.expiresAt, revokedAt: null, revokedByUserId: null,
  });
  assert.equal(Date.parse(grant.expiresAt) - Date.parse(grant.issuedAt), 3_600_000);
  const { rows: [stored] } = await pool.query(
    "SELECT token_hash, issued_at, expires_at FROM mcp_service_grants WHERE id = $1", [grant.id],
  );
  assert.deepEqual(stored.token_hash, hash(token));
  assert.equal(stored.issued_at.toISOString(), grant.issuedAt);
  assert.equal(stored.expires_at.toISOString(), grant.expiresAt);
  assert.deepEqual((await manage("GET", ownGrants, browser(maintainer), 200)).json(), { grants: [grant] });
  if (!upgrade) {
    const productionApp = await App.build({
      databaseUrl: url.href,
      identity: { appOrigin: origin, issuer, clientId: "access-test", clientSecret: "access-test" },
      repositoryFixtureFile: fileURLToPath(new URL("../../../tools/r1-docker/repositories.json", import.meta.url)),
    });
    try {
      const response = await productionApp.inject({ url: ownGrants, headers: browser(maintainer) });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["cache-control"], "no-store");
      assert.deepEqual(response.json(), { grants: [grant] });
    } finally {
      await productionApp.close();
    }
  }
  await manage("GET", ownGrants, bearer(token), 401);
  await manage("GET", ownGrants, { ...browser(maintainer), ...bearer(token) }, 401);
  await manage("GET", ownGrants, { cookie: `${maintainer.cookie}; ${maintainer.cookie}` }, 401);
  await manage("DELETE", urlFor(projectId, grant.id), { cookie: maintainer.cookie }, 403);
  assert.deepEqual((await manage("DELETE", urlFor(otherProject, grant.id), browser(otherMaintainer), 404)).json(), noGrant);
  assert.deepEqual((await manage("DELETE", urlFor(projectId, randomUUID()), browser(maintainer), 404)).json(), noGrant);

  await authenticate({}, 401);
  await authenticate({ cookie: maintainer.cookie }, 403);
  await authenticate({ ...browser(maintainer), origin: "https://other.invalid" }, 403);
  await authenticate({ ...bearer(token), origin: "https://other.invalid" }, 403);
  await authenticate({ ...browser(maintainer), ...bearer(token) }, 401);
  await authenticate({ ...browser(maintainer), authorization: "Bearer invalid" }, 401);
  await authenticate({ ...browser(maintainer), cookie: `${maintainer.cookie}; ${maintainer.cookie}` }, 401);
  await authenticate({ ...bearer(token), cookie: `${sessionCookie}=` }, 401);
  await authenticate({ authorization: `Bearer ${token}, Bearer ${token}` }, 401);
  await authenticate(bearer(`pmr_${randomBytes(32).toString("base64url")}`), 401);

  const service = await requireContext({ ...bearer(token), cookie: "theme=dark" });
  assert.deepEqual(service.principal, { kind: "service", grantId: grant.id, projectId, action: "read" });
  assert.deepEqual((await requireContext({ ...bearer(token), origin })).principal, service.principal);
  const human = await requireContext(browser(maintainer));
  const readOnly = await requireContext(browser(reader));
  const outsider = await requireContext(browser(admin));
  assert.deepEqual(human.principal, { kind: "user", userId: maintainer.userId });
  assert.deepEqual(await service.projectList({ q: "ALPHA" }), {
    projects: [{ id: projectId, name: "Reactor Alpha", description: "", status: "active" }],
  });
  assert.deepEqual(await service.projectList({ q: "private" }), { projects: [] });
  assert.deepEqual(await outsider.projectList({}), { projects: [] });
  assert.deepEqual(await human.projectList({}), await service.projectList({}));
  for (const target of [otherProject, missing]) {
    await assert.rejects(service.documentSearch({ projectId: target, q: "reactor" }), noProjectError);
    await assert.rejects(service.documentRead({ projectId: target, key }), noProjectError);
    await assert.rejects(service.commentList({ projectId: target, key }), noProjectError);
    await assert.rejects(outsider.documentRead({ projectId: target, key }), noProjectError);
  }
  await assert.rejects(outsider.documentRead({ projectId, key }), noProjectError);
  const search = await service.documentSearch({ projectId, q: "reactor" });
  assert.equal(search.total, 1);
  assert.equal(search.results[0].revisionId, current.id);
  assert.equal(search.results[0].key, key);
  assert.deepEqual(search, await human.documentSearch({ projectId, q: "reactor" }));
  assert.deepEqual(await service.documentRead({ projectId, key }), current);
  assert.deepEqual(await service.documentRead({ projectId, key, revisionId: first.id }), first);
  assert.deepEqual(await human.documentRead({ projectId, key, revisionId: proposal.id }), proposal);
  await assert.rejects(service.documentRead({ projectId, key, revisionId: proposal.id }), noDocument);
  await assert.rejects(readOnly.documentRead({ projectId, key, revisionId: proposal.id }), noDocument);
  await assert.rejects(service.documentRead({ projectId, key, revisionId: foreign.id }), noDocument);
  await assert.rejects(service.commentList({ projectId, key, revisionId: proposal.id }), noDocument);
  await assert.rejects(human.commentList({ projectId, key, revisionId: proposal.id }), noDocument);
  await assert.rejects(service.commentList({ projectId, key, revisionId: foreign.id }), noDocument);
  assert.deepEqual(await service.commentList({ projectId, key, revisionId: current.id }), { comments: [] });
  assert.deepEqual(await service.commentList({ projectId, key, revisionId: first.id }), { comments: [resolved] });
  assert.deepEqual(await human.commentList({ projectId, key }), { comments: [resolved] });

  await documents.withAccess(maintainer, projectId, (access) => documents.archive(access, key, current.id));
  await assert.rejects(service.documentRead({ projectId, key }), noDocument);
  assert.deepEqual(await service.documentSearch({ projectId, q: "reactor" }), { total: 0, results: [] });
  assert.deepEqual(await service.documentRead({ projectId, key, revisionId: current.id }), current);
  assert.deepEqual(await service.commentList({ projectId, key, revisionId: first.id }), { comments: [resolved] });

  const expiring = (await manage("POST", ownGrants, browser(maintainer), 201, { label: "Expiring", expiresInSeconds: 86400 })).json();
  assert.equal(Date.parse(expiring.grant.expiresAt) - Date.parse(expiring.grant.issuedAt), 86_400_000);
  const expiredContext = await requireContext(bearer(expiring.token));
  await pool.query(`
    UPDATE mcp_service_grants SET issued_at = now() - interval '2 seconds', expires_at = now() - interval '1 second'
    WHERE id = $1
  `, [expiring.grant.id]);
  await authenticate(bearer(expiring.token), 401);
  await assert.rejects(expiredContext.projectList({}), unauthorized);

  await projects.setMemberRole(maintainer, projectId, reader.userId, null);
  await assert.rejects(readOnly.documentRead({ projectId, key, revisionId: first.id }), noProjectError);
  assert.deepEqual(await readOnly.projectList({}), { projects: [] });
  await manage("DELETE", urlFor(projectId, grant.id), browser(reader), 404);
  await pool.query("UPDATE app_sessions SET expires_at = statement_timestamp() WHERE token_hash = $1", [reader.digest]);
  await authenticate(browser(reader), 401);
  await assert.rejects(readOnly.projectList({}), unauthorized);

  await projects.replaceMaintainer(admin, projectId, maintainer.userId, commenter.userId);
  await assert.rejects(human.documentRead({ projectId, key, revisionId: proposal.id }), noProjectError);
  await manage("POST", ownGrants, browser(maintainer), 404, { label: "Stale maintainer" });
  await projects.setMemberRole(commenter, projectId, maintainer.userId, "reader");
  await assert.rejects(human.documentRead({ projectId, key, revisionId: proposal.id }), noDocument);
  assert.deepEqual(await human.documentRead({ projectId, key, revisionId: first.id }), first);
  await manage("POST", ownGrants, browser(maintainer), 403, { label: "Demoted maintainer" });
  assert.deepEqual(await service.documentRead({ projectId, key, revisionId: first.id }), first);

  async function waitForLock(fragment: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { rows: [{ waiting }] } = await pool.query<{ waiting: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()
          AND query LIKE $2 AND wait_event_type = 'Lock'
        ) AS waiting
      `, [schema, `%${fragment}%`]);
      if (waiting) return;
      await delay(20);
    }
    assert.fail("Expected concurrent operation to wait for a database row lock");
  }

  const proof = await grants.authenticate(token);
  assert.ok(proof);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const inFlight = grants.withRead(proof, projectId, async (lockedAccess) => {
    entered.resolve();
    await release.promise;
    return documents.getPublished(lockedAccess, key, first.id);
  });
  await Promise.race([entered.promise, inFlight]);
  const revoking = manage("DELETE", urlFor(projectId, grant.id), browser(commenter), 204);
  try {
    await waitForLock("FOR NO KEY UPDATE");
  } finally {
    release.resolve();
    await Promise.all([inFlight, revoking]);
  }
  assert.deepEqual(await inFlight, first);
  let listed = (await manage("GET", ownGrants, browser(commenter), 200)).json();
  const revoked = listed.grants.find((row: { id: string }) => row.id === grant.id);
  assert.equal(revoked.revokedByUserId, commenter.userId);
  assert.ok(Date.parse(revoked.revokedAt) >= Date.parse(grant.issuedAt));
  await manage("DELETE", urlFor(projectId, grant.id), browser(commenter), 204);
  listed = (await manage("GET", ownGrants, browser(commenter), 200)).json();
  assert.deepEqual(listed.grants.find((row: { id: string }) => row.id === grant.id), revoked);
  await authenticate(bearer(token), 401);
  await assert.rejects(service.documentRead({ projectId, key, revisionId: first.id }), unauthorized);

  const racing = (await manage("POST", ownGrants, browser(commenter), 201, { label: "Revocation wins" })).json();
  const writer = await pool.connect();
  try {
    await writer.query("BEGIN");
    await writer.query("SELECT id FROM projects WHERE id = $1 FOR KEY SHARE", [projectId]);
    await writer.query(`
      UPDATE mcp_service_grants SET revoked_at = statement_timestamp(), revoked_by_user_id = $2 WHERE id = $1
    `, [racing.grant.id, commenter.userId]);
    const racingContext = await requireContext(bearer(racing.token));
    const pending = assert.rejects(racingContext.documentRead({ projectId, key, revisionId: first.id }), unauthorized);
    try {
      await waitForLock("WITH locked_grant");
    } finally {
      await writer.query("COMMIT");
      await pending;
    }
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
  }
  await authenticate(bearer(racing.token), 401);

  const logged = log.join("");
  const listedBody = JSON.stringify(listed);
  for (const secret of [token, expiring.token, racing.token, maintainer.token, commenter.token]) {
    assert.equal(logged.includes(secret), false);
    assert.equal(logged.includes(hash(secret).toString("hex")), false);
    assert.equal(listedBody.includes(secret), false);
    assert.equal(listedBody.includes(hash(secret).toString("hex")), false);
  }
  assert.doesNotMatch(logged, /"authorization":|"cookie":|"token_hash":/i);
}
