import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { CodeLinks, EvidenceManifest } from "@project-memory/contracts/code-links";
import type { EvidenceRecord } from "@project-memory/contracts/code-links";
import { CommitSha } from "@project-memory/contracts/ids";
import { CodeSymbolRef, DocumentRevision } from "@project-memory/contracts/knowledge";
import { App } from "../src/bootstrap/App.ts";
import { createPool } from "../src/db/Pool.ts";
import { migrate } from "../src/db/Migrations.ts";

const database = process.env.R32_CODE_LINKS_TEST_DATABASE_URL;
const giteaObservations = process.env.R32_GITEA_TEST_OBSERVATIONS;
const origin = "https://docs.example.invalid";
const issuer = "https://login.example.invalid";
const migrations = new URL("../migrations/", import.meta.url);
const checkedAt = "2026-12-09T12:15:00Z";
const missingProject = { error: "Project not found" };
const missingDocument = { error: "Document not found" };
const noCodeLink = { error: "Code link not found" };
const key = "architecture/backend";

const options = { skip: database ? false : "Set R32_CODE_LINKS_TEST_DATABASE_URL to an isolated PostgreSQL 19 test database" };
test("R3.2 code links over HTTP on a clean PostgreSQL schema", options, (t) => checkCodeLinks(t, false));
test("R3.2 upgrades 009 with existing GitHub and GitLab bindings", options, (t) => checkCodeLinks(t, true));

type ObservedGitea = { origin: string; repositories: {
  locator: string; repositoryId: string; webUrl: string; defaultBranch: string;
  refs: Record<string, string>;
  declarations: { commitSha: string; path: string; blobOid: string; symbol: string; lineStart: number; lineEnd: number; baseUrl: string }[];
}[] };

async function checkCodeLinks(t: TestContext, upgrade: boolean) {
  assert.ok(database);
  const schema = `code_links_test_${randomBytes(8).toString("hex")}`;
  const dbUrl = new URL(database);
  dbUrl.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPool(dbUrl.href);
  const files = await mkdtemp(join(tmpdir(), "code-links-test-"));
  const manifest = join(files, "manifest.json");
  const metadata = join(files, "repositories.json");
  let app: Awaited<ReturnType<typeof App.build>> | undefined;
  let endpoint = "";
  t.after(async () => {
    try {
      await app?.close();
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
      await rm(files, { recursive: true, force: true });
    }
  });
  await pool.query(`CREATE SCHEMA ${schema}`);

  const names = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort();
  assert.equal(names[9], "010-gitea-repository-provider.sql");
  if (upgrade) {
    await pool.query("CREATE TABLE schema_migrations (version bigint PRIMARY KEY, name text NOT NULL, checksum text NOT NULL)");
    for (const [index, name] of names.slice(0, 9).entries()) {
      const sql = await readFile(new URL(name, migrations), "utf8");
      await pool.query(sql);
      await pool.query("INSERT INTO schema_migrations VALUES ($1, $2, $3)", [index + 1, name,
        createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex")]);
    }
  } else {
    assert.deepEqual(await migrate(pool), names);
  }

  async function session(subject: string) {
    const userId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, $3)", [userId, issuer, subject]);
    await pool.query("INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')",
      [createHash("sha256").update(token).digest(), userId]);
    return { userId, cookie: `__Host-project_memory_session=${token}` };
  }

  const admin = await session("admin");
  const maintainer = await session("maintainer");
  const reader = await session("reader");
  await pool.query("INSERT INTO app_platform_admin (issuer, subject) VALUES ($1, 'admin')", [issuer]);
  const legacy = await Promise.all([
    { provider: "github", id: "legacy-github", bindingUrl: "https://github.com/team/legacy" },
    { provider: "gitlab", id: "legacy-gitlab", bindingUrl: "https://gitlab.com/group/team/legacy" },
  ].map(async ({ provider, id, bindingUrl }) => {
    const { rows: [project] } = await pool.query<{ id: string }>(`
      INSERT INTO projects (name, description, status, repository_provider, repository_id, repository_name, repository_url, default_branch)
      VALUES ($1, 'Preexisting', 'active', $2, $1, $1, $3, 'main') RETURNING id
    `, [id, provider, bindingUrl]);
    await pool.query("INSERT INTO project_memberships VALUES ($1, $2, 'maintainer')", [project.id, maintainer.userId]);
    return { projectId: project.id, bindingUrl, repository: { provider, repositoryId: id } };
  }));

  async function snapshot() {
    return {
      migrations: (await pool.query("SELECT * FROM schema_migrations WHERE version <= 9 ORDER BY version")).rows,
      projects: (await pool.query("SELECT * FROM projects ORDER BY id")).rows,
      roles: (await pool.query("SELECT * FROM project_memberships ORDER BY project_id, user_id")).rows,
      sessions: (await pool.query("SELECT * FROM app_sessions ORDER BY user_id")).rows,
    };
  }
  const before = await snapshot();
  const observations: ObservedGitea | undefined = giteaObservations ? JSON.parse(await readFile(giteaObservations, "utf8")) : undefined;
  const giteaOrigin = observations?.origin ?? "https://gitea-r32.example.invalid:40224";
  const localRepo = { provider: "gitea", repositoryId: "r32-local:42" };
  function fixture(locator: string, repositoryId: string, url: string) {
    return { provider: "gitea", locator, repositoryId, url, name: locator, defaultBranch: "main",
      projectName: locator, description: "Synthetic R3.2 fixture", status: "active" };
  }
  const repositoryFixtures = [
    fixture("team/demo", localRepo.repositoryId, `${giteaOrigin}/team/demo`),
    fixture("team/other", "other-instance:42", `${giteaOrigin}/team/other`),
    fixture("team/different-host", "r32-local:43", "https://another.example.invalid/team/different-host"),
    ...(observations?.repositories.map((repo) => fixture(repo.locator, `r32-local:${repo.repositoryId}`, repo.webUrl)) ?? []),
  ];
  await writeFile(metadata, JSON.stringify(repositoryFixtures));

  async function restart(sourceEvidenceFile?: string, enableGitea = true) {
    await app?.close();
    app = await App.build({ databaseUrl: dbUrl.href, repositoryFixtureFile: metadata, sourceEvidenceFile,
      gitea: enableGitea ? { instanceId: "r32-local", baseUrl: giteaOrigin } : undefined,
      identity: { issuer, appOrigin: origin, clientId: "code-links", clientSecret: "code-links" } });
    endpoint = await app.listen({ host: "127.0.0.1", port: 0 });
  }

  async function request(path: string, actor?: typeof reader, method = "GET", body?: unknown) {
    const headers: Record<string, string> = { Origin: origin };
    if (actor) headers.Cookie = actor.cookie;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(endpoint + path, { method, headers, body: JSON.stringify(body), redirect: "manual",
      signal: AbortSignal.timeout(10_000) });
    if (path.includes("/code-links")) assert.equal(response.headers.get("Cache-Control"), "no-store");
    const location = response.headers.get("Location");
    const content = [204, 303].includes(response.status) ? undefined : await response.json();
    return { status: response.status, location, content, referrer: response.headers.get("Referrer-Policy") };
  }

  const projects = "/api/v1/projects";
  const document = (projectId: string, suppliedKey = key) => `${projects}/${projectId}/documents/${encodeURIComponent(suppliedKey)}`;
  const sourceRoute = (projectId: string, suppliedKey = key) => `${document(projectId, suppliedKey)}/code-links`;
  const address = (route: string, revisionId: string) => `${route}?${new URLSearchParams({ revisionId })}`;
  const opening = (route: string, revisionId: string, symbol: string) => `${route}/open?${new URLSearchParams({ revisionId, symbol })}`;
  const register = (locator: string) => request(projects, admin, "POST", { provider: "gitea", locator, maintainerUserId: maintainer.userId });

  await restart(manifest, false);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await migrate(pool), []);
  assert.equal((await register("team/demo")).status, 422);
  await restart();
  assert.equal((await register("team/other")).status, 422);
  assert.equal((await register("team/different-host")).status, 422);
  const local = await register("team/demo");
  assert.equal(local.status, 201);
  const projectId: string = local.content.id;
  assert.deepEqual(local.content.repository.repositoryId, localRepo.repositoryId);
  const member = `${projects}/${projectId}/members/${reader.userId}`;
  assert.equal((await request(member, maintainer, "PUT", { role: "reader" })).status, 204);

  const ref = (symbol: string, path: string, commitSha = "a".repeat(40), repository = localRepo) => CodeSymbolRef.parse({
    symbol, source: { type: "repository", repository, path, commitSha, lines: { start: 1, end: 1 } },
    verification: { status: "verified", checkedAt },
  });
  async function publish(project: string, codeSymbols: CodeSymbolRef[], expectedRevisionId: string | null = null,
    suppliedKey = key, proposal = false) {
    const path = document(project, suppliedKey);
    const response = await request(proposal ? `${path}/proposals` : path, maintainer, proposal ? "POST" : "PUT", {
      kind: "architecture", origin: "manual", state: { role: "fact", verification: "unverified" }, expectedRevisionId,
      sources: [], codeSymbols, markdown: `# Sources\n\n\`\`\`mermaid\nflowchart LR\nA-->B\n\`\`\`\n\n` +
        `\`\`\`architecture-map\n${JSON.stringify({ version: 1, nodes: [{ id: "A", title: "A", links: [{
          kind: "source", label: "Kotlin", symbol: codeSymbols[0]?.symbol ?? "Absent" }] }] })}\n\`\`\``,
    });
    assert.equal(response.status, 201, JSON.stringify(response.content));
    return DocumentRevision.parse(response.content.revision);
  }

  function proof(revision: DocumentRevision, reference: CodeSymbolRef, result: EvidenceRecord["result"] = {
    kind: "declaration", declarationId: reference.symbol, lines: { start: 10, end: 21 },
  }): EvidenceRecord {
    const { repository, commitSha, path } = reference.source;
    return EvidenceManifest.parse({ version: 1, records: [{ projectId: revision.projectId, key: revision.key, revisionId: revision.id,
      symbol: reference.symbol, repository, commitSha, path, blobSha: "c".repeat(40), checkedAt,
      provenance: { kind: "local-git", snapshotId: "isolated-fixture", publishedRef: "refs/tags/demo" },
      extractor: { language: path.endsWith(".kt") ? "kotlin" : "typescript", version: "fixture-v1" }, result }] }).records[0];
  }

  const kotlin = ref("Reader.open(TextRange)", "src/Книга #%.kt");
  const typescript = ref("DocumentStore", "src/store.ts");
  const ambiguous = ref("open", "src/ambiguous.kt");
  const absent = ref("Missing", "src/missing.ts");
  const unverified = ref("ClientVerified", "src/client.ts");
  const wrongPath = ref("WrongPath", "src/wanted.ts");
  const wrongSha = ref("WrongSha", "src/wanted.ts");
  const wrongRepo = ref("WrongRepo", "src/wanted.ts", undefined, { provider: "gitea", repositoryId: "other-instance:42" });
  const duplicate = ref("Duplicate", "src/duplicate.ts");
  const a = await publish(projectId, [kotlin, typescript, ambiguous, absent, unverified, wrongPath, wrongSha, wrongRepo, duplicate, duplicate]);
  const proposed = await publish(projectId, [kotlin], a.id, key, true);
  const moved = ref(typescript.symbol, "src/moved/store.ts", "b".repeat(40));
  const b = await publish(projectId, [kotlin, moved, unverified], a.id);
  const route = sourceRoute(projectId);
  assert.equal(CodeLinks.parse((await request(route, reader)).content).links[0].status, "unverified");
  assert.deepEqual((await request(opening(route, a.id, kotlin.symbol), reader)).content, noCodeLink);
  assert.equal((await request(address(document(projectId), a.id), reader)).status, 200);

  const declaration = { kind: "declaration", declarationId: "DocumentStore", lines: { start: 7, end: 50 } } as const;
  const records = [proof(a, kotlin), proof(a, typescript, declaration), proof(a, ambiguous, { kind: "file", reason: "ambiguous" }),
    proof(a, absent, { kind: "file", reason: "no-match" }), proof(a, ref(wrongPath.symbol, "src/other.ts")),
    proof(a, ref(wrongSha.symbol, wrongSha.source.path, "d".repeat(40))), proof(a, wrongRepo), proof(a, duplicate),
    proof(proposed, kotlin), proof(b, moved, declaration)];
  const routeChecks: { route: string; revisionId: string; symbol: string; location: string }[] = [];

  for (const old of legacy) {
    const legacyRef = ref("Existing", "nested/legacy.ts", undefined, old.repository);
    const revision = await publish(old.projectId, [legacyRef]);
    records.push(proof(revision, legacyRef));
    const suffix = old.repository.provider === "github" ? "blob" : "-/blob";
    routeChecks.push({ route: sourceRoute(old.projectId), revisionId: revision.id, symbol: legacyRef.symbol,
      location: `${old.bindingUrl}/${suffix}/${legacyRef.source.commitSha}/nested/legacy.ts#L10-${suffix === "blob" ? "L" : ""}21` });
  }

  for (const repo of observations?.repositories ?? []) {
    const registration = await register(repo.locator);
    assert.equal(registration.status, 201);
    let expectedRevisionId: string | null = null;
    for (const observation of repo.declarations) {
      const reference = ref(observation.symbol, observation.path, observation.commitSha,
        { provider: "gitea", repositoryId: `r32-local:${repo.repositoryId}` });
      const revision = await publish(registration.content.id, [reference], expectedRevisionId);
      expectedRevisionId = revision.id;
      const lines = { start: observation.lineStart, end: observation.lineEnd };
      const publishedRef = Object.keys(repo.refs).find((ref) => ref.startsWith("refs/heads/r32-") && repo.refs[ref] === observation.commitSha);
      assert.ok(publishedRef);
      records.push({ ...proof(revision, reference, { kind: "declaration", declarationId: reference.symbol, lines }),
        blobSha: CommitSha.parse(observation.blobOid), provenance: { kind: "local-git", snapshotId: repo.locator, publishedRef } });
      routeChecks.push({ route: sourceRoute(registration.content.id), revisionId: revision.id, symbol: reference.symbol,
        location: `${observation.baseUrl}#L${lines.start}-L${lines.end}` });
    }
  }

  await writeFile(manifest, JSON.stringify({ version: 1, records: [{ ...records[0], blobSha: "invalid" }] }));
  await restart(manifest);
  assert.equal((await request(address(document(projectId), a.id), reader)).status, 200);
  assert.equal((await request(opening(route, a.id, kotlin.symbol), reader)).location, null);
  await writeFile(manifest, JSON.stringify({ version: 1, records: [records[0], records[0]] }));
  await restart(manifest);
  assert.equal((await request(address(document(projectId), a.id), reader)).status, 200);
  assert.ok(CodeLinks.parse((await request(address(route, a.id), reader)).content).links.every(({ status }) => status === "unverified"));
  assert.equal((await request(opening(route, a.id, kotlin.symbol), reader)).location, null);

  await writeFile(manifest, JSON.stringify({ version: 1, records }));
  await restart(manifest);
  const links = CodeLinks.parse((await request(address(route, a.id), reader)).content);
  assert.equal(links.revisionId, a.id);
  assert.deepEqual(links.links.map(({ symbol, status }) => [symbol, status]), [
    [kotlin.symbol, "declaration"], [typescript.symbol, "declaration"], [ambiguous.symbol, "file"], [absent.symbol, "file"],
    [unverified.symbol, "unverified"], [wrongPath.symbol, "unverified"], [wrongSha.symbol, "unverified"],
    [wrongRepo.symbol, "unverified"], [duplicate.symbol, "unverified"],
  ]);
  assert.deepEqual(links.links[0], { symbol: kotlin.symbol, status: "declaration", checkedAt,
    openPath: opening(route, a.id, kotlin.symbol), target: { repository: localRepo, path: kotlin.source.path,
      commitSha: kotlin.source.commitSha, lines: { start: 10, end: 21 } } });
  assert.deepEqual(links.links.slice(2, 4).map((link) => link.status === "file" && [link.reason, "lines" in link.target]),
    [["ambiguous", false], ["no-match", false]]);

  const kotlinUrl = `${giteaOrigin}/team/demo/src/commit/${"a".repeat(40)}/src/%D0%9A%D0%BD%D0%B8%D0%B3%D0%B0%20%23%25.kt#L10-L21`;
  for (const [reference, url] of [[kotlin, kotlinUrl],
    [ambiguous, `${giteaOrigin}/team/demo/src/commit/${"a".repeat(40)}/src/ambiguous.kt`],
    [absent, `${giteaOrigin}/team/demo/src/commit/${"a".repeat(40)}/src/missing.ts`]] as const) {
    const redirect = await request(opening(route, a.id, reference.symbol), reader);
    assert.deepEqual(redirect, { status: 303, location: url, content: undefined, referrer: "no-referrer" });
    assert.ok(!redirect.location?.includes(reader.cookie));
  }
  for (const check of routeChecks) {
    const result = await request(opening(check.route, check.revisionId, check.symbol), maintainer);
    assert.equal(result.status, 303);
    assert.equal(result.location, check.location);
  }

  const current = CodeLinks.parse((await request(route, reader)).content);
  assert.equal(current.revisionId, b.id);
  assert.deepEqual(current.links[0], { symbol: kotlin.symbol, status: "stale", previous: { revisionId: a.id, commitSha: kotlin.source.commitSha } });
  assert.equal((await request(opening(route, b.id, kotlin.symbol), reader)).location, null);
  assert.equal((await request(opening(route, b.id, moved.symbol), reader)).location,
    `${giteaOrigin}/team/demo/src/commit/${"b".repeat(40)}/src/moved/store.ts#L7-L50`);
  await writeFile(metadata, JSON.stringify(repositoryFixtures.map((entry) => ({ ...entry, defaultBranch: "renamed-main" }))));
  assert.equal((await register("team/demo")).status, 200);
  assert.equal((await request(opening(route, a.id, kotlin.symbol), reader)).location, kotlinUrl);

  assert.equal((await request(route)).status, 401);
  assert.deepEqual((await request(route, admin)).content, missingProject);
  assert.deepEqual((await request(sourceRoute(randomUUID()), reader)).content, missingProject);
  assert.deepEqual((await request(address(route, proposed.id), maintainer)).content, missingDocument);
  assert.deepEqual((await request(opening(route, proposed.id, kotlin.symbol), maintainer)).content, missingDocument);
  for (const symbol of [wrongRepo.symbol, unverified.symbol, wrongPath.symbol, wrongSha.symbol, duplicate.symbol, "NoSuchSymbol"]) {
    const rejected = await request(opening(route, a.id, symbol), reader);
    assert.equal(rejected.status, 404);
    assert.deepEqual(rejected.content, noCodeLink);
    assert.equal(rejected.location, null);
  }
  assert.equal((await request(`${route}/open?symbol=hello`, reader)).status, 400);
  assert.equal((await request(address(`${document(projectId)}/architecture`, a.id), reader)).status, 200);
  assert.equal((await request(address(`${document(projectId)}/comments`, a.id), reader)).status, 200);
  assert.equal((await request(`${document(projectId)}/archive`, maintainer, "POST", { expectedRevisionId: b.id })).status, 201);
  assert.deepEqual((await request(route, reader)).content, missingDocument);
  assert.equal((await request(opening(route, a.id, kotlin.symbol), reader)).location, kotlinUrl);
  assert.equal((await request(member, maintainer, "DELETE")).status, 204);
  assert.deepEqual((await request(address(route, a.id), reader)).content, missingProject);
  const revoked = await request(opening(route, a.id, kotlin.symbol), reader);
  assert.equal(revoked.status, 404);
  assert.deepEqual(revoked.content, missingProject);
  assert.equal(revoked.location, null);
}
