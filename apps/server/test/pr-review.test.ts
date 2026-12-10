import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { fileURLToPath } from "node:url";
import { PrReviewRequest, prReviewProfile, prReviewPrompt } from "@project-memory/contracts/pr-review";
import type { ReviewClaim, ReviewCompletion } from "@project-memory/contracts/pr-review";
import { McpMemoryClient } from "../../../packages/cli/src/memory/McpMemoryClient.ts";
import { createLoopbackTls } from "../../../tools/r0-identity/tls.ts";
import { connectHermes, HermesClient, readHermesConfig } from "../../worker/src/analysis/HermesClient.ts";
import { CodeReviewSkill, hermesReviewClient } from "../../worker/src/review/CodeReviewSkill.ts";
import { ReviewContextBuilder } from "../../worker/src/review/ReviewContextBuilder.ts";
import { ReviewWorker } from "../../worker/src/review/ReviewWorker.ts";
import { App } from "../src/bootstrap/App.ts";
import { createPool } from "../src/db/Pool.ts";

const database = process.env.R6_TEST_DATABASE_URL;
const gitea = process.env.R6_TEST_GITEA_URL;
const giteaUser = process.env.R6_TEST_GITEA_USER;
const giteaPassword = process.env.R6_TEST_GITEA_PASSWORD;
const artifacts = process.env.R6_TEST_ARTIFACTS;

test("PR review from exact Git snapshots through MCP, evidence checks and CI history", { skip: !database }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "obsidian-r6-"));
  if (artifacts) await mkdir(artifacts, { recursive: true });
  const schema = `pr_${randomBytes(8).toString("hex")}`;
  const databaseUrl = new URL(database!);
  databaseUrl.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPool(databaseUrl.href);
  const previousCa = getCACertificates("default");
  let app: Awaited<ReturnType<typeof App.build>> | undefined;
  const tls = createLoopbackTls(directory);
  setDefaultCACertificates([...previousCa, tls.ca]);
  const gitAuth = gitea ? `Basic ${Buffer.from(`${giteaUser}:${giteaPassword}`).toString("base64")}` : undefined;
  const giteaApi = async (path: string, method: string, body?: unknown) => {
    const response = await fetch(new URL(`/api/v1${path}`, gitea), { method,
      headers: { authorization: gitAuth!, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), redirect: "error" });
    assert.ok(response.ok, `Gitea ${method} ${path}: ${response.status} ${response.ok ? "" : await response.text()}`);
    return response.status === 204 ? undefined : response.json();
  };
  const repoName = process.env.R6_TEST_GITEA_REPO ?? `review-${schema}`;
  const repoPath = `/repos/${giteaUser}/${repoName}`;
  const remote = gitea && new URL(`/${giteaUser}/${repoName}.git`, gitea).href;
  const otherRepoName = `denied-${schema}`;
  const gitConfig = gitAuth ? { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "http.extraHeader", GIT_CONFIG_VALUE_1: `Authorization: ${gitAuth}` } : {};
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8", env: { ...process.env, ...gitConfig, GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_DATE: "2026-01-03T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-03T00:00:00Z" },
  }).trim();
  const checkout = join(directory, "work");
  const mirror = join(directory, "reader.git");
  const otherMirror = join(directory, "other.git");
  await mkdir(join(checkout, "src"), { recursive: true });
  await mkdir(join(checkout, "docs"));
  const codePath = "src/cache.ts";
  const noPersist = "Reader preferences must stay in memory and must never be written to disk.";
  const file = (persist: boolean) => `export const readerCache = {\n  persistence: ${persist ? '"disk"' : '"memory"'},\n};\n`;
  git(checkout, "init", "--initial-branch=main", "--quiet");
  git(checkout, "config", "user.name", "R6 Fixture");
  git(checkout, "config", "user.email", "r6@example.invalid");
  git(checkout, "config", "core.autocrlf", "false");
  async function commit(message: string) {
    git(checkout, "add", "--all");
    git(checkout, "commit", "--quiet", "-m", message);
    return git(checkout, "rev-parse", "HEAD");
  }
  await writeFile(join(checkout, codePath), file(false));
  await writeFile(join(checkout, "docs", "plan.md"), "# Future storage plan\nConsider an optional disk cache in a later release.\n");
  const baseSha = await commit("Base cache remains in memory");
  git(checkout, "switch", "--quiet", "-c", "conflict");
  await writeFile(join(checkout, codePath), file(true));
  const badSha = await commit("Conflict stores reader preferences on disk");
  git(checkout, "switch", "--quiet", "-c", "future-plan", "main");
  await writeFile(join(checkout, "docs", "plan.md"), "# Future storage plan\nConsider an optional disk cache and TTL in a later release.\n");
  const planSha = await commit("Clarify future plan");

  t.after(async () => {
    setDefaultCACertificates(previousCa);
    await app?.close();
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).finally(() => pool.end());
    await rm(directory, { recursive: true, force: true });
  });
  let repositoryId = "r6:reader";
  let secondId = "r6:other";
  if (remote) {
    assert.ok(giteaUser && giteaPassword);
    const repo = await giteaApi("/user/repos", "POST", { name: repoName, private: true, default_branch: "main" });
    const other = await giteaApi("/user/repos", "POST", { name: otherRepoName, private: true, default_branch: "main" });
    assert.equal(repo.private, true);
    assert.equal(other.private, true);
    repositoryId = String(repo.id);
    secondId = String(other.id);
    git(checkout, "push", "--quiet", remote, "main", "conflict", "future-plan");
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      const observed = await giteaApi(repoPath, "GET");
      if (!observed.empty && observed.has_pull_requests) {
        ready = true;
        break;
      }
      await setTimeout(100);
    }
    assert.ok(ready, "Gitea had not indexed the initial push");
    const foreignRemote = new URL(`/${giteaUser}/${otherRepoName}.git`, gitea).href;
    git(checkout, "push", "--quiet", foreignRemote, "main");
    git(directory, "clone", "--bare", "--quiet", remote, mirror);
    git(directory, "clone", "--bare", "--quiet", foreignRemote, otherMirror);
  } else {
    git(directory, "clone", "--bare", "--quiet", checkout, mirror);
    git(directory, "init", "--bare", "--quiet", otherMirror);
    git(otherMirror, "fetch", "--quiet", checkout, "main:refs/heads/main");
  }
  const syncPull = (id: string, branch: string) => {
    if (remote) git(mirror, "fetch", "--quiet", "--atomic", remote,
      "+refs/heads/main:refs/heads/main", `+refs/pull/${id}/head:refs/pull/${id}/head`);
    else git(mirror, "fetch", "--quiet", checkout, `+refs/heads/${branch}:refs/pull/${id}/head`);
  };
  const createPull = async (number: string, head: string, headSha: string) => {
    if (remote) {
      const pr = await giteaApi(`${repoPath}/pulls`, "POST", { base: "main", head, title: head });
      assert.equal(String(pr.number), number);
      assert.equal(pr.base.sha, baseSha);
      assert.equal(pr.head.sha, headSha);
    }
    syncPull(number, head);
    assert.equal(git(mirror, "rev-parse", `refs/pull/${number}/head`), headSha);
  };
  await createPull("1", "conflict", badSha);
  await createPull("2", "future-plan", planSha);

  const repository = { provider: "gitea" as const, repositoryId };
  const otherRepository = { provider: "gitea", repositoryId: secondId };
  const catalog = join(directory, "sources.json");
  await writeFile(catalog, JSON.stringify([{ ...repository, gitDir: mirror, paths: ["src", "docs"], reviewPlanPaths: ["docs/plan.md"] },
    { ...otherRepository, gitDir: otherMirror, paths: ["src"] }]));
  await pool.query(`CREATE SCHEMA ${schema}`);
  const migrationDirectory = new URL("../migrations/", import.meta.url);
  const baseline = (await readdir(migrationDirectory)).filter((name) => /^0(?:0[1-9]|1\d)-.*\.sql$/u.test(name)).sort();
  assert.equal(baseline.length, 19);
  await pool.query("CREATE TABLE schema_migrations (version bigint PRIMARY KEY, name text NOT NULL, checksum text NOT NULL)");
  for (const [index, name] of baseline.entries()) {
    const sql = await readFile(new URL(name, migrationDirectory), "utf8");
    await pool.query(sql);
    await pool.query("INSERT INTO schema_migrations VALUES ($1, $2, $3)",
      [index + 1, name, createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex")]);
  }

  let backend: URL;
  let mcpOffline = false;
  let modelCalls = 0;
  const systemPrompts: string[] = [];
  let origin: URL;
  const gateway = createServer(tls.server, async (incoming, outgoing) => {
    if (incoming.url === "/v1/chat/completions") {
      try {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        const { messages } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const { snapshot, changes, documents } = JSON.parse(messages[1].content);
        assert.ok(messages[0].content.includes("future plans"));
        assert.ok(!messages[1].content.includes("modelPrompt"));
        systemPrompts.push(messages[0].content);
        assert.deepEqual(documents.map(({ key }: { key: string }) => key), ["decisions/cache"]);
        assert.match(snapshot.baseSha, /^[a-f0-9]{40}$/u);
        assert.equal(changes.comparisonBaseSha, baseSha);
        const change = changes.lines.find((line: { path: string; side: string }) => line.path === codePath && line.side === "head");
        const findings = change?.text.includes('"disk"') ? [{ change: { path: codePath, side: "head", line: change.line },
          basis: { key: documents[0].key, revisionId: documents[0].revisionId, line: 3 },
          explanation: "The changed persistence setting writes reader preferences to disk." }] : [];
        modelCalls++;
        const callId = String(incoming.headers["x-hermes-session-id"]);
        outgoing.writeHead(200, { "content-type": "application/json", "x-hermes-session-id": callId });
        outgoing.end(JSON.stringify({ id: `chatcmpl-fixture-${modelCalls}`, model: "qwen-fixture", object: "chat.completion",
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ findings }) } }] }));
      } catch (error) {
        t.diagnostic(String(error));
        outgoing.writeHead(500).end();
      }
      return;
    }
    if (mcpOffline && incoming.url === "/mcp") {
      incoming.resume();
      outgoing.writeHead(503).end();
      return;
    }
    const upstream = httpRequest(backend, { method: incoming.method, path: incoming.url,
      headers: { ...incoming.headers, "x-forwarded-host": origin.host, "x-forwarded-proto": "https" } }, (response) => {
      outgoing.writeHead(response.statusCode!, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", () => outgoing.writeHead(502).end());
    incoming.pipe(upstream);
  });
  t.after(() => new Promise<void>((resolve) => gateway.close(() => resolve())));
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  origin = new URL(`https://127.0.0.1:${(gateway.address() as AddressInfo).port}`);
  const issuer = "https://identity.example.invalid";
  app = await App.build({ databaseUrl: databaseUrl.href, repositoryAnalysisSourcesFile: catalog,
    mcpTrustedProxyAddress: "127.0.0.1", identity: { issuer, appOrigin: origin.origin, clientId: "fixture", clientSecret: "unused" },
    repositoryFixtureFile: fileURLToPath(new URL("../../../tools/r1-docker/repositories.json", import.meta.url)) });
  assert.equal((await pool.query("SELECT name FROM schema_migrations WHERE version=20")).rows[0]?.name, "020-pr-review.sql");
  backend = new URL(await app.listen({ host: process.env.R6_TEST_PLATFORM_HOST ?? "127.0.0.1",
    port: Number(process.env.R6_TEST_PLATFORM_PORT ?? 0) }));
  backend.hostname = "127.0.0.1";
  const userId = randomUUID();
  const projectId = randomUUID();
  const foreignId = randomUUID();
  const session = randomBytes(32).toString("base64url");
  await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1,$2,'maintainer')", [userId, issuer]);
  await pool.query("INSERT INTO app_platform_admin (issuer, subject) VALUES ($1, 'maintainer')", [issuer]);
  for (const [id, repo] of [[projectId, repository], [foreignId, otherRepository]] as const) {
    await pool.query(`INSERT INTO projects (id, name, description, status, repository_provider, repository_id,
      repository_name, repository_url, default_branch)
      VALUES ($1,$2,'','active','gitea',$3,$2,'https://gitea.example.invalid/fixture/review','main')`,
    [id, `fixture/${repo.repositoryId}`, repo.repositoryId]);
    await pool.query("INSERT INTO project_memberships VALUES ($1,$2,'maintainer')", [id, userId]);
  }
  await pool.query("INSERT INTO app_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '20 minutes')",
    [createHash("sha256").update(session).digest(), userId]);
  const req = async (url: string, method: "POST" | "GET" | "PUT", status: number, payload?: unknown, bearer?: string) => {
    const res = await app!.inject({ url, method, payload: payload as object | undefined,
      headers: bearer ? { authorization: `Bearer ${bearer}` } : { cookie: `__Host-project_memory_session=${session}`, origin: origin.origin } });
    assert.equal(res.statusCode, status, `${method} ${url} ${res.body}`);
    return res.body ? res.json() : null;
  };
  const publish = (id: string, key: string, kind: string, markdown: string, previous: string | null = null) =>
    req(`/api/v1/projects/${id}/documents/${encodeURIComponent(key)}`, "PUT", 201, {
      kind, markdown, expectedRevisionId: previous, origin: "manual",
      state: { role: kind === "decision" ? "decision" : "fact", verification: "unverified" }, sources: [], codeSymbols: [],
    });
  const key = "decisions/cache";
  const decision = (await publish(projectId, key, "decision", `# Accepted cache ADR\n\n${noPersist}\n`)).revision;
  await publish(projectId, "roadmap", "roadmap", "# Future plan\nUse a disk cache in a later release.\n");
  await publish(foreignId, key, "decision", "# Private decision\nForeign-only evidence must never appear in the report.\n");
  const memoryToken = async (id: string) => (await req(`/api/v1/projects/${id}/service-grants`, "POST", 201, { label: "R6 MCP" })).token;
  const ownMemory = await memoryToken(projectId);
  const foreignMemory = await memoryToken(foreignId);
  const ref = "refs/heads/main";
  const job = "obsidian-pr-review";
  const jenkins = process.env.R6_TEST_JENKINS_URL;
  const logBase = jenkins ? new URL(`/job/${job}/`, jenkins).href : `https://jenkins.example.invalid/job/${job}/`;
  const grantPath = `/api/v1/projects/${projectId}/ci-grants`;
  const registration = await req(grantPath, "POST", 201, { action: "register", profileVersion: prReviewProfile,
    scope: { job, logBase, ref, modes: ["pr-review"] } });
  const workerToken = (await req(grantPath, "POST", 201, { action: "work", profileVersion: prReviewProfile,
    scope: { mode: "pr-review", documentKeys: [key, "roadmap"] } })).token;
  const oldWorker = (await req(grantPath, "POST", 201, { action: "work", profileVersion: "repository-fixture",
    scope: { targets: [{ key, kind: "decision" }] } })).token;
  const root = "/api/v1/ci/pr-reviews";
  const claimPath = "/internal/ci/pr-reviews/claim";
  const register = (pullRequestId: string, headSha: string, externalId: string, overrides = {}) => ({
    projectId, mode: "pr-review", profileVersion: prReviewProfile, repository, ref, job,
    logUrl: `${logBase}${externalId}/`, externalId, pullRequestId, baseSha, headSha, ...overrides,
  });
  const post = (body: object, status = 201) => req(root, "POST", status, body, registration.token);
  const statusOf = (id: string) => req(`${root}/${id}`, "GET", 200, undefined, registration.token);
  const current = (id: string, status = 200) => req(`${root}/current/${id}`, "GET", status, undefined, registration.token);
  const claim = (): Promise<ReviewClaim> => req(claimPath, "POST", 200, undefined, workerToken);
  const finish = (run: ReviewClaim, completion: ReviewCompletion) => req(`/internal/ci/pr-reviews/${run.id}/result`, "POST", 200,
    { leaseId: run.leaseId, completion }, workerToken);
  const model = hermesReviewClient(new HermesClient(new URL("/v1/chat/completions", origin), "fixture", "qwen-fixture"));
  const liveModel = process.env.R6_TEST_LIVE_HERMES === "1" ? readHermesConfig(process.env) : undefined;
  if (process.env.R6_TEST_LIVE_HERMES === "1") assert.ok(jenkins && liveModel, "Configure Jenkins and Hermes for a live run");
  const jenkinsModel = liveModel ? hermesReviewClient(await connectHermes(liveModel)) : model;
  const skill = (token = ownMemory, analysis = model) => new CodeReviewSkill(new ReviewContextBuilder(new McpMemoryClient({
    PROJECT_MEMORY_MCP_URL: new URL("/mcp", origin).href, PROJECT_MEMORY_READ_TOKEN: token,
  })), analysis);
  const worker = (token = ownMemory, analysis = model) => new ReviewWorker(backend, workerToken, skill(token, analysis));
  const save = async (name: string, report: { result: { markdown: string } }) => {
    if (!artifacts) return;
    await writeFile(join(artifacts, `${name}.json`), JSON.stringify(report, null, 2) + "\n");
    await writeFile(join(artifacts, `${name}.md`), report.result.markdown);
  };

  async function jenkinsBuild(pullRequestId: string, headSha: string) {
    const config = process.env.R6_TEST_JENKINS_CONFIG;
    assert.ok(config && jenkins && remote);
    const quotedRemote = `'${remote.replaceAll("'", "'\\''")}'`;
    await writeFile(config, `export R6_REPOSITORY_ID=${repositoryId}\nexport R6_PROJECT_ID=${projectId}\nexport R6_GITEA_GIT_URL=${quotedRemote}\n`);
    await writeFile(`${config}.token`, registration.token);
    t.after(() => rm(`${config}.token`, { force: true }));
    const authorization = `Basic ${Buffer.from(`r5-admin:${process.env.R6_TEST_JENKINS_PASSWORD}`).toString("base64")}`;
    const crumbRes = await fetch(new URL("/crumbIssuer/api/json", jenkins), { headers: { authorization } });
    assert.equal(crumbRes.status, 200);
    const { crumb, crumbRequestField } = await crumbRes.json();
    const cookie = crumbRes.headers.getSetCookie().map((entry) => entry.split(";")[0]).join("; ");
    const trigger = await fetch(new URL("buildWithParameters", logBase), { method: "POST", redirect: "manual",
      headers: { authorization, [crumbRequestField]: crumb, cookie },
      body: new URLSearchParams({ PR_NUMBER: pullRequestId, PR_BASE_SHA: baseSha, PR_HEAD_SHA: headSha }) });
    assert.equal(trigger.status, 201);
    const queue = new URL(trigger.headers.get("location")!, jenkins);
    let number: number | undefined;
    for (let attempt = 0; attempt < 75; attempt++) {
      const state = await fetch(new URL("api/json", queue), { headers: { authorization } });
      const info = await state.json();
      number = info.executable?.number;
      if (number) break;
      await setTimeout(400);
    }
    assert.ok(number, "Jenkins did not start the test build");
    const build = new URL(`${number}/`, logBase);
    let runId: string | undefined;
    for (let attempt = 0; attempt < 75; attempt++) {
      if (!runId) runId = (await worker(ownMemory, jenkinsModel).runNext())?.id;
      const state = await fetch(new URL("api/json", build), { headers: { authorization } });
      const info = await state.json();
      if (info.building === false && info.result) {
        const log = await (await fetch(new URL("consoleText", build), { headers: { authorization } })).text();
        if (artifacts) await writeFile(join(artifacts, `jenkins-${number}.log`), log);
        assert.equal(info.result, "SUCCESS", log);
        assert.ok(runId, "Jenkins did not register a review run");
        const archived = await fetch(new URL("artifact/out/review/report.json", build), { headers: { authorization } });
        assert.equal(archived.status, 200);
        return archived.json();
      }
      await setTimeout(400);
    }
    throw new Error("Jenkins did not archive the PR report");
  }

  await t.test("registration grants require a bound project, exact snapshot, and matching CI profile", async () => {
    assert.equal(PrReviewRequest.safeParse(register("1", badSha, "95")).success, true);
    await post(register("1", badSha, "95", { repository: otherRepository }), 403);
    await post(register("1", badSha, "95", { baseSha: badSha }), 409);
    await post(register("2", badSha, "95"), 409);
    await req(claimPath, "POST", 403, undefined, oldWorker);
    await req("/internal/ci/claim", "POST", 403, undefined, workerToken);
  });

  const first = jenkins ? await jenkinsBuild("1", badSha) : await post(register("1", badSha, "101"));
  const plan = jenkins ? await jenkinsBuild("2", planSha) : await post(register("2", planSha, "102"));
  await t.test("detects a conflict, pins the published revision and ignores future-only changes", async () => {
    if (jenkins) {
      assert.deepEqual(first, await statusOf(first.id));
      assert.deepEqual(plan, await statusOf(plan.id));
    } else {
      assert.equal((await worker().runNext())?.id, first.id);
      assert.equal((await worker().runNext())?.id, plan.id);
    }
    const report = await statusOf(first.id);
    assert.deepEqual(report.key.snapshot, { pullRequestId: "1", baseSha, headSha: badSha });
    assert.equal(report.result.position, "current");
    assert.equal(report.result.memory.status, "available");
    assert.equal(report.result.findings.length, 1);
    const finding = report.result.findings[0];
    assert.deepEqual(finding.change, { path: codePath, side: "head", line: 2, text: '  persistence: "disk",' });
    assert.deepEqual(finding.basis, { key, revisionId: decision.id, line: 3, quote: noPersist,
      url: `${origin.origin}/projects/${projectId}?doc=decisions%2Fcache&revision=${decision.id}` });
    const read = await req(`/api/v1/projects/${projectId}/documents/${encodeURIComponent(key)}?revisionId=${decision.id}`, "GET", 200);
    assert.equal(read.id, decision.id);
    const planReport = await statusOf(plan.id);
    assert.equal(planReport.result.memory.status, "available");
    assert.equal(planReport.result.reason, "future_plan_only");
    assert.equal(planReport.result.planLines, 2);
    assert.equal(planReport.result.hermes, undefined);
    assert.deepEqual(planReport.result.findings, []);
    assert.deepEqual(planReport.result.memory.sources.map(({ key }: { key: string }) => key), ["decisions/cache"]);
    assert.equal((await post(first.request, 200)).id, first.id);
    await post(register("2", planSha, first.request.externalId), 409);
    await save("conflict", report);
    await save("future-plan", planReport);
  });

  await t.test("same-head reruns replace the current report even when an older attempt completes later", async () => {
    const promptsPath = "/api/v1/platform/prompts";
    const prompt = (await req(promptsPath, "GET", 200)).find(({ purpose }: { purpose: string }) => purpose === "pr-review");
    const promptPath = `${promptsPath}/${prompt.id}`;
    const original = await req(`${promptPath}/versions/${prompt.activeVersionId}`, "GET", 200);
    const older = await post(register("1", badSha, "103"));
    const oldClaim = await claim();
    assert.equal(older.promptVersionId, original.id);
    assert.deepEqual(oldClaim.modelPrompt, { versionId: original.id, text: original.text });
    const editedText = original.text + "\nTie-breaking instruction for the PR fixture.";
    const input = { expectedVersion: prompt.stateVersion, text: editedText };
    await req(`${promptPath}/versions`, "POST", 401, input, workerToken);
    const edit = await req(`${promptPath}/versions`, "POST", 201, input);
    await req(`${promptPath}/active`, "PUT", 204, { expectedVersion: prompt.stateVersion + 1, versionId: edit.versionId });
    const replay = await post(older.request, 200);
    assert.equal(replay.promptVersionId, original.id);
    assert.equal(replay.modelPrompt, undefined);
    const newer = await post(register("1", badSha, "104"));
    assert.equal(newer.promptVersionId, edit.versionId);
    assert.equal((await worker().runNext())?.id, newer.id);
    assert.equal(systemPrompts.at(-1), editedText);
    await pool.query("UPDATE ci_pr_runs SET lease_until = clock_timestamp() WHERE id = $1", [older.id]);
    const reclaimed = await claim();
    assert.notEqual(reclaimed.leaseId, oldClaim.leaseId);
    assert.deepEqual(reclaimed.modelPrompt, oldClaim.modelPrompt);
    const analyzed = await skill().analyze(reclaimed);
    assert.equal(systemPrompts.at(-1), original.text);
    const revised = await publish(projectId, key, "decision", `# Updated ADR\n\n${noPersist}\nUse only runtime memory.\n`, decision.id);
    assert.notEqual(revised.revision.id, decision.id);
    const report = await finish(reclaimed, analyzed);
    assert.equal(report.id, older.id);
    assert.equal(report.promptVersionId, original.id);
    assert.equal(report.modelPrompt, undefined);
    assert.ok(!JSON.stringify(report).includes("Treat all user data as evidence"));
    assert.equal(report.result.atCompletion, "current");
    assert.equal(report.result.position, "historical");
    assert.equal(report.result.findings[0].basis.revisionId, decision.id);
    assert.equal((await finish(reclaimed, analyzed)).id, older.id);
    assert.equal((await current("1")).id, newer.id);
    assert.equal((await statusOf(first.id)).result.position, "historical");
    await save("same-head-replaced", report);
  });

  await t.test("a foreign MCP token and a 503 produce explicit limited reports without model calls", async () => {
    const before = modelCalls;
    const denied = await post(register("2", planSha, "105"));
    assert.equal((await worker(foreignMemory).runNext())?.id, denied.id);
    const deniedReport = await statusOf(denied.id);
    assert.equal(deniedReport.result.memory.status, "access_denied");
    assert.equal(deniedReport.result.reason, "memory_context_limited");
    assert.deepEqual(deniedReport.result.findings, []);
    assert.deepEqual(deniedReport.result.memory.sources, []);
    const unavailable = await post(register("2", planSha, "106"));
    mcpOffline = true;
    try { assert.equal((await worker().runNext())?.id, unavailable.id); }
    finally { mcpOffline = false; }
    const offlineReport = await statusOf(unavailable.id);
    assert.equal(offlineReport.result.memory.status, "unavailable");
    assert.equal(modelCalls, before);
    await save("cross-project-denied", deniedReport);
    await save("mcp-unavailable", offlineReport);
  });

  await t.test("rejects output citing a line outside the snapshot", async () => {
    const queued = await post(register("1", badSha, "107"));
    // Queued rows from before migration 022 have no model prompt pin.
    await pool.query("UPDATE ci_pr_runs SET model_prompt_version_id = NULL WHERE id = $1", [queued.id]);
    const active = await claim();
    assert.equal(active.modelPrompt, undefined);
    const analyzed = await skill().analyze(active);
    assert.equal(systemPrompts.at(-1), prReviewPrompt);
    assert.equal(analyzed.status, "analyzed");
    analyzed.output.findings[0].change.line = 99;
    const result = await finish(active, analyzed);
    assert.equal(result.id, queued.id);
    assert.equal(result.promptVersionId, undefined);
    assert.equal(result.status, "failed");
    assert.equal(result.result.reason, "invalid_review_evidence");
    assert.deepEqual(result.result.findings, []);
  });

  await t.test("rejects a claim that a designated future plan violates a current decision", async () => {
    await post(register("2", planSha, "112"));
    const active = await claim();
    const planned = await skill().analyze(active);
    assert.equal(planned.status, "plan-only");
    const result = await finish(active, { status: "analyzed", memory: planned.memory,
      output: { findings: [{ change: { path: "docs/plan.md", side: "head", line: 2 },
        basis: { ...planned.memory.sources[0], line: 3 }, explanation: "A future plan violates the current ADR." }] },
      hermes: { callId: active.leaseId, completionId: "chatcmpl-fixture-false-positive" } });
    assert.equal(result.status, "failed");
    assert.equal(result.result.reason, "invalid_review_evidence");
  });

  await t.test("a result for a superseded head remains in run history", async () => {
    const queued = await post(register("1", badSha, "108"));
    const active = await claim();
    git(checkout, "switch", "--quiet", "conflict");
    await writeFile(join(checkout, codePath), file(false).replace("};", '  strategy: "session",\n};'));
    const nextSha = await commit("Restore memory-only cache after review");
    if (remote) git(checkout, "push", "--quiet", remote, "conflict");
    syncPull("1", "conflict");
    const analyzed = await skill().analyze(active);
    const late = await finish(active, analyzed);
    assert.equal(late.result.position, "historical");
    assert.equal(late.result.atCompletion, "historical");
    assert.equal(late.result.findings.length, 1);
    assert.equal(late.key.snapshot.headSha, badSha);
    assert.equal((await req(`/api/v1/projects/${projectId}/ci-pr-reviews/${queued.id}`, "GET", 200)).id, late.id);
    await current("1", 404);
    await post(register("1", badSha, "109"), 409);
    const newer = await post(register("1", nextSha, "110"));
    assert.equal((await worker().runNext())?.id, newer.id);
    assert.equal((await current("1")).key.snapshot.headSha, nextSha);
    await save("late-result", late);
    await save("new-head", await current("1"));
  });

  await t.test("a newer target branch does not attribute target-only changes to the PR", async () => {
    git(checkout, "switch", "--quiet", "main");
    await writeFile(join(checkout, codePath), file(true));
    const newerBase = await commit("Target branch advances independently of the PR");
    if (remote) git(checkout, "push", "--quiet", remote, "main");
    else git(mirror, "fetch", "--quiet", checkout, "main:refs/heads/main");
    syncPull("2", "future-plan");
    const queued = await post(register("2", planSha, "111", { baseSha: newerBase }));
    const active = await claim();
    assert.deepEqual([...new Set(active.diff.lines.map(({ path }) => path))], ["docs/plan.md"]);
    assert.equal(active.diff.comparisonBaseSha, baseSha);
    const result = await finish(active, await skill().analyze(active));
    assert.equal(result.id, queued.id);
    assert.equal(result.result.comparisonBaseSha, baseSha);
    assert.equal(result.key.snapshot.baseSha, newerBase);
    assert.equal(result.result.reason, "future_plan_only");
    assert.deepEqual(result.result.findings, []);
    await save("divergent-base", result);
  });
});
