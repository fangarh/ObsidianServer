import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Fastify from "fastify";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { Pool } from "pg";
import { register } from "tsx/esm/api";
import { bootstrapPlatformAdmin } from "../src/access/PlatformAdmin.ts";

const database = process.env.R1_IDENTITY_TEST_DATABASE_URL;
const origin = "https://app.example.invalid";
const callbackUri = `${origin}/auth/callback`;
const sessionPath = "/api/v1/session";

function cookieFrom(response: LightMyRequestResponse, name: "browser" | "login" | "session") {
  const header = [response.headers["set-cookie"] ?? []].flat()
    .find((value) => value.startsWith(`__Host-project_memory_${name}=`));
  assert.ok(header);
  assert.match(header, /; Path=\//i);
  assert.match(header, /; HttpOnly/i);
  assert.match(header, /; Secure(?:;|$)/i);
  assert.match(header, /; SameSite=Lax/i);
  return header.split(";")[0];
}

async function providerCallback(start: URL, issuer: string, subject: string) {
  const cookies = new Map<string, string>();
  let url = start;
  let form: URLSearchParams | undefined;

  for (let step = 0; step < 12; step++) {
    assert.equal(url.origin, issuer);
    const response = await fetch(url, {
      method: form ? "POST" : "GET",
      body: form,
      headers: { Cookie: [...cookies.values()].join("; ") },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";")[0];
      const name = pair.slice(0, pair.indexOf("="));
      if (pair.endsWith("=")) cookies.delete(name);
      else cookies.set(name, pair);
    }
    const html = await response.text();
    const location = response.headers.get("location");
    if ([302, 303].includes(response.status) && location) {
      url = new URL(location, url);
      if (`${url.origin}${url.pathname}` === callbackUri) {
        assert.ok(url.searchParams.get("code"));
        return url;
      }
      form = undefined;
      continue;
    }

    assert.equal(response.status, 200);
    const action = html.match(/<form autocomplete="off" action="([^"]+)" method="post">/u)?.[1];
    const prompt = html.match(/name="prompt" value="(login|consent)"/u)?.[1];
    assert.ok(action && prompt, "Expected the synthetic issuer's login or consent page");
    url = new URL(action, url);
    form = new URLSearchParams({ prompt });
    if (prompt === "login") {
      form.set("login", subject);
      form.set("password", "synthetic");
    }
  }
  throw new Error("Synthetic issuer did not issue an authorization code");
}

test("R1 identity through a TLS OIDC issuer and PostgreSQL", {
  skip: database ? false : "Set R1_IDENTITY_TEST_DATABASE_URL to a local test database",
  timeout: 30_000,
}, async (t) => {
  // Match the server's loader for the installed TypeScript contracts.
  const unregister = register();
  t.after(unregister);
  const { createIdentity } = await import("../src/access/Identity.ts");
  // The R0 fixture is a standalone package. For this test install it with npm ci --prefix tools/r0-identity.
  const fixture = new URL("../../../tools/r0-identity/", import.meta.url);
  const { listenIssuer } = await import(new URL("issuer.ts", fixture).href);
  const { createLoopbackTls } = await import(new URL("tls.ts", fixture).href);
  const directory = await mkdtemp(join(tmpdir(), "r1-identity-"));
  const originalCAs = getCACertificates("default");
  const schema = `identity_test_${randomBytes(8).toString("hex")}`;
  const management = new Pool({ connectionString: database });
  const pool = new Pool({ connectionString: database, options: `-c search_path=${schema}` });
  const secondPool = new Pool({ connectionString: database, options: `-c search_path=${schema}` });
  const applications: FastifyInstance[] = [];
  let closeIssuer: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await Promise.all(applications.map((app) => app.close()));
      await closeIssuer?.();
      await Promise.all([pool.end(), secondPool.end()]);
      await management.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await management.end();
      setDefaultCACertificates(originalCAs);
      await rm(directory, { recursive: true, force: true });
    }
  });
  await management.query(`CREATE SCHEMA ${schema}`);
  await pool.query(await readFile(new URL("../migrations/001-identity.sql", import.meta.url), "utf8"));
  const tls = createLoopbackTls(directory);
  setDefaultCACertificates([...originalCAs, tls.ca]);
  const secret = randomBytes(32).toString("base64url");
  const { issuer, close } = await listenIssuer({ redirectUri: callbackUri, subjects: new Set(["r1-admin", "r1-member"]), tls: tls.server, secret });
  closeIssuer = close;

  const legacySessionToken = randomBytes(32).toString("base64url");
  const legacySessionHash = createHash("sha256").update(legacySessionToken).digest();
  const legacySessionCookie = `__Host-project_memory_session=${legacySessionToken}`;
  const legacyUserId = randomUUID();
  await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, 'r1-legacy')", [legacyUserId, issuer]);
  await pool.query(`
    INSERT INTO app_sessions (token_hash, user_id, expires_at)
    VALUES ($1, $2, statement_timestamp() + interval '30 minutes')
  `, [legacySessionHash, legacyUserId]);
  await pool.query(`
    INSERT INTO app_oidc_logins (token_hash, issuer, state, nonce, code_verifier, expires_at)
    VALUES ($1, $2, 'old-state', 'old-nonce', 'old-verifier', statement_timestamp() + interval '5 minutes')
  `, [randomBytes(32), issuer]);
  await pool.query(await readFile(new URL("../migrations/003-auth-browser-lifecycle.sql", import.meta.url), "utf8"));
  assert.equal((await pool.query("SELECT token_hash FROM app_oidc_logins")).rowCount, 0);
  await pool.query(await readFile(new URL("../migrations/004-auth-login-return-to.sql", import.meta.url), "utf8"));

  function startApp(databasePool = pool) {
    const app = Fastify();
    const identity = createIdentity(databasePool, { issuer, clientId: "r0-identity", clientSecret: secret, appOrigin: origin });
    identity.register(app);
    app.get("/test/principal", (request) => identity.resolve(request));
    applications.push(app);
    return app;
  }

  let app = startApp();
  async function begin(subject: string, {
    cookies, nonce, returnTo,
  }: { cookies?: string; nonce?: string; returnTo?: string } = {}) {
    const url = returnTo === undefined ? "/auth/login" : `/auth/login?${new URLSearchParams({ returnTo })}`;
    const start = await app.inject({ url, headers: cookies ? { Cookie: cookies } : undefined });
    assert.equal(start.statusCode, 302);
    const browser = cookieFrom(start, "browser");
    const cookie = `${browser}; ${cookieFrom(start, "login")}`;
    const authorization = new URL(start.headers.location!);
    for (const param of ["state", "nonce", "code_challenge"]) assert.ok(authorization.searchParams.get(param));
    assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorization.searchParams.get("redirect_uri"), callbackUri);
    assert.equal(authorization.searchParams.get("scope"), "openid");
    assert.equal(authorization.searchParams.has("returnTo"), false);
    if (nonce) authorization.searchParams.set("nonce", nonce);
    return { callback: await providerCallback(authorization, issuer, subject), cookie, browser };
  }

  function finish({ callback, cookie }: Awaited<ReturnType<typeof begin>>, session?: string) {
    return app.inject({ url: `${callback.pathname}${callback.search}`, headers: { Cookie: session ? `${cookie}; ${session}` : cookie } });
  }

  async function session(cookie: string) {
    const response = await app.inject({ url: sessionPath, headers: { Cookie: cookie } });
    assert.equal(response.statusCode, 200);
    return response.json<{ userId: string; platformAdmin: boolean }>();
  }

  assert.equal((await app.inject(sessionPath)).statusCode, 401);
  assert.deepEqual(await session(legacySessionCookie), { userId: legacyUserId, platformAdmin: false });
  const projectPath = `/projects/${randomUUID()}`;
  const documentKey = "decisions/catalog-v1.md";
  const documentPath = `${projectPath}?${new URLSearchParams({ doc: documentKey })}`;
  const revision = randomUUID();
  const revisionPath = `${documentPath}&revision=${revision}`;
  const sectionName = "прежний-раздел";
  const sectionPath = `${revisionPath}#${encodeURIComponent(sectionName)}`;
  const invalidPaths = [
    "", "/api/v1/session", "/projects/invalid", `${projectPath}/`, `${projectPath}?view=1`,
    `${projectPath}#details`, `${projectPath}\n`, `${origin}/`, "https://example.invalid/", "%2F",
    "/?doc=overview", `${projectPath}?`, `${projectPath}?doc=`, `${projectPath}?doc=Requirements`,
    `${projectPath}?doc=${"a".repeat(201)}`, `${projectPath}?revision=${revision}`,
    `${documentPath}&revision=`, `${documentPath}&revision=invalid`, `${documentPath}&doc=overview`,
    `${revisionPath}&revision=${revision}`, `${documentPath}&view=1`, `${revisionPath}#`, `${revisionPath}#%`,
    `${revisionPath}#%00`, `${projectPath}?q=`, `${projectPath}?q=++`, `${projectPath}?q=${"a".repeat(201)}`,
    `${projectPath}?q=SourceMap&q=Reader`, `${projectPath}?q=SourceMap&doc=overview`, `${projectPath}?q=SourceMap#details`,
    `${projectPath}?q=%00`,
    "/?access=project", "/?access=platform&doc=overview", `${projectPath}?access=platform`,
    `${projectPath}?access=project&doc=overview`, `${projectPath}?access=project#details`,
    "/?prompts=project", "/?prompts=platform&access=platform", `${projectPath}?prompts=platform`,
    `${projectPath}?prompts=project&doc=overview`, `${projectPath}?prompts=project#details`,
    "/?skills=project", `${projectPath}?skills=platform`,
    `${projectPath}?skills=project&doc=overview`, `${projectPath}?skills=project#details`,
  ];
  const invalidQueries = invalidPaths.map((returnTo) => new URLSearchParams({ returnTo }).toString());
  invalidQueries.push("returnTo=/&returnTo=/");
  for (const query of invalidQueries) {
    const invalid = await app.inject(`/auth/login?${query}`);
    assert.equal(invalid.statusCode, 400, query);
    assert.deepEqual(invalid.json(), { error: "Invalid returnTo" });
    assert.equal(invalid.headers.location, undefined);
    assert.equal(invalid.headers["set-cookie"], undefined);
  }
  assert.equal((await pool.query("SELECT token_hash FROM app_oidc_logins")).rowCount, 0);

  const legacyAttempt = await begin("r1-member", { cookies: legacySessionCookie });
  const legacyLogout = await app.inject({ method: "POST", url: "/auth/logout", headers: { Cookie: legacySessionCookie, Origin: origin } });
  assert.equal(legacyLogout.statusCode, 204);
  assert.equal((await finish(legacyAttempt, legacySessionCookie)).statusCode, 400);
  assert.equal((await app.inject({ url: sessionPath, headers: { Cookie: legacySessionCookie } })).statusCode, 401);

  const documentResponse = await finish(await begin("r1-member", { returnTo: documentPath }));
  assert.equal(documentResponse.statusCode, 302);
  assert.equal(documentResponse.headers.location, documentPath);
  const suppliedRevisionPath = `${projectPath}?revision=${revision.toUpperCase()}&doc=${documentKey}`;
  const revisionLogin = await begin("r1-member", { returnTo: `${suppliedRevisionPath}#${sectionName}` });
  revisionLogin.callback.searchParams.set("returnTo", documentPath);
  const revisionResponse = await finish(revisionLogin);
  assert.equal(revisionResponse.statusCode, 302);
  assert.equal(revisionResponse.headers.location, sectionPath);
  await session(cookieFrom(revisionResponse, "session"));
  assert.equal((await finish(revisionLogin)).statusCode, 400);

  const q = "карта SourceMap + диапазоны";
  const suppliedSearchPath = `${projectPath}?q=${encodeURIComponent(q)}`;
  const searchResponse = await finish(await begin("r1-member", { returnTo: suppliedSearchPath }));
  assert.equal(searchResponse.statusCode, 302);
  assert.equal(searchResponse.headers.location, `${projectPath}?${new URLSearchParams({ q })}`);

  const memberLogin = await begin("r1-member");
  const oldApp = applications.shift()!;
  await oldApp.close();
  app = startApp();
  const memberAttempts = await Promise.all([finish(memberLogin), finish(memberLogin)]);
  assert.deepEqual(memberAttempts.map(({ statusCode }) => statusCode).sort(), [302, 400]);
  const memberResponse = memberAttempts.find(({ statusCode }) => statusCode === 302)!;
  assert.equal(memberResponse.headers.location, sessionPath);
  assert.equal((await finish(memberLogin)).statusCode, 400);
  const memberCookie = cookieFrom(memberResponse, "session");
  const member = await session(memberCookie);
  assert.equal(member.platformAdmin, false);

  const admin = { issuer, subject: "r1-admin" };
  const assignments = await Promise.all([
    bootstrapPlatformAdmin(pool, issuer, admin),
    bootstrapPlatformAdmin(pool, issuer, admin),
  ]);
  assert.deepEqual(assignments, [admin, admin]);
  await assert.rejects(bootstrapPlatformAdmin(pool, issuer, { issuer, subject: "r1-member" }));
  await assert.rejects(bootstrapPlatformAdmin(pool, issuer, { ...admin, issuer: `${issuer}/different` }));
  assert.equal((await pool.query("SELECT id FROM app_users WHERE subject = $1", [admin.subject])).rowCount, 0);

  const cliDatabase = new URL(database!);
  cliDatabase.searchParams.set("options", `-c search_path=${schema}`);
  const cli = fileURLToPath(new URL("../src/access/bootstrap-admin.ts", import.meta.url));
  const cliEnv = { ...process.env, DATABASE_URL: cliDatabase.href, OIDC_ISSUER: issuer };
  const { stdout } = await promisify(execFile)(process.execPath, [cli, issuer, admin.subject], { env: cliEnv });
  assert.deepEqual(JSON.parse(stdout), admin);
  await assert.rejects(promisify(execFile)(process.execPath, [cli, issuer, "r1-member"], { env: cliEnv }));

  const adminLogin = await begin(admin.subject, { returnTo: "/" });
  const adminResponse = await finish(adminLogin);
  assert.equal(adminResponse.statusCode, 302);
  assert.equal(adminResponse.headers.location, "/");
  const adminCookie = cookieFrom(adminResponse, "session");
  const principal = await session(adminCookie);
  assert.equal(principal.platformAdmin, true);
  assert.notEqual(principal.userId, member.userId);
  assert.deepEqual(await session(memberCookie), member);
  const outsideRoute = await app.inject({ url: "/test/principal", headers: { Cookie: adminCookie } });
  assert.deepEqual(outsideRoute.json(), principal);

  for (const [subject, returnTo] of [
    [admin.subject, "/?access=platform"], ["r1-member", `${projectPath}?access=project`],
    [admin.subject, "/?prompts=platform"], ["r1-member", `${projectPath}?prompts=project`],
    ["r1-member", `${projectPath}?skills=project`],
  ]) {
    const login = await begin(subject, { returnTo });
    const response = await finish(login);
    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.location, returnTo);
    const logout = await app.inject({ method: "POST", url: "/auth/logout", headers: {
      Cookie: `${login.browser}; ${cookieFrom(response, "session")}`, Origin: origin,
    } });
    assert.equal(logout.statusCode, 204);
  }

  const adminCookies = `${adminLogin.browser}; ${adminCookie}`;
  const supersededLogin = await begin(admin.subject, { cookies: adminCookies, returnTo: "/" });
  const rotatedLogin = await begin(admin.subject, { cookies: adminCookies, returnTo: projectPath });
  assert.equal((await finish(supersededLogin, adminCookie)).statusCode, 400);
  rotatedLogin.callback.searchParams.set("returnTo", "/");
  const rotatedResponse = await finish(rotatedLogin, adminCookie);
  assert.equal(rotatedResponse.statusCode, 302);
  assert.equal(rotatedResponse.headers.location, projectPath);
  const rotated = cookieFrom(rotatedResponse, "session");
  assert.deepEqual(await session(rotated), principal);
  assert.equal((await app.inject({ url: sessionPath, headers: { Cookie: adminCookie } })).statusCode, 401);
  await app.close();
  applications.pop();
  app = startApp();
  assert.deepEqual(await session(rotated), principal);

  const wrongState = await begin("r1-member");
  wrongState.callback.searchParams.set("state", "unexpected");
  assert.equal((await finish(wrongState)).statusCode, 400);
  assert.equal((await finish(await begin("r1-member", { nonce: "unexpected" }))).statusCode, 400);
  const wrongVerifier = await begin("r1-member");
  await pool.query("UPDATE app_oidc_logins SET code_verifier = $1", [randomBytes(32).toString("base64url")]);
  assert.equal((await finish(wrongVerifier)).statusCode, 400);
  const expiredLogin = await begin("r1-member", { returnTo: projectPath });
  await pool.query("UPDATE app_oidc_logins SET expires_at = statement_timestamp() - interval '1 second'");
  assert.equal((await finish(expiredLogin)).statusCode, 400);

  const wrongOrigin = await app.inject({ method: "POST", url: "/auth/logout", headers: { Cookie: rotated, Origin: issuer } });
  assert.equal(wrongOrigin.statusCode, 403);
  assert.deepEqual(await session(rotated), principal);
  const otherApp = startApp(secondPool);
  const beforeCallback = await begin("r1-member");
  const canceled = await otherApp.inject({ method: "POST", url: "/auth/logout", headers: { Cookie: beforeCallback.browser, Origin: origin } });
  assert.equal(canceled.statusCode, 204);
  assert.equal((await finish(beforeCallback)).statusCode, 400);

  const nextLogin = await begin(admin.subject, { cookies: `${rotatedLogin.browser}; ${rotated}`, returnTo: projectPath });
  const originalFetch = globalThis.fetch;
  const exchanging = Promise.withResolvers<void>();
  const resumeExchange = Promise.withResolvers<void>();
  globalThis.fetch = async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input);
    if (target.origin === issuer && init?.method === "POST") {
      exchanging.resolve();
      await resumeExchange.promise;
    }
    return originalFetch(input, init);
  };
  const completion = finish(nextLogin, rotated);
  try {
    await Promise.race([exchanging.promise, completion.then(() => assert.fail("Expected the token exchange to start"))]);
    const logout = await otherApp.inject({ method: "POST", url: "/auth/logout", headers: {
      Cookie: `${rotatedLogin.browser}; ${rotated}`, Origin: origin,
    } });
    assert.equal(logout.statusCode, 204);
    assert.match(cookieFrom(logout, "session"), /=$/);
    assert.match(cookieFrom(logout, "browser"), /=$/);
    assert.match(cookieFrom(logout, "login"), /=$/);
  } finally {
    globalThis.fetch = originalFetch;
    resumeExchange.resolve();
    await completion;
  }
  assert.equal((await completion).statusCode, 400);
  assert.equal((await pool.query("SELECT token_hash FROM app_sessions WHERE user_id = $1", [principal.userId])).rowCount, 0);
  assert.equal((await app.inject({ url: sessionPath, headers: { Cookie: rotated } })).statusCode, 401);

  const memberContext = await begin("r1-member", { cookies: memberLogin.browser });
  const memberRotated = cookieFrom(await finish(memberContext, memberCookie), "session");
  assert.deepEqual(await session(memberRotated), member);
  const afterCallback = await otherApp.inject({ method: "POST", url: "/auth/logout", headers: {
    Cookie: `${memberLogin.browser}; ${memberCookie}`, Origin: origin,
  } });
  assert.equal(afterCallback.statusCode, 204);
  assert.equal((await app.inject({ url: sessionPath, headers: { Cookie: memberRotated } })).statusCode, 401);

  const expiryCookie = cookieFrom(await finish(await begin("r1-member")), "session");
  await pool.query("UPDATE app_sessions SET expires_at = statement_timestamp() - interval '1 second' WHERE user_id = $1", [member.userId]);
  assert.equal((await app.inject({ url: sessionPath, headers: { Cookie: expiryCookie } })).statusCode, 401);
});
