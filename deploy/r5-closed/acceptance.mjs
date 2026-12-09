import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import pg from "pg";

const [action, projectId, argument, expected] = process.argv.slice(2);
const gateway = new URL(process.env.APP_ORIGIN);
const project = `/api/v1/projects/${projectId}`;
const generation = project + "/section-generation";
const doc = project + "/documents/architecture%2Fbaseline";
const runUrl = generation + "/runs";
const baseline = "# Architecture\n\n## Summary\n\nApproved baseline.\n\n## Manual decision\n\nKeep this decision.\n";
const suffix = "\n## Manual decision\n\nKeep this decision.\n";
const sourceText = "# Test data\n\nThe reader stores its current page locally.\n";
const key = "architecture/ci";
const printable = (body) => console.log(JSON.stringify(body, null, 2));
let session;

async function call(method, path, status, payload, bearer) {
  const headers = { origin: gateway.origin };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  else headers.cookie = `__Host-project_memory_session=${session}`;
  if (payload !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(new URL(path, gateway), {
    method, headers, body: JSON.stringify(payload), redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  const body = await response.text();
  assert.equal(response.status, status, `${method} ${path}: ${body}`);
  return body ? JSON.parse(body) : undefined;
}

if (action === "seed") {
  assert.match(projectId, /^[0-9a-f-]{36}$/u);
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  session = randomBytes(32).toString("base64url");
  const user = randomUUID();
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO app_users (id,issuer,subject) VALUES ($1,$2,'r5-closed-maintainer')",
      [user, process.env.OIDC_ISSUER]);
    await client.query("INSERT INTO app_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '8 hours')",
      [createHash("sha256").update(session).digest(), user]);
    await client.query(`INSERT INTO projects (id,name,description,status,repository_provider,repository_id,repository_name,repository_url,default_branch)
      VALUES ($1,'BookReader2 acceptance','','active','gitea','r5-closed:1','r5-owner/bookreader2','http://gitea:3000/r5-owner/bookreader2','main')`, [projectId]);
    await client.query("INSERT INTO project_memberships VALUES ($1,$2,'maintainer')", [projectId, user]);
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
  const write = (kind, markdown) => ({
    expectedRevisionId: null, kind, markdown, origin: "manual", state: { role: "fact", verification: "unverified" },
    sources: [], codeSymbols: [],
  });
  const initial = (await call("PUT", doc, 201, write("architecture", baseline))).revision.id;
  const sourceKey = "test-data";
  const source = (await call("PUT", project + "/documents/" + sourceKey, 201, write("requirements", sourceText))).revision.id;
  await call("PUT", project + "/sections/bindings/architecture%2Fbaseline", 204, { sectionKey: "architecture" });
  const create = (kind, title, text) => call("POST", project + "/prompts", 201, { kind, title, text });
  const system = await create("system", "R5 acceptance system", "Summarize the published source in one short English sentence.");
  const userPrompt = await create("user", "R5 acceptance user", "Describe the local reading position using only the supplied source.");
  const target = { documentKey: "architecture/baseline", headingId: "summary" };
  const ref = ({ id, versionId }) => ({ promptId: id, versionId });
  const prompts = { system: ref(system), user: ref(userPrompt) };
  await call("PUT", generation + "/bindings/architecture", 204, { expectedBindingId: null, binding: { ...prompts, target } });
  const preferences = await call("GET", generation, 200);
  const bindingId = preferences.sections.find(({ key }) => key === "architecture").binding.id;
  assert.equal(preferences.profileVersion, "hermes-section.v1");
  const profileVersion = "hermes-repository.v1";
  const register = await call("POST", project + "/ci-grants", 201, {
    action: "register", profileVersion, expiresInSeconds: 28800,
    scope: { job: "obsidian-analysis", logBase: "http://jenkins:8080/job/obsidian-analysis/", ref: "refs/heads/main",
      modes: ["bootstrap", "refresh"] },
  });
  const worker = await call("POST", project + "/ci-grants", 201, {
    action: "work", profileVersion, expiresInSeconds: 28800, scope: { targets: [{ key, kind: "architecture" }] },
  });
  printable({ session, registerToken: register.token, workerToken: worker.token, input: {
    ...target, ...prompts, sectionKey: "architecture", projectId, bindingId, expectedRevisionId: initial,
    profileVersion: preferences.profileVersion, sources: [{ key: sourceKey, revisionId: source }],
  } });
} else {
  const inputData = JSON.parse(await readFile("/run/r5/acceptance-state", "utf8"));
  session = inputData.session;
  async function poll(statusRequest) {
    const deadline = Date.now() + 550_000;
    for (;;) {
      const current = await statusRequest();
      if (!["queued", "running"].includes(current.status)) return current;
      assert.ok(Date.now() < deadline, "Run exceeded the acceptance deadline");
      await setTimeout(2000);
    }
  }
  if (action === "analysis") {
    const run = await poll(() => call("GET", `/api/v1/ci/runs/${argument}`, 200, undefined, inputData.registerToken));
    const review = await call("GET", project + "/ci-runs/" + argument, 200);
    assert.equal(run.status, expected ?? "succeeded", JSON.stringify(run));
    assert.match(run.result.hermes.callId, /^[0-9a-f-]{36}$/u);
    if (run.status === "succeeded") {
      assert.match(run.result.hermes.completionId, /^chatcmpl-/u);
      assert.equal(run.result.documents.length, 1, JSON.stringify(run.result));
      const [proposed] = run.result.documents;
      assert.equal(proposed.status, "proposed");
      assert.equal(proposed.key, key);
      const path = project + "/documents/architecture%2Fci";
      await call("GET", path, 404);
      const revision = await call("GET", `${path}?revisionId=${proposed.revisionId}`, 200);
      assert.ok(revision.sources.length > 0);
      assert.ok(revision.sources.every(({ commitSha }) => commitSha === run.request.commitSha));
      printable({ run, review, sources: revision.sources });
    } else {
      await call("GET", project + "/documents/architecture%2Fci", 404);
      printable({ run, review });
    }
  } else if (action === "section") {
    const input = { ...inputData.input, runId: randomUUID() };
    const initial = await call("POST", runUrl, 202, input);
    assert.equal(initial.status, "running");
    const finished = await poll(() => call("GET", `${runUrl}/${input.runId}`, 200));
    assert.equal(finished.status, argument, JSON.stringify(finished));
    assert.equal(finished.hermesCallId, initial.hermesCallId);
    assert.ok(finished.hermesCallId);
    assert.deepEqual(await call("POST", runUrl, 200, input), finished);
    const current = await call("GET", doc, 200);
    assert.equal(current.id, input.expectedRevisionId);
    assert.equal(current.markdown, baseline);
    if (argument === "proposed") {
      assert.match(finished.hermesCompletionId, /^chatcmpl-/u);
      assert.ok(finished.proposalRevisionId);
      const revision = await call("GET", finished.proposalHref, 200);
      assert.ok(revision.markdown.endsWith(suffix));
      assert.notEqual(revision.markdown, baseline);
      assert.equal(revision.generationProvenance[0].system.versionId, input.system.versionId);
      assert.equal(revision.generationProvenance[0].user.versionId, input.user.versionId);
      assert.equal(revision.generationProvenance[0].sources[0].markdownSha256, createHash("sha256").update(sourceText).digest("hex"));
      printable({ finished, currentRevisionId: current.id, markdown: revision.markdown });
    } else {
      assert.equal(finished.error, expected ?? "analysis_failed");
      assert.equal(finished.proposalRevisionId, null);
      printable({ finished, currentRevisionId: current.id, unchanged: true });
    }
  } else if (action === "publish-section") {
    const finished = await call("GET", `${runUrl}/${argument}`, 200);
    assert.equal(finished.status, "proposed");
    const { expectedRevisionId } = inputData.input;
    const publicationStatus = Number(expected ?? 201);
    assert.ok([200, 201].includes(publicationStatus));
    const publication = await call("POST", `${runUrl}/${argument}/publish`, publicationStatus, { expectedRevisionId });
    assert.ok(publication.revisionId);
    assert.notEqual(publication.revisionId, finished.proposalRevisionId);
    const { token, grant } = await call("POST", project + "/service-grants", 201,
      { action: "read", label: "R5 acceptance MCP", expiresInSeconds: 120 });
    assert.ok(grant.id);
    try {
      const request = { jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "document_read", arguments: { projectId, key: "architecture/baseline" } } };
      const response = await fetch(new URL("/mcp", gateway), {
        method: "POST", body: JSON.stringify(request), signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18", "content-type": "application/json" },
      });
      assert.equal(response.status, 200);
      const text = await response.text();
      const data = text.split("\n").find((line) => line.startsWith("data: "));
      const { result } = JSON.parse(data?.slice(6) ?? text);
      assert.equal(result.structuredContent.id, publication.revisionId);
      assert.equal(result.structuredContent.projectId, projectId);
      assert.equal(result.structuredContent.generationProvenance[0].runId, argument);
      printable({ projectId, revisionId: result.structuredContent.id, provenance: result.structuredContent.generationProvenance });
    } finally {
      await call("DELETE", project + "/service-grants/" + grant.id, 204);
    }
  } else {
    throw new Error("Unknown acceptance scenario");
  }
}
