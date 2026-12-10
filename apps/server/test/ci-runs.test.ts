import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ProjectId } from "@project-memory/contracts/ids";
import { AnalysisCandidate, evidenceMarkdown } from "@project-memory/contracts/repository-analysis";
import type { AnalysisInput, RegistrationRequest } from "@project-memory/contracts/repository-analysis";
import { HermesAnalysisAdapter } from "../../worker/src/analysis/HermesAnalysisAdapter.ts";
import { HermesClient, hermesRepositoryResearchProfile } from "../../worker/src/analysis/HermesClient.ts";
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
    const date = `2026-01-${String(version).padStart(2, "0")}T00:00:00Z`;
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
  const reviewedKey = "architecture/reviewed";
  const researchKey = "architecture/research";
  await writeFile(catalog, JSON.stringify([{ ...repository, gitDir: mirror, paths: ["docs", "src"],
    publishKeys: [key, reviewedKey, researchKey] }]));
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
  type McpResult<T> = { structuredContent?: T; isError?: boolean };
  const mcp = <T>(name: string, args: Record<string, unknown>, bearer?: string) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return new Promise<McpResult<T> | number | undefined>((resolve, reject) => {
      const request = httpRequest(new URL("/mcp", base), { method: "POST",
        headers: { host: "memory.example.invalid", "x-forwarded-proto": "https", "x-forwarded-host": "memory.example.invalid",
          ...(bearer ? { authorization: `Bearer ${bearer}` } : { cookie, origin }), "mcp-protocol-version": "2025-06-18",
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
  const manual = (kind: string, markdown: string, expectedRevisionId: string | null = null) =>
    ({ kind, markdown, expectedRevisionId, origin: "manual", state: { role: kind === "decision" ? "decision" : "fact",
      verification: "unverified" }, sources: [], codeSymbols: [] });
  const decision = (await req(`/api/v1/projects/${projectId}/documents/accepted-decision`, "PUT", 201,
    manual("decision", "# Approved ADR\nKeep the human decision."))).revision;
  const lanes = ["one", "two", "late", "failure", "revoked", "reviewed", "reviewed-shallow", hermesRepositoryResearchProfile];
  const tokens = new Map<string, { register: string; worker: string; grant: string }>();
  const scope = { job, logBase, ref, modes: ["bootstrap", "refresh"] };
  for (const profileVersion of lanes) {
    const registration = await req(grantPath, "POST", 201, { action: "register", profileVersion, scope });
    const targets = profileVersion === hermesRepositoryResearchProfile ? [
      { key: researchKey, kind: "architecture", publish: true }, { key: "research-unverified", kind: "architecture" },
    ] : profileVersion.startsWith("reviewed") ? [{ key: reviewedKey, kind: "architecture", publish: true }] : [
      { key, kind: "architecture", publish: true },
      { key: "overview", kind: "overview", publish: true },
      { key: "accepted-decision", kind: "decision", publish: true },
      { key: "unconfirmed", kind: "architecture" },
    ];
    const work = await req(grantPath, "POST", 201, { action: "work", profileVersion, scope: { targets } });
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
    type ReadResult = { id: string; sources: { commitSha: string }[] };
    const readDocument = (address: Record<string, unknown>, bearer = read.token) => mcp<ReadResult>("document_read", address, bearer);
    const document = async (address: Record<string, unknown>) => {
      const readResult = await readDocument(address);
      assert.ok(readResult && typeof readResult === "object" && readResult.structuredContent, JSON.stringify(readResult));
      return readResult.structuredContent;
    };
    const published = await document({ projectId, key });
    assert.equal(published.id, await headId());
    assert.equal(published.sources[0].commitSha, thirdSha);
    assert.equal((await document({ projectId, key, revisionId: original })).sources[0].commitSha, firstSha);
    assert.equal((await document({ projectId, key: decision.key })).id, decision.id);
    assert.deepEqual((await readDocument({ projectId, key: "overview" }) as McpResult<ReadResult>).isError, true);
    assert.equal(await readDocument({ projectId, key }, creds("one").register), 401);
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
  await t.test("an MCP-approved CI proposal provides a refresh baseline without enabling automatic publication", async () => {
    const retired = "docs/retired.md";
    const unsupported = "docs/unsupported.md";
    const unchanged = "docs/plan.md";
    await writeFile(join(checkout, retired), "This detail will be removed.\n");
    await writeFile(join(checkout, unsupported), "The quoted detail does not match.\n");
    const approvedSha = await commit(5, "The reader loads pages.\n");
    const initialRun = await submit(request(approvedSha, "reviewed", "bootstrap"));
    const proposal = await worker("reviewed", async (input) => {
      const candidate = item(input, "The reader loads pages.", { key: reviewedKey });
      const evidence = [...candidate.evidence,
        { path: retired, start: 1, end: 1, quote: "This detail will be removed." },
        { path: unsupported, start: 1, end: 1, quote: "Unsupported quote." }];
      return output(input, [{ ...candidate, evidence, markdown: evidenceMarkdown({ evidence }) }]);
    }).runNext();
    const [proposed] = (proposal!.result as { documents: { status: string; revisionId: string }[] }).documents;
    assert.equal(proposed.status, "proposed");
    const approval = await mcp<{ status: string; revisionId: string }>("document_publish", {
      projectId, key: reviewedKey, proposalRevisionId: proposed.revisionId, expectedRevisionId: null,
    });
    assert.ok(approval && typeof approval === "object" && approval.structuredContent, JSON.stringify(approval));
    assert.equal(approval.structuredContent.status, "accepted");
    const approvedId = approval.structuredContent.revisionId;
    assert.deepEqual((await pool.query(`
      SELECT published_from_proposal_id AS "proposalId", recorded_by AS "reviewerId"
      FROM document_revisions WHERE id = $1
    `, [approvedId])).rows, [{ proposalId: proposed.revisionId, reviewerId: userId }]);
    assert.equal((await pool.query("SELECT recorded_by_ci_run_id FROM document_revisions WHERE id = $1",
      [proposed.revisionId])).rows[0].recorded_by_ci_run_id, initialRun.id);

    await rm(join(checkout, retired));
    await rm(join(checkout, unsupported));
    const changedSha = await commit(6, "The reader caches pages.\n");
    await submit(request(changedSha, "reviewed"));
    const result = await worker("reviewed", async (input) => {
      assert.deepEqual(input.files.map(({ path }) => path), [path, unchanged]);
      assert.deepEqual(input.targets[0], { key: reviewedKey, kind: "architecture", expectedRevisionId: approvedId,
        changedPaths: [path], removedPaths: [retired] });
      return output(input, [item(input, "The reader caches pages.", { key: reviewedKey })]);
    }).runNext();
    const [refreshed] = (result!.result as { documents: { status: string; reason?: string }[] }).documents;
    assert.equal(refreshed.status, "proposed");
    assert.equal(refreshed.reason, "human_material");
    assert.equal((await pool.query("SELECT published_revision_id FROM documents WHERE project_id = $1 AND key = $2",
      [projectId, reviewedKey])).rows[0].published_revision_id, approvedId);
    assert.equal((await pool.query("SELECT 1 FROM ci_document_checks WHERE project_id = $1 AND key = $2",
      [projectId, reviewedKey])).rowCount, 0);

    await rename(mirror, mirror + ".full");
    git(directory, "clone", "--quiet", "--bare", "--depth=1", pathToFileURL(checkout).href, mirror);
    assert.equal(git(mirror, "rev-parse", "--is-shallow-repository"), "true");
    await submit(request(changedSha, "reviewed-shallow"));
    const shallow = await worker("reviewed-shallow", async (input) => {
      assert.deepEqual(input.targets[0], { key: reviewedKey, kind: "architecture", expectedRevisionId: approvedId,
        changedPaths: [path, unchanged], removedPaths: [retired] });
      return output(input, []);
    }).runNext();
    assert.equal(shallow?.status, "succeeded");
    await rename(mirror, mirror + ".shallow");
    await rename(mirror + ".full", mirror);
  });

  await t.test("research pins portal instructions, retains exact prior evidence and always proposes changes", async () => {
    await pool.query("INSERT INTO app_platform_admin (issuer, subject) VALUES ($1,'maintainer')", [issuer]);
    const promptsEndpoint = "/api/v1/platform/prompts";
    const prompts = await req(promptsEndpoint, "GET", 200) as { id: string; purpose?: string; activeVersionId: string }[];
    const bootstrapPrompt = prompts.find(({ purpose }) => purpose === "repository-bootstrap");
    const refreshPrompt = prompts.find(({ purpose }) => purpose === "repository-refresh");
    assert.ok(bootstrapPrompt && refreshPrompt);
    const readPrompt = (prompt: { id: string }) => req(`${promptsEndpoint}/${prompt.id}`, "GET", 200);
    const activate = async (prompt: { id: string }, text: string) => {
      const current = await readPrompt(prompt);
      const { versionId } = await req(`${promptsEndpoint}/${prompt.id}/versions`, "POST", 201,
        { expectedVersion: current.stateVersion, text });
      const updated = await readPrompt(prompt);
      await req(`${promptsEndpoint}/${prompt.id}/active`, "PUT", 204, { expectedVersion: updated.stateVersion, versionId });
      return versionId;
    };

    const profile = hermesRepositoryResearchProfile;
    const workerToken = creds(profile).worker;
    const entry = "src/Entry.cs";
    const rule = "src/ReaderPolicy.cs";
    const opening = "    public void Execute() => ReaderPolicy.Check();";
    const before = "    public static bool Check() => false;";
    const after = "    public static bool Check() => true;";
    const ruleFile = (implementation: string) => `public class ReaderPolicy {\n${implementation}\n}\n`;
    await mkdir(join(checkout, "src"));
    await writeFile(join(checkout, entry), `public class Entry {\n${opening}\n}\n`);
    await writeFile(join(checkout, rule), ruleFile(before));
    const initialSha = await commit(7);
    const initial = await submit(request(initialSha, profile, "bootstrap"));
    assert.equal(initial.promptVersionId, bootstrapPrompt.activeVersionId);
    const newBootstrap = await activate(bootstrapPrompt, "Trace the entry and policy through two different files.");
    assert.notEqual(newBootstrap, initial.promptVersionId);
    assert.equal((await submit(request(initialSha, profile, "bootstrap"), 200)).promptVersionId, initial.promptVersionId);

    const claimResearch = async () => await req(claimPath, "POST", 200, undefined, workerToken) as {
      id: string; leaseId: string; input: AnalysisInput;
    };
    const complete = (claim: Awaited<ReturnType<typeof claimResearch>>, candidates: unknown[]) =>
      req(`/internal/ci/runs/${claim.id}/result`, "POST", 200, { leaseId: claim.leaseId,
        completion: { status: "analyzed", output: output(claim.input, candidates),
          hermes: { callId: claim.leaseId, completionId: "chatcmpl-fixture" } } }, workerToken);

    const first = await claimResearch();
    assert.equal(first.input.prompt?.versionId, initial.promptVersionId);
    assert.equal(first.input.files.length, 0);
    assert.ok(first.input.research?.fragments.some((fragment) => fragment.path === entry && fragment.lines.includes(opening)));
    assert.ok(first.input.research?.fragments.some((fragment) => fragment.path === rule && fragment.lines.includes(before)));
    const initialEvidence = [{ path: entry, start: 2, end: 2, quote: opening }, { path: rule, start: 2, end: 2, quote: before }];
    const [{ status, revisionId }] = (await complete(first, [{ ...item(first.input, before, { key: researchKey, path: rule }),
      evidence: initialEvidence, markdown: evidenceMarkdown({ evidence: initialEvidence }) }])).result.documents;
    assert.equal(status, "proposed");
    const approved = await mcp<{ status: string; revisionId: string }>("document_publish", {
      projectId, key: researchKey, proposalRevisionId: revisionId, expectedRevisionId: null,
    });
    assert.ok(approved && typeof approved === "object" && approved.structuredContent?.status === "accepted");

    await writeFile(join(checkout, rule), ruleFile(after));
    const changedSha = await commit(8);
    const refreshText = "Explain who calls the changed policy and what observable behavior changes.";
    const newRefresh = await activate(refreshPrompt, refreshText);
    const refresh = await submit(request(changedSha, profile));
    assert.equal(refresh.promptVersionId, newRefresh);
    assert.equal(refresh.prompt, undefined);
    const next = await claimResearch();
    assert.deepEqual(next.input.prompt, { versionId: newRefresh, text: refreshText });
    const diff = next.input.research?.comparisons.find(({ key }) => key === researchKey);
    assert.equal(diff?.baseSha, initialSha);
    assert.ok(diff.changes.some((line) => line.path === rule && line.line === 2 && line.side === "base" && line.text === before));
    assert.ok(diff.changes.some((line) => line.path === rule && line.line === 2 && line.side === "head" && line.text === after));

    const evidence = [{ path: rule, start: 2, end: 2, quote: before, commitSha: initialSha },
      { path: rule, start: 2, end: 2, quote: after }];
    const result = await complete(next, [
      { ...item(next.input, after, { key: researchKey, path: rule, purpose: "proposal" }), evidence,
        markdown: "## Effect\n\nEntry now calls a policy that returns true." },
      { ...item(next.input, before, { key: "research-unverified", path: rule }), evidence },
    ]);
    assert.deepEqual(result.result.documents.map(({ status, reason }: { status: string; reason?: string }) => [status, reason]),
      [["proposed", "human_material"], ["skipped", "unverified_evidence"]]);
    const doc = `/api/v1/projects/${projectId}/documents/${encodeURIComponent(researchKey)}`;
    const current = await req(doc, "GET", 200);
    assert.equal(current.id, approved.structuredContent.revisionId);
    const draft = await req(`${doc}?revisionId=${result.result.documents[0].revisionId}`, "GET", 200);
    assert.deepEqual(draft.sources.map(({ commitSha }: { commitSha: string }) => commitSha), [initialSha, changedSha]);
  });
  await t.test("documentation generates and refreshes independently published pages using pinned prompts", async () => {
    const profile = "hermes-documentation-workflows.v1";
    const otherProfile = "hermes-documentation-integrations.v1";
    const docKey = "documentation/workflows";
    const otherKey = "documentation/integrations";
    const projectsPath = `/api/v1/projects/${projectId}`;
    const runsPath = `${projectsPath}/documentation/runs`;
    const docPath = `${projectsPath}/documents/${encodeURIComponent(docKey)}`;
    const docsTarget = { key: docKey, kind: "documentation", researchHints: ["src/WorkflowService.cs", "WorkflowPolicy"] };
    const registration = await req(grantPath, "POST", 201, { action: "register", profileVersion: profile, scope });
    for (const invalidTarget of [{ ...docsTarget, publish: true }, { ...docsTarget, key: otherKey }]) {
      await req(grantPath, "POST", 403, { action: "work", profileVersion: profile, scope: { targets: [invalidTarget] } });
    }
    const { token: workToken } = await req(grantPath, "POST", 201, { action: "work", profileVersion: profile,
      scope: { targets: [docsTarget] } });
    tokens.set(profile, { register: registration.token, worker: workToken, grant: registration.id });
    const otherGrant = await req(grantPath, "POST", 201, { action: "register", profileVersion: otherProfile, scope });
    const otherWorker = await req(grantPath, "POST", 201, { action: "work", profileVersion: otherProfile,
      scope: { targets: [{ key: otherKey, kind: "documentation", researchHints: ["src/IntegrationEndpoint.cs"] }] } });
    const promptsEndpoint = "/api/v1/platform/prompts";
    const prompts = await req(promptsEndpoint, "GET", 200) as { id: string; purpose?: string; activeVersionId: string }[];
    const prompt = prompts.find(({ purpose }) => purpose === "documentation-workflows");
    const otherPrompt = prompts.find(({ purpose }) => purpose === "documentation-integrations");
    assert.ok(prompt && otherPrompt);

    const workflow = "src/WorkflowService.cs";
    const policy = "src/WorkflowPolicy.cs";
    const entryLine = "    public bool TransitionState() => WorkflowPolicy.AllowsTransition();";
    const oldLine = "    public static bool AllowsTransition() => false;";
    const newLine = "    public static bool AllowsTransition() => true;";
    const policyFile = (line: string) => `public class WorkflowPolicy {\n${line}\n}\n`;
    await mkdir(join(checkout, "docs", "unrelated"));
    for (let index = 0; index < 106; index++) {
      await writeFile(join(checkout, "docs", "unrelated", `${index}.md`), `# Inventory ${index}\n\nSpare accessories.\n`);
    }
    await writeFile(join(checkout, workflow), `public class WorkflowService {\n${entryLine}\n}\n`);
    await writeFile(join(checkout, policy), policyFile(oldLine));
    const routePath = "src/IntegrationEndpoint.cs";
    const routeLine = "    public void RegisterEndpoint() => Router.MapPost(\"/events\", EventClient.Enqueue);";
    await writeFile(join(checkout, routePath), `public class IntegrationEndpoint {\n${routeLine}\n}\n`);
    const initialSha = await commit(9);
    const start = await submit(request(initialSha, profile, "bootstrap"));
    const integration = await submit(request(initialSha, otherProfile, "bootstrap"), 201, otherGrant.token);
    assert.equal(start.promptVersionId, prompt.activeVersionId);
    assert.equal(integration.promptVersionId, otherPrompt.activeVersionId);
    assert.notEqual(start.id, integration.id);
    assert.equal((await req(runsPath, "GET", 200)).runs.length, 2);
    assert.equal((await app.inject({ url: runsPath })).statusCode, 401);
    const readerId = randomUUID();
    const readerSession = randomBytes(32).toString("base64url");
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1,$2,'documentation-reader')", [readerId, issuer]);
    await pool.query("INSERT INTO project_memberships VALUES ($1,$2,'reader')", [projectId, readerId]);
    await pool.query("INSERT INTO app_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '20 minutes')",
      [createHash("sha256").update(readerSession).digest(), readerId]);
    assert.equal((await app.inject({ url: runsPath, headers: { cookie: `__Host-project_memory_session=${readerSession}` } })).statusCode, 403);
    const promptPath = `${promptsEndpoint}/${prompt.id}`;
    const active = await req(promptPath, "GET", 200);
    const text = "Trace the workflow against the exact policy and show the concrete change.";
    const saved = await req(`${promptPath}/versions`, "POST", 201, { expectedVersion: active.stateVersion, text });
    const draft = await req(promptPath, "GET", 200);
    await req(`${promptPath}/active`, "PUT", 204, { expectedVersion: draft.stateVersion, versionId: saved.versionId });

    const completion = new HermesClient(new URL("https://unused.invalid"), "fixture", "fixture");
    completion.complete = async (_callId, system, user) => {
      assert.notEqual(system, text);
      const input = JSON.parse(user) as AnalysisInput;
      assert.ok(input.research?.fragments.some(({ path, lines }) => path === workflow && lines.includes(entryLine)));
      assert.ok(input.research?.fragments.some(({ path, lines }) => path === policy && lines.includes(oldLine)));
      return { completionId: "chatcmpl-documentation-bootstrap", text: JSON.stringify({ candidates: [{ key: docKey,
        sections: [{ heading: "Переход состояния", claims: [{ kind: "observed", text: "Сервис делегирует решение правилу, которое возвращает false.",
          evidence: [workflow, policy].map((path) => ({ path, side: "head", start: 2, end: 2 })) }] }], unknowns: [] }] }) };
    };
    const first = await new RunWorker(base, workToken, new HermesAnalysisAdapter(completion)).runNext();
    assert.equal(first?.status, "succeeded");
    const latest = (await req(runsPath, "GET", 200)).runs.find(({ id }: { id: string }) => id === start.id);
    assert.ok(latest.proposalRevisionId);
    await req(docPath, "GET", 404);
    const proposal = await req(`${docPath}?revisionId=${latest.proposalRevisionId}`, "GET", 200);
    assert.equal(proposal.kind, "documentation");
    assert.match(proposal.markdown, /^# Сценарии и бизнес-правила\n/u);
    assert.deepEqual(proposal.sources.map(({ path }: { path: string }) => path), [workflow, policy]);
    const published = await mcp<{ status: string; revisionId: string }>("document_publish", {
      projectId, key: docKey, proposalRevisionId: latest.proposalRevisionId, expectedRevisionId: null,
    });
    assert.ok(published && typeof published === "object" && published.structuredContent?.status === "accepted");
    const groups = await req(`${projectsPath}/sections`, "GET", 200);
    assert.ok(groups.sections.find(({ key }: { key: string }) => key === "documentation").documentKeys.includes(docKey));

    completion.complete = async (_callId, system, user) => {
      assert.match(system, /integration/iu);
      const input = JSON.parse(user) as AnalysisInput;
      assert.ok(input.research?.fragments.some(({ path, lines }) => path === routePath && lines.includes(routeLine)));
      return { completionId: "chatcmpl-documentation-integration", text: JSON.stringify({ candidates: [{ key: otherKey,
        sections: [{ heading: "Маршрут событий", claims: [{ kind: "observed", text: "POST /events передаёт событие в EventClient.",
          evidence: [{ path: routePath, side: "head", start: 2, end: 2 }] }] }], unknowns: [] }] }) };
    };
    assert.equal((await new RunWorker(base, otherWorker.token, new HermesAnalysisAdapter(completion)).runNext())?.status, "succeeded");
    const integrationRun = (await req(runsPath, "GET", 200)).runs.find(({ id }: { id: string }) => id === integration.id);
    assert.ok(integrationRun.proposalRevisionId);
    const integrationPublished = await mcp<{ status: string; revisionId: string }>("document_publish", {
      projectId, key: otherKey, proposalRevisionId: integrationRun.proposalRevisionId, expectedRevisionId: null,
    });
    assert.ok(integrationPublished && typeof integrationPublished === "object" && integrationPublished.structuredContent?.status === "accepted");

    await writeFile(join(checkout, policy), policyFile(newLine));
    const changedSha = await commit(10);
    const refresh = await submit(request(changedSha, profile));
    assert.equal(refresh.promptVersionId, saved.versionId);
    const claim = await req(claimPath, "POST", 200, undefined, workToken) as { id: string; leaseId: string; input: AnalysisInput };
    assert.deepEqual(claim.input.prompt, { versionId: saved.versionId, text });
    assert.equal(claim.input.targets[0].expectedRevisionId, published.structuredContent.revisionId);
    const comparison = claim.input.research?.comparisons[0];
    assert.equal(comparison?.baseSha, initialSha);
    assert.ok(comparison.changes.some((line) => line.side === "base" && line.text === oldLine));
    assert.ok(comparison.changes.some((line) => line.side === "head" && line.text === newLine));
    const updated = await req(`/internal/ci/runs/${claim.id}/result`, "POST", 200, {
      leaseId: claim.leaseId,
      completion: {
        status: "analyzed", hermes: { callId: claim.leaseId, completionId: "chatcmpl-documentation-refresh" },
        output: output(claim.input, [{ ...item(claim.input, newLine, { key: docKey, path: policy, start: 2, purpose: "proposal" }),
          markdown: "# Сценарии и бизнес-правила\n\nТеперь правило разрешает переход.", evidence: [
            { path: policy, commitSha: initialSha, start: 2, end: 2, quote: oldLine },
            { path: policy, start: 2, end: 2, quote: newLine },
          ] }]),
      },
    }, workToken);
    assert.equal(updated.result.documents[0].status, "proposed");
    assert.equal((await req(docPath, "GET", 200)).id, published.structuredContent.revisionId);
    const updatedProposal = await req(`${docPath}?revisionId=${updated.result.documents[0].revisionId}`, "GET", 200);
    assert.deepEqual(updatedProposal.sources.map(({ commitSha }: { commitSha: string }) => commitSha), [initialSha, changedSha]);

    const hintedScope = { targets: [{ key: researchKey, kind: "architecture", researchHints: [workflow, policy] }] };
    await req(grantPath, "POST", 403, { action: "work", profileVersion: "one", scope: hintedScope });
    const hintedWorker = await req(grantPath, "POST", 201, { action: "work", profileVersion: hermesRepositoryResearchProfile,
      scope: hintedScope });
    await submit(request(changedSha, hermesRepositoryResearchProfile, "bootstrap"));
    const hinted = await req(claimPath, "POST", 200, undefined, hintedWorker.token) as { input: AnalysisInput };
    assert.ok(hinted.input.research?.fragments.some(({ path, lines }) => path === workflow && lines.includes(entryLine)));
    assert.ok(hinted.input.research?.fragments.some(({ path, lines }) => path === policy && lines.includes(newLine)));
  });
  console.log(JSON.stringify({ fixtureCommits: [firstSha, secondSha, thirdSha], projectId }));
});
