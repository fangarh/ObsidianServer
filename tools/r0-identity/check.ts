import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { get as httpsGet } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import Fastify from "fastify";
import { CookieJar } from "tough-cookie";
import { connectGiteaFixture, startGitea } from "./gitea.ts";
import { resolveGitHubRepository } from "./github.ts";
import { discoverIssuer, startIssuer } from "./issuer.ts";
import { SpikeRepositoryBinding } from "./repository.ts";
import type { MetadataSource } from "./repository.ts";
import { sessionTime, startSpike } from "./spike.ts";
import { createLoopbackTls } from "./tls.ts";

const projects = "/api/v1/projects";
const session = "/api/v1/session";
const missingId = "00000000-0000-4000-8000-000000000099";
const beforeName = "synthetic/book-before";
const afterName = "synthetic/book-after";
const otherName = "synthetic/other";
const [mode, giteaBinary] = process.argv.slice(2);
assert.ok(mode === undefined || mode === "--https" || mode === "--gitea" || mode === "--compose", "Unknown check mode");
if (mode === "--gitea") assert.ok(giteaBinary, "Pass the portable Gitea executable after npm run check:gitea --");
const protocol = mode === undefined ? "http:" : "https:";
const compose = mode === "--compose";
const composeIssuers = { primary: "https://r0-oidc:8443", other: "https://r0-oidc:8444" } as const;
const allowedHosts = new Set(compose ? ["127.0.0.1", "r0-oidc"] : ["127.0.0.1"]);

class Browser {
  private readonly cookies = new CookieJar(undefined, { allowSecureOnLocal: false });

  async request(url: string | URL, options: RequestInit = {}) {
    const target = new URL(url);
    assert.ok(allowedHosts.has(target.hostname), "Login probe must stay in the synthetic stand");
    assert.equal(target.protocol, protocol, "Every request must use the selected transport");
    const cookies = await this.cookies.getCookieString(target.href);
    const headers = new Headers(options.headers);
    if (cookies) headers.set("Cookie", cookies);
    const response = await fetch(target, {
      ...options, headers, redirect: "manual", signal: AbortSignal.timeout(10_000),
    });
    for (const header of response.headers.getSetCookie()) {
      await this.cookies.setCookie(header, target.href);
    }
    return response;
  }

  async json(origin: string, pathname: string, status: number, method = "GET", data?: object) {
    const response = await this.request(new URL(pathname, origin), {
      method,
      headers: { "Content-Type": "application/json", Origin: origin },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const responseBody = await response.text();
    assert.equal(response.status, status, `${method} ${pathname}: ${responseBody}`);
    return responseBody ? JSON.parse(responseBody) : undefined;
  }
}

function redirect(response: Response) {
  assert.ok([302, 303].includes(response.status), `Expected redirect, received ${response.status}`);
  const location = response.headers.get("location");
  assert.ok(location, "Missing redirect Location");
  return new URL(location, response.url);
}

async function authorize(browser: Browser, origin: string, name: string, issuer: string, subject: string) {
  const start = await browser.request(`${origin}/login/${name}`);
  assertCookie(start, "r0_login");
  const authorization = redirect(start);
  assert.equal(authorization.origin, issuer);
  assert.equal(authorization.searchParams.get("response_type"), "code");
  assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
  for (const param of ["state", "nonce", "code_challenge"]) assert.ok(authorization.searchParams.get(param));

  const completedPrompts: string[] = [];
  let response = await browser.request(authorization);
  for (let step = 0; step < 12; step++) {
    if ([302, 303].includes(response.status)) {
      const location = redirect(response);
      if (location.origin === origin) {
        assert.equal(location.pathname, `/oidc/callback/${name}`);
        assert.ok(location.searchParams.get("code"), "Provider did not issue an authorization code");
        assert.deepEqual(completedPrompts, ["login", "consent"]);
        return location;
      }
      assert.equal(location.origin, issuer);
      response = await browser.request(location);
      continue;
    }

    assert.equal(response.status, 200);
    const html = await response.text();
    const action = html.match(/<form autocomplete="off" action="([^"]+)" method="post">/u)?.[1];
    const prompt = html.match(/name="prompt" value="(login|consent)"/u)?.[1];
    assert.ok(action && prompt, "Missing oidc-provider development form");
    completedPrompts.push(prompt);
    const form = new URLSearchParams({ prompt });
    if (prompt === "login") {
      form.set("login", subject);
      form.set("password", "synthetic");
    }
    const target = new URL(action, response.url);
    assert.equal(target.origin, issuer);
    response = await browser.request(target, { method: "POST", body: form });
  }
  throw new Error("Too many redirects in OIDC flow");
}

async function completeLogin(browser: Browser, callback: URL) {
  const response = await browser.request(callback);
  const target = redirect(response);
  assert.equal(target.href, new URL(session, callback.origin).href);
  assertCookie(response, "r0_session");
  return browser.json(callback.origin, session, 200);
}

function assertCookie(response: Response, name: string) {
  const header = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  assert.ok(header);
  assert.match(header, /; HttpOnly/i);
  assert.match(header, /; SameSite=Lax/i);
  assert.equal(/; Secure(?:;|$)/i.test(header), protocol === "https:");
}

function repository(id: number, full_name: string) {
  return { id, full_name, html_url: `https://github.com/${full_name}`, default_branch: "main" };
}

async function startFixture(tls?: ReturnType<typeof createLoopbackTls>["server"]) {
  const fixture = Fastify({ https: tls ?? null, http2: false });
  const records = new Map([
    [beforeName, repository(41001, beforeName)],
    [otherName, repository(41002, otherName)],
  ]);
  const lookups: string[] = [];
  fixture.get<{ Params: { owner: string; name: string } }>("/repos/:owner/:name", (request, reply) => {
    const locator = `${request.params.owner}/${request.params.name}`;
    lookups.push(locator);
    return records.get(locator) ?? reply.code(404).send({ message: "Not Found" });
  });
  const fixtureOrigin = await fixture.listen({ host: "127.0.0.1", port: 0 });
  const source: MetadataSource = {
    provider: "github",
    resolve: (locator) => resolveGitHubRepository(fixtureOrigin, locator),
  };
  return {
    source, close: () => fixture.close(), beforeId: "41001", otherId: "41002", lookups,
    async rename() {
      records.delete(beforeName);
      records.set(afterName, repository(41001, afterName));
    },
  };
}

test("R0.2 OIDC, project access and verified repository bindings", async (t) => {
  const close: Array<() => Promise<void>> = [];
  const directory = protocol === "https:" ? await mkdtemp(join(tmpdir(), "r0-identity-")) : undefined;
  const defaultCAs = directory ? getCACertificates("default") : [];
  t.after(async () => {
    try {
      const results = await Promise.allSettled(close.map((stop) => stop()));
      for (const result of results) if (result.status === "rejected") throw result.reason;
    } finally {
      if (directory) {
        setDefaultCACertificates(defaultCAs);
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    }
  });
  const tls = directory ? createLoopbackTls(directory) : undefined;
  if (tls) {
    assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, "0", "TLS verification must be enabled");
    const standCAs = compose
      ? await Promise.all(["/r0-ca/ca.pem", "/r0-gitea-ca/ca.pem"].map((file) => readFile(file, "utf8")))
      : [];
    setDefaultCACertificates([tls.ca, ...standCAs]);
  }
  const hosting = await (async () => {
    if (compose) {
      assert.ok(process.env.R0_GITEA_PASSWORD, "Missing synthetic Gitea password");
      return connectGiteaFixture("https://r0-gitea:3000", process.env.R0_GITEA_PASSWORD);
    }
    if (mode === "--gitea" && giteaBinary && directory && tls) {
      return startGitea(giteaBinary, directory, tls);
    }
    return startFixture(tls?.server);
  })();
  close.push(hosting.close);
  const { beforeId, otherId, source } = hosting;

  let now = Date.now();
  const spike = await startSpike(source, () => now, tls?.server, compose ? 38743 : 0);
  close.push(spike.close);
  const { origin } = spike;
  async function issuer(name: keyof typeof composeIssuers, subjects: string[]) {
    if (compose) {
      assert.ok(process.env.R0_OIDC_SECRET, "Missing synthetic OIDC client secret");
      const issuer = composeIssuers[name];
      return { issuer, config: await discoverIssuer(issuer, process.env.R0_OIDC_SECRET), requests: undefined };
    }
    const running = await startIssuer(`${origin}/oidc/callback/${name}`, new Set(subjects), tls?.server);
    close.push(running.close);
    return running;
  }
  const primary = await issuer("primary", ["subject-a", "subject-b"]);
  const other = await issuer("other", ["subject-a"]);
  spike.addIssuer("primary", primary.config);
  spike.addIssuer("other", other.config);
  if (tls) {
    const discovery = `${primary.issuer}/.well-known/openid-configuration`;
    await assert.rejects(new Promise<void>((complete, fail) => {
      const request = httpsGet(discovery, { ca: [], agent: false }, (response) => {
        response.resume();
        complete();
      });
      request.once("error", fail);
      request.setTimeout(3000, () => request.destroy(new Error("Discovery timeout")));
    }), (error: NodeJS.ErrnoException) =>
      error.code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" || error.code === "SELF_SIGNED_CERT_IN_CHAIN");
    t.diagnostic("HTTPS Discovery rejects the untrusted leaf. OIDC Discovery, token and JWKS use the process-local CA without the HTTP allowance");
  }

  const a = { issuer: primary.issuer, subject: "subject-a" };
  const b = { issuer: primary.issuer, subject: "subject-b" };
  // C first signs in after retrying registration with C as a candidate.
  const c = { issuer: other.issuer, subject: "subject-a" };
  const browserA = new Browser();
  const browserB = new Browser();
  const browserC = new Browser();
  const anonymous = new Browser();
  await anonymous.json(origin, projects, 401);
  const unknownCookie = await fetch(`${origin}${session}`, { headers: { Cookie: "r0_session=unknown" } });
  assert.equal(unknownCookie.status, 401);
  await unknownCookie.text();

  const register = (locator: string, repositoryId: string, maintainer = a) => ({
    provider: source.provider, repositoryId, locator, maintainer,
  });
  const callbackB = await authorize(browserB, origin, "primary", b.issuer, b.subject);
  assert.equal((await anonymous.request(callbackB)).status, 400);
  assert.deepEqual(await completeLogin(browserB, callbackB), { identity: b, administrator: false });
  assert.equal((await browserB.request(callbackB)).status, 400);
  assert.deepEqual(await browserB.json(origin, projects, 200), []);
  await browserB.json(origin, projects, 403, "POST", register(beforeName, beforeId));
  t.diagnostic("First login B: no administrator, empty catalog, registration 403");

  assert.equal(spike.bootstrap(a), "assigned");
  assert.equal(spike.bootstrap(a), "unchanged");
  assert.equal(spike.bootstrap(b), "already-assigned");
  const wrongState = new Browser();
  const invalidCallback = await authorize(wrongState, origin, "primary", a.issuer, a.subject);
  invalidCallback.searchParams.set("state", "unexpected");
  const tokenCount = primary.requests?.filter((request) => request === "POST /token").length;
  assert.equal((await wrongState.request(invalidCallback)).status, 400);
  assert.equal(primary.requests?.filter((request) => request === "POST /token").length, tokenCount);
  await wrongState.json(origin, session, 401);
  await browserB.json(origin, projects, 403, "POST", register(beforeName, beforeId));
  assert.deepEqual(
    await completeLogin(browserA, await authorize(browserA, origin, "primary", a.issuer, a.subject)),
    { identity: a, administrator: true },
  );
  assert.equal(spike.bootstrap(c), "already-assigned");
  t.diagnostic("Operator bootstrap: assigned, unchanged, second pair denied");

  assert.deepEqual(
    await browserA.json(origin, projects, 422, "POST", register(beforeName, beforeId, c)),
    { error: "Unknown maintainer" },
  );
  const book = SpikeRepositoryBinding.parse(await browserA.json(origin, projects, 201, "POST", register(beforeName, beforeId, b)));
  const another = SpikeRepositoryBinding.parse(await browserA.json(origin, projects, 201, "POST", register(otherName, otherId)));
  const bookPath = `${projects}/${book.projectId}`;
  const otherPath = `${projects}/${another.projectId}`;
  assert.notEqual(book.projectId, another.projectId);
  await browserB.json(origin, projects, 403, "POST", register(beforeName, beforeId, c));

  async function same404(browser: Browser, path: string) {
    const hidden = await browser.request(new URL(path, origin));
    const missing = await browser.request(new URL(`${projects}/${missingId}`, origin));
    assert.equal(hidden.status, 404);
    assert.equal(missing.status, 404);
    assert.equal(hidden.headers.get("content-type"), missing.headers.get("content-type"));
    const body = await hidden.text();
    assert.equal(body, await missing.text());
    assert.equal(body, '{"error":"Not found"}');
  }

  await same404(browserA, bookPath);
  await same404(browserB, otherPath);
  assert.deepEqual(await browserA.json(origin, projects, 200), [
    { projectId: another.projectId, name: otherName, role: "maintainer" },
  ]);
  await browserA.json(origin, `${otherPath}/member`, 204, "PUT", { member: b, role: "reader" });
  assert.equal((await browserB.json(origin, otherPath, 200)).role, "reader");
  assert.deepEqual(await browserB.json(origin, projects, 200), [
    { projectId: book.projectId, name: beforeName, role: "maintainer" },
    { projectId: another.projectId, name: otherName, role: "reader" },
  ]);
  await browserB.json(origin, `${otherPath}/member`, 403, "PUT", { member: b, role: "commenter" });
  await browserA.json(origin, `${otherPath}/member`, 204, "PUT", { member: b, role: "commenter" });
  assert.equal((await browserB.json(origin, otherPath, 200)).role, "commenter");
  assert.equal((await browserB.json(origin, projects, 200))[1].role, "commenter");
  await browserA.json(origin, `${otherPath}/member`, 204, "PUT", { member: b, role: null });
  assert.deepEqual(await browserB.json(origin, projects, 200), [
    { projectId: book.projectId, name: beforeName, role: "maintainer" },
  ]);
  await same404(browserB, otherPath);
  t.diagnostic("Access: administrator needs membership, reader/commenter grant and revoke take effect in the same session, hidden and missing return identical 404");

  const rename = await hosting.rename();
  const updated = SpikeRepositoryBinding.parse(
    await browserA.json(origin, projects, 200, "POST", register(afterName, beforeId, c)),
  );
  assert.deepEqual(updated, { ...book, name: afterName, url: new URL(`/${afterName}`, book.url).href });
  const bad = { error: "Unconfirmed repository binding" };
  if (rename) {
    const { before, after, head, version, ...statuses } = rename;
    assert.equal(book.url, before.html_url);
    assert.equal(updated.url, after.html_url);
    assert.deepEqual(await browserA.json(origin, projects, 422, "POST", register(beforeName, beforeId, c)), bad);
    t.diagnostic(`Gitea ${version} ${JSON.stringify({
      before, after, head, projectIdBefore: book.projectId, projectIdAfter: updated.projectId,
      bindingVersion: updated.version, ...statuses,
    })}`);
  }
  assert.deepEqual(await browserB.json(origin, projects, 200), [
    { projectId: book.projectId, name: afterName, role: "maintainer" },
  ]);
  await same404(browserA, bookPath);
  assert.deepEqual(await browserA.json(origin, projects, 422, "POST", register("synthetic/missing", "41003")), bad);
  assert.deepEqual(
    await browserA.json(origin, projects, 422, "POST", register(afterName, otherId, c)),
    bad,
  );
  assert.deepEqual(await browserA.json(origin, projects, 422, "POST", {
    ...register(afterName, beforeId), provider: "gitlab",
  }), bad);
  assert.deepEqual(await browserA.json(origin, projects, 400, "POST", {
    ...register(afterName, beforeId), url: "https://example.invalid/forged",
  }), { error: "Invalid registration" });
  if ("lookups" in hosting) {
    assert.deepEqual(hosting.lookups, [beforeName, beforeName, otherName, afterName, "synthetic/missing", afterName]);
  }
  assert.equal((await browserB.json(origin, bookPath, 200)).role, "maintainer");
  assert.equal((await browserA.json(origin, otherPath, 200)).role, "maintainer");
  assert.deepEqual(
    await completeLogin(browserC, await authorize(browserC, origin, "other", c.issuer, c.subject)),
    { identity: c, administrator: false },
  );
  assert.deepEqual(await browserC.json(origin, projects, 200), []);
  await same404(browserC, bookPath);
  await same404(browserC, otherPath);
  t.diagnostic(`${rename ? "Gitea API" : "Metadata fixture"}: unknown maintainer rejected on creation, confirmed retry after rename returned the same ProjectId and memberships, candidate's first login had no access, absent and mismatched metadata rejected`);
  for (const { requests } of [primary, other]) {
    if (!requests) continue;
    for (const request of ["GET /.well-known/openid-configuration", "GET /auth", "POST /token", "GET /jwks"]) {
      assert.ok(requests.includes(request), `Missing issuer request ${request}`);
    }
  }
  t.diagnostic("Both issuers served Discovery, authorization, token and JWKS");

  await browserA.json(origin, `${bookPath}/maintainer`, 204, "PUT", { previous: b, next: a });
  await browserA.json(origin, `${bookPath}/maintainer`, 409, "PUT", { previous: b, next: a });
  assert.equal((await browserA.json(origin, bookPath, 200)).role, "maintainer");
  await same404(browserB, bookPath);
  assert.deepEqual(await browserB.json(origin, projects, 200), []);
  now += sessionTime + 1;
  await browserA.json(origin, projects, 401);
  await browserB.json(origin, session, 401);
  t.diagnostic("Maintainer replacement revoked the former membership. No cookie, unknown cookie and server-side expiry each returned 401, callback replay and wrong state returned 400");
  t.diagnostic(compose ? "R0_DOCKER_IDENTITY_OK"
    : mode === "--gitea" ? "R0_IDENTITY_GITEA_OK" : mode === "--https" ? "R0_IDENTITY_TLS_OK" : "R0_IDENTITY_OK");
});
