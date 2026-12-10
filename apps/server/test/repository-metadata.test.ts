import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { createLoopbackTls } from "../../../tools/r0-identity/tls.ts";
import { App } from "../src/bootstrap/App.ts";
import { readConfig } from "../src/bootstrap/Config.ts";
import { createPool } from "../src/db/Pool.ts";
import { repositoryMetadataSource } from "../src/projects/RepositoryMetadata.ts";
import { RepositoryUrls } from "../src/projects/RepositoryUrls.ts";

const origin = "https://app.example.invalid";
const issuer = "https://issuer.example.invalid";
const baseEnv = {
  APP_ORIGIN: origin, OIDC_ISSUER: issuer, OIDC_CLIENT_ID: "tests", OIDC_CLIENT_SECRET: "tests",
  DATABASE_URL: "postgresql://db.example.invalid/test",
};
const database = process.env.R1_PROJECTS_TEST_DATABASE_URL;
const unavailable = { statusCode: 503, message: "Repository metadata source unavailable" };

test("Gitea metadata is opt-in and shares the validated web URL configuration", () => {
  assert.throws(() => readConfig(baseEnv), /Set R1_REPOSITORY_FIXTURE_FILE or R1_GITEA_TOKEN_FILE/);
  const { appConfig: fixture } = readConfig({ ...baseEnv, R1_REPOSITORY_FIXTURE_FILE: "fixture.json" });
  assert.equal(fixture.repositoryFixtureFile, "fixture.json");
  assert.equal(fixture.giteaTokenFile, undefined);

  const { appConfig: live } = readConfig({
    ...baseEnv, R1_GITEA_TOKEN_FILE: "secret", R32_GITEA_INSTANCE_ID: "test-instance",
    R32_GITEA_BASE_URL: "https://git.example.invalid/gitea/",
  });
  assert.equal(live.repositoryFixtureFile, undefined);
  assert.equal(live.giteaTokenFile, "secret");
  const urls = new RepositoryUrls(origin, live.gitea, () => assert.fail("Canonical Gitea settings rejected"));
  assert.deepEqual(urls.giteaInstance, { instanceId: "test-instance", baseUrl: "https://git.example.invalid/gitea" });
  for (const baseUrl of [undefined, "http://git.example.invalid", "https://app.example.invalid:4040/gitea",
    "https://git.example.invalid/gitea/../other", "https://git.example.invalid/gitea?mode=prod"]) {
    const invalid = new RepositoryUrls(origin, { instanceId: "test-instance", baseUrl }, () => {});
    assert.throws(() => repositoryMetadataSource(invalid, live), /R1_GITEA_TOKEN_FILE requires/);
  }
});

test("private repository metadata over the configured Gitea HTTPS API", { timeout: 25_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "obsidian-r1-gitea-"));
  const tls = createLoopbackTls(directory);
  const originalCAs = getCACertificates();
  const tokenFile = join(directory, "gitea-token");
  const fixtureFile = join(directory, "repositories.json");
  let token = randomBytes(20).toString("hex");
  let calls = 0;
  let redirectCalls = 0;
  let respond: (locator: string, call: number) => { status: number; body?: unknown } | undefined;
  const server = createServer(tls.server, (request, response) => {
    ++calls;
    if (request.url === "/redirect-target") ++redirectCalls;
    const prefix = "/gitea/api/v1/repos/";
    if (request.headers.authorization !== `token ${token}`) {
      response.writeHead(401).end(`Gitea diagnostic with ${token} and ${tokenFile}`);
    } else if (request.method !== "GET" || request.headers.accept !== "application/json" || !request.url?.startsWith(prefix)) {
      response.writeHead(400).end();
    } else {
      const result = respond(request.url.slice(prefix.length), calls);
      if (!result) return;
      if (result.status === 302) response.setHeader("Location", "/redirect-target");
      response.writeHead(result.status, { "Content-Type": "application/json" }).end(JSON.stringify(result.body));
    }
  });
  t.after(async () => {
    setDefaultCACertificates(originalCAs);
    await new Promise<void>((complete) => {
      server.close(() => complete());
      server.closeAllConnections();
    });
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `https://127.0.0.1:${address.port}/gitea`;
  const gitea = { instanceId: "test-instance", baseUrl };
  const urls = new RepositoryUrls(origin, gitea, () => assert.fail("Gitea settings rejected"));
  const locator = "ops/private";
  const selector = { provider: "gitea" as const, locator };
  const record = (name: string, id = 42) => ({
    id, full_name: name, html_url: `${baseUrl}/${name}`, default_branch: "develop", description: "Private repository", private: true,
  });
  respond = (name) => ({ status: 200, body: record(name) });

  const metadata = {
    provider: "gitea", repositoryId: "test-instance:42", name: locator, url: `${baseUrl}/${locator}`,
    defaultBranch: "develop", projectName: "private", description: "Private repository", status: "active",
  };
  const fixture = { ...metadata, repositoryId: "test-instance:100", locator };
  const github = { ...fixture, provider: "github", repositoryId: "1", url: `https://github.com/${locator}` };
  await writeFile(fixtureFile, JSON.stringify([fixture, github]));
  await writeFile(tokenFile, `${token}\r\n`, { mode: 0o600 });
  const source = repositoryMetadataSource(urls, { giteaTokenFile: tokenFile, repositoryFixtureFile: fixtureFile });

  await assert.rejects(source.resolve(selector), unavailable);
  assert.equal(calls, 0, "TLS must reject the private CA until trusted");
  setDefaultCACertificates([...originalCAs, tls.ca]);
  assert.deepEqual(await source.resolve(selector), metadata);
  assert.equal((await source.resolve({ ...selector, provider: "github" }))?.repositoryId, "1");
  const fixtureOnly = repositoryMetadataSource(urls, { repositoryFixtureFile: fixtureFile });
  assert.equal((await fixtureOnly.resolve(selector))?.repositoryId, "test-instance:100");

  await t.test("restrict input and verify the canonical response and numeric identity", async () => {
    const before = calls;
    for (const bad of ["ops/team/private", "../private", "ops/private.git", "https://other.invalid/private"]) {
      assert.equal(await source.resolve({ ...selector, locator: bad }), undefined);
    }
    assert.equal(calls, before);
    for (const body of [record("ops/other"), { ...record(locator), html_url: "https://other.invalid/ops/private" },
      { ...record(locator), html_url: `${baseUrl}/${locator}/` }]) {
      respond = () => ({ status: 200, body });
      assert.equal(await source.resolve(selector), undefined);
    }
    for (const id of [-1, 0, 1.5, "42", Number.MAX_SAFE_INTEGER + 1]) {
      respond = () => ({ status: 200, body: { ...record(locator), id } });
      await assert.rejects(source.resolve(selector), unavailable);
    }
  });

  await t.test("do not follow redirects or fall back on any Gitea failure", async () => {
    respond = () => ({ status: 302 });
    await assert.rejects(source.resolve(selector), unavailable);
    assert.equal(redirectCalls, 0);
    respond = () => ({ status: 404 });
    assert.equal(await source.resolve(selector), undefined);
    respond = () => ({ status: 500, body: { diagnostic: token } });
    await assert.rejects(source.resolve(selector), unavailable);
    respond = () => undefined;
    await assert.rejects(source.resolve(selector), unavailable);
  });

  await t.test("read the mounted token for each lookup and sanitize credential failures", async () => {
    respond = (name) => ({ status: 200, body: record(name) });
    token = randomBytes(20).toString("hex");
    await assert.rejects(source.resolve(selector), unavailable);
    await writeFile(tokenFile, `${token}\n`);
    assert.deepEqual(await source.resolve(selector), metadata);
    const before = calls;
    await writeFile(tokenFile, "two\nlines\n");
    await assert.rejects(source.resolve(selector), unavailable);
    await rm(tokenFile);
    await assert.rejects(source.resolve(selector), unavailable);
    assert.equal(calls, before);
    await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  });

  await t.test("register and refresh via HTTP with the same project and first maintainer", {
    skip: database ? false : "Set R1_PROJECTS_TEST_DATABASE_URL to a local test database",
  }, async (t) => {
    assert.ok(database);
    const schema = `gitea_test_${randomBytes(8).toString("hex")}`;
    const management = createPool(database);
    const dbUrl = new URL(database);
    dbUrl.searchParams.set("options", `-c search_path=${schema}`);
    const pool = createPool(dbUrl.href);
    let app: Awaited<ReturnType<typeof App.build>> | undefined;
    t.after(async () => {
      try {
        await app?.close();
        await pool.end();
        await management.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await management.end();
      }
    });
    await management.query(`CREATE SCHEMA ${schema}`);
    const { appConfig } = readConfig({ ...baseEnv, DATABASE_URL: dbUrl.href, R1_GITEA_TOKEN_FILE: tokenFile,
      R32_GITEA_INSTANCE_ID: gitea.instanceId, R32_GITEA_BASE_URL: gitea.baseUrl });
    app = await App.build(appConfig);

    const adminId = randomUUID();
    const maintainerUserId = randomUUID();
    const session = randomBytes(32).toString("base64url");
    await pool.query(`INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, 'admin'), ($3, $2, 'maintainer')`,
      [adminId, issuer, maintainerUserId]);
    await pool.query(`INSERT INTO app_platform_admin (issuer, subject) VALUES ($1, 'admin')`, [issuer]);
    await pool.query(`INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')`,
      [createHash("sha256").update(session).digest(), adminId]);
    const register = (name: string, maintainer = maintainerUserId, requestOrigin = origin) => app!.inject({
      url: "/api/v1/projects", method: "POST",
      headers: { origin: requestOrigin, cookie: `__Host-project_memory_session=${session}` },
      payload: { provider: "gitea", locator: name, maintainerUserId: maintainer },
    });
    const before = calls;
    assert.equal((await register(locator, maintainerUserId, "https://other.invalid")).statusCode, 403);
    assert.equal(calls, before);
    const first = await register(locator);
    assert.equal(first.statusCode, 201);
    assert.equal(calls, before + 2);
    assert.equal(first.json().repository.repositoryId, "test-instance:42");

    const renamed = "ops/renamed";
    const second = await register(renamed, adminId);
    assert.equal(second.statusCode, 200);
    assert.equal(calls, before + 4);
    assert.equal(second.json().id, first.json().id);
    assert.equal(second.json().repository.url, `${baseUrl}/${renamed}`);
    assert.deepEqual((await pool.query("SELECT user_id, role FROM project_memberships")).rows,
      [{ user_id: maintainerUserId, role: "maintainer" }]);

    const next = calls + 1;
    respond = (name, call) => ({ status: 200, body: record(name, call === next ? 50 : 51) });
    assert.equal((await register("ops/reassigned")).statusCode, 422);
    assert.equal(calls, next + 1);
    assert.equal((await pool.query("SELECT id FROM projects")).rowCount, 1);
  });
});
