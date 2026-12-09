import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ProjectId } from "@project-memory/contracts/ids";
import { AnalysisCandidate, evidenceMarkdown } from "@project-memory/contracts/repository-analysis";
import type { AnalysisInput, RegistrationRequest } from "@project-memory/contracts/repository-analysis";
import { RunWorker } from "../../worker/src/worker/RunWorker.ts";
import { App } from "../src/bootstrap/App.ts";
import { createPool } from "../src/db/Pool.ts";

const database = process.env.R5_CI_TEST_DATABASE_URL;

test("repository analysis registration, exact snapshots, publication and update", { skip: !database }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "obsidian-ci-fixture-"));
  const checkout = join(directory, "checkout");
  const mirror = join(directory, "analysis.git");
  const catalog = join(directory, "sources.json");
  await mkdir(join(checkout, "docs"), { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(checkout, "init", "--initial-branch=main");
  git(checkout, "config", "user.email", "fixture@example.invalid");
  git(checkout, "config", "user.name", "Fixture");
  git(checkout, "config", "core.autocrlf", "false");
  const commit = async (version: number, content?: string) => {
    if (content !== undefined) await writeFile(join(checkout, "docs/architecture.md"), content);
    git(checkout, "add", "-A");
    const date = `2026-01-0${version}T00:00:00Z`;
    execFileSync("git", ["commit", "--quiet", "--date", date, "-m", `Fixture ${version}`],
      { cwd: checkout, env: { ...process.env, GIT_COMMITTER_DATE: date } });
    const sha = git(checkout, "rev-parse", "HEAD");
    if (version === 1) git(directory, "clone", "--quiet", "--bare", checkout, mirror);
    else git(mirror, "fetch", "--quiet", checkout, "refs/heads/main:refs/heads/main");
    return sha;
  };
  const path = "docs/architecture.md";
  const firstSha = await commit(1, "The reader loads pages.\n");
  assert.equal(firstSha, "61d823aa23a5ce63725e0b656377fb9b21efc0b5");
  await writeFile(join(checkout, "docs/plan.md"), "Future plan is under review.\n");

  const schema = `ci_${randomBytes(8).toString("hex")}`;
  const databaseUrl = new URL(database!);
  databaseUrl.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPool(databaseUrl.href);
  await pool.query(`CREATE SCHEMA ${schema}`);
  const issuer = "https://identity.example.invalid";
  const origin = "https://memory.example.invalid";
  const repository = { provider: "gitea" as const, repositoryId: "ci-fixture:1" };
  const key = "architecture/ci";
  await writeFile(catalog, JSON.stringify([{ ...repository, gitDir: mirror, paths: ["docs"], publishKeys: [key] }]));
  const app = await App.build({
    databaseUrl: databaseUrl.href, identity: { issuer, appOrigin: origin, clientId: "fixture", clientSecret: "unused" },
    repositoryFixtureFile: fileURLToPath(new URL("../../../tools/r1-docker/repositories.json", import.meta.url)),
    repositoryAnalysisSourcesFile: catalog, mcpTrustedProxyAddress: "127.0.0.1",
  });
  t.after(async () => {
    await app.close();
    try { await pool.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await pool.end(); }
    await rm(directory, { recursive: true, force: true });
  });
  const base = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
  const projectId = ProjectId.parse(randomUUID());
  const userId = randomUUID();
  const session = randomBytes(32).toString("base64url");
  await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1,$2,'maintainer')", [userId, issuer]);
  await pool.query(`INSERT INTO projects (id, name, description, status, repository_provider, repository_id,
    repository_name, repository_url, default_branch)
    VALUES ($1,'Reader fixture','','active','gitea',$2,'fixture/reader','https://gitea.example.invalid/fixture/reader','main')`,
  [projectId, repository.repositoryId]);
  await pool.query("INSERT INTO project_memberships VALUES ($1,$2,'maintainer')", [projectId, userId]);
  await pool.query("INSERT INTO app_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '20 minutes')",
    [createHash("sha256").update(session).digest(), userId]);
  const cookie = `__Host-project_memory_session=${session}`;
  const grantPath = `/api/v1/projects/${projectId}/ci-grants`;
  const ref = "refs/heads/main";
  const job = "analyze-reader";
  const logBase = `https://jenkins.example.invalid/job/${job}/`;
  const runRoot = "/api/v1/ci/runs";
  const claimPath = "/internal/ci/claim";
  const req = async (url: string, method: "POST" | "GET" | "DELETE" | "PUT", status: number, payload?: unknown, token?: string) => {
    const response = await app.inject({ url, method, payload: payload as object | undefined,
      headers: token ? { authorization: `Bearer ${token}` } : { cookie, origin } });
    assert.equal(response.statusCode, status, `${method} ${url} ${response.body}`);
    return response.body ? response.json() : null;
  };
  const manual = (kind: string, markdown: string, expectedRevisionId: string | null = null) =>
    ({ kind, markdown, expectedRevisionId, origin: "manual", state: { role: kind === "decision" ? "decision" : "fact",
      verification: "unverified" }, sources: [], codeSymbols: [] });
  const decision = (await req(`/api/v1/projects/${projectId}/documents/accepted-decision`, "PUT", 201,
    manual("decision", "# Approved ADR\nKeep the human decision."))).revision;
  const lanes = ["one", "two", "late", "failure", "revoked"];
  const tokens = new Map<string, { register: string; worker: string; grant: string }>();
  const scope = { job, logBase, ref, modes: ["bootstrap", "refresh"] };
  for (const profileVersion of lanes) {
    const registration = await req(grantPath, "POST", 201, { action: "register", profileVersion, scope });
    const work = await req(grantPath, "POST", 201, { action: "work", profileVersion, scope: { targets: [
      { key, kind: "architecture", publish: true },
      { key: "overview", kind: "overview", publish: true },
      { key: "accepted-decision", kind: "decision", publish: true },
      { key: "unconfirmed", kind: "architecture" },
    ] } });
    tokens.set(profileVersion, { register: registration.token, worker: work.token, grant: registration.id });
  }
  const creds = (profileVersion: string) => tokens.get(profileVersion)!;
  let number = 0;
  function request(commitSha: string, profileVersion: string, mode = "refresh"): RegistrationRequest {
    const externalId = String(++number);
    return { projectId, repository, ref, commitSha, mode, profileVersion, job, externalId,
      logUrl: logBase + externalId + "/" } as RegistrationRequest;
  }
  const submit = (body: RegistrationRequest, status = 201, token = creds(body.profileVersion).register) =>
    req(runRoot, "POST", status, body, token);
  const item = (input: AnalysisInput, quote: string, options: { key?: string; start?: number; path?: string; purpose?: string } = {}) => {
    const target = input.targets.find((target) => target.key === (options.key ?? key))!;
    const start = options.start ?? 1;
    const evidence = [{ path: options.path ?? path, start, end: start, quote }];
    return AnalysisCandidate.parse({ key: target.key, kind: target.kind, expectedRevisionId: target.expectedRevisionId,
      purpose: options.purpose ?? "fact", markdown: evidenceMarkdown({ evidence }), evidence });
  };
  const output = (input: AnalysisInput, candidates: unknown[]) =>
    ({ commitSha: input.commitSha, profileVersion: input.profileVersion, candidates });
  const worker = (profileVersion: string, analyze: (input: AnalysisInput) => Promise<unknown>) =>
    new RunWorker(base, creds(profileVersion).worker, { analyze });
  const finish = (claim: { id: string; leaseId: string; input: AnalysisInput }, quote: string, start = 1) =>
    req(`/internal/ci/runs/${claim.id}/result`, "POST", 200, { leaseId: claim.leaseId,
      completion: { status: "analyzed", output: output(claim.input, [item(claim.input, quote, { start })]) } },
    creds(claim.input.profileVersion).worker);

  await t.test("the registration grant fences the project, workflow, ref, mode and exact SHA", async () => {
    const body = request(firstSha, "one", "bootstrap");
    for (const alteration of [
      { projectId: randomUUID() }, { job: "other-job" }, { ref: "refs/heads/unbound" },
      { repository: { ...repository, repositoryId: "ci-fixture:2" } }, { logUrl: "https://wrong.example.invalid/1/" },
      { profileVersion: "other-profile" },
    ]) await submit({ ...body, ...alteration } as RegistrationRequest, 403, creds("one").register);
    await submit({ ...body, mode: "pr-review" } as unknown as RegistrationRequest, 400);
    await submit({ ...body, commitSha: "0".repeat(40) } as RegistrationRequest, 409);
    await submit(body, 403, creds("one").worker);
    await req(claimPath, "POST", 403, undefined, creds("one").register);
    const registration = await req(grantPath, "POST", 201, { action: "register", profileVersion: "expired", scope });
    await pool.query("UPDATE ci_grants SET issued_at = now() - interval '1 hour', expires_at = now() - interval '1 minute' WHERE id=$1",
      [registration.id]);
    await submit(request(firstSha, "expired"), 403, registration.token);
    await req(`${grantPath}/${creds("revoked").grant}`, "DELETE", 204);
    await submit(request(firstSha, "revoked"), 403, creds("revoked").register);
  });
  const bootstrap = request(firstSha, "one", "bootstrap");
  const initial = await submit(bootstrap);
  await t.test("bootstrap publishes only the assigned fact, stores proposals and returns the same RunKey", async () => {
    const result = await worker("one", async (input) => {
      assert.deepEqual(input.files.map(({ path, category }) => [path, category]), [[path, "documentation"]]);
      assert.equal(input.commitSha, firstSha);
      return output(input, [
        item(input, "The reader loads pages."),
        item(input, "The reader loads pages.", { key: "overview" }),
        item(input, "An unsupported claim.", { key: "unconfirmed" }),
        item(input, "The reader loads pages.", { key: "accepted-decision", purpose: "canonical-transfer" }),
      ]);
    }).runNext();
    assert.deepEqual((result?.result as { documents: { status: string }[] }).documents.map(({ status }) => status),
      ["published", "proposed", "proposed", "proposed"]);
    assert.equal((await submit(bootstrap, 200)).id, initial.id);
    assert.equal((await submit(request(firstSha, "one", "bootstrap"), 200)).id, initial.id);
    assert.deepEqual((await req(`${runRoot}/${initial.id}`, "GET", 200, undefined, creds("one").register)).result, result?.result);
  });

  const headId = async () => (await pool.query("SELECT published_revision_id AS id FROM documents WHERE project_id=$1 AND key=$2",
    [projectId, key])).rows[0].id as string;
  const original = await headId();
  const secondSha = await commit(2, "The reader loads pages.\n");
  assert.equal(secondSha, "1cf5bb9b7f97df2c44e6ccc927c010f83e9bd1be");
  await t.test("unchanged analysis updates the check without replacing the revision", async () => {
    await submit(request(secondSha, "one"));
    const result = await worker("one", async (input) => {
      assert.deepEqual(input.targets[0].changedPaths, ["docs/plan.md"]);
      return output(input, [item(input, "The reader loads pages.")]);
    }).runNext();
    assert.equal((result!.result as { documents: { status: string }[] }).documents[0].status, "unchanged");
    assert.equal(await headId(), original);
    assert.equal((await pool.query("SELECT commit_sha FROM ci_document_checks")).rows[0].commit_sha, secondSha);
  });
  await submit(request(secondSha, "late"));
  const late = await req(claimPath, "POST", 200, undefined, creds("late").worker);
  const thirdSha = await commit(3, "The reader caches pages.\nThe reader loads chapters.\n");
  assert.equal(thirdSha, "c0ce4f3c975b3b28f18f23da609b85c3a98592d8");
  await t.test("one of two concurrent results wins, a late result is recorded, and MCP sees the winner", async () => {
    const first = request(thirdSha, "one");
    const second = request(thirdSha, "two");
    await Promise.all([submit(first), submit(second)]);
    const [a, b] = await Promise.all([req(claimPath, "POST", 200, undefined, creds("one").worker),
      req(claimPath, "POST", 200, undefined, creds("two").worker)]);
    for (const claim of [a, b]) assert.equal(claim.input.targets[0].expectedRevisionId, original);
    const [left, right] = await Promise.all([finish(a, "The reader caches pages."), finish(b, "The reader loads chapters.", 2)]);
    assert.deepEqual([left.result.documents[0].status, right.result.documents[0].status].sort(), ["conflict", "published"]);
    assert.deepEqual(await finish(a, "The reader caches pages."), left);
    assert.equal((await finish(late, "The reader loads pages.")).result.reason, "stale_snapshot");
    assert.notEqual(await headId(), original);
    const read = await req(`/api/v1/projects/${projectId}/service-grants`, "POST", 201, { label: "Fixture MCP reader" });
    type McpResult = { structuredContent?: { id: string; sources: { commitSha: string }[] }; isError?: boolean };
    const mcp = async (address: Record<string, unknown>, bearer = read.token) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "document_read", arguments: address } });
      return new Promise<McpResult | number | undefined>((resolve, reject) => {
        const request = httpRequest(new URL("/mcp", base), { method: "POST",
          headers: { host: "memory.example.invalid", "x-forwarded-proto": "https", "x-forwarded-host": "memory.example.invalid",
            authorization: `Bearer ${bearer}`, "mcp-protocol-version": "2025-06-18",
            accept: "application/json, text/event-stream", "content-type": "application/json",
            "content-length": Buffer.byteLength(body) } }, (response) => {
          response.setEncoding("utf8");
          let data = "";
          response.on("data", (chunk: string) => { data += chunk; });
          response.on("error", reject);
          response.on("end", () => {
            if (response.statusCode !== 200) return resolve(response.statusCode);
            const line = data.split("\n").find((value) => value.startsWith("data: "));
            try { resolve(JSON.parse(line?.slice(6) ?? data).result); } catch (error) { reject(error); }
          });
        });
        request.on("error", reject).end(body);
      });
    };
    const document = async (address: Record<string, unknown>) => {
      const readResult = await mcp(address);
      assert.ok(readResult && typeof readResult === "object" && readResult.structuredContent, JSON.stringify(readResult));
      return readResult.structuredContent;
    };
    const published = await document({ projectId, key });
    assert.equal(published.id, await headId());
    assert.equal(published.sources[0].commitSha, thirdSha);
    assert.equal((await document({ projectId, key, revisionId: original })).sources[0].commitSha, firstSha);
    assert.equal((await document({ projectId, key: decision.key })).id, decision.id);
    assert.deepEqual((await mcp({ projectId, key: "overview" }) as McpResult).isError, true);
    assert.equal(await mcp({ projectId, key }, creds("one").register), 401);
  });
  await t.test("revocation in flight, analysis failure and a missing source preserve the published head", async () => {
    const expected = await headId();
    await submit(request(thirdSha, "failure", "bootstrap"));
    const result = await worker("failure", async () => { throw new Error("fixture analyzer failure"); }).runNext();
    assert.deepEqual(result?.result, { reason: "analysis_failed" });
    const body = request(thirdSha, "late", "bootstrap");
    await submit(body);
    const claim = await req(claimPath, "POST", 200, undefined, creds("late").worker);
    await req(`${grantPath}/${creds("late").grant}`, "DELETE", 204);
    assert.equal((await finish(claim, "The reader caches pages.")).result.reason, "grant_inactive");
    const reviewed = await req(`/api/v1/projects/${projectId}/ci-runs/${claim.id}`, "GET", 200);
    assert.equal(reviewed.completion.output.commitSha, thirdSha);
    assert.equal(reviewed.result.reason, "grant_inactive");
    await submit(body, 403);
    await submit(request(thirdSha, "failure"));
    await rename(mirror, mirror + ".offline");
    try {
      assert.deepEqual((await worker("failure", async () => assert.fail("snapshot must be required")).runNext())?.result,
        { reason: "source_unavailable" });
    } finally { await rename(mirror + ".offline", mirror); }
    assert.equal(await headId(), expected);
  });
  await t.test("a removed source marks the projection stale without changing the historical revision", async () => {
    const expected = await headId();
    await rm(join(checkout, path));
    const fourthSha = await commit(4);
    await submit(request(fourthSha, "one"));
    const result = await worker("one", async (input) => {
      assert.deepEqual(input.targets[0].removedPaths, [path]);
      return output(input, []);
    }).runNext();
    assert.equal((result!.result as { documents: { status: string }[] }).documents[0].status, "stale");
    assert.equal(await headId(), expected);
    assert.equal((await pool.query("SELECT state FROM ci_document_checks")).rows[0].state, "stale");
  });
  console.log(JSON.stringify({ fixtureCommits: [firstSha, secondSha, thirdSha], projectId }));
});
