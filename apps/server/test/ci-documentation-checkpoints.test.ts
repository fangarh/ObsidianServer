import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CommitSha, ProjectId } from "@project-memory/contracts/ids";
import type { DocumentRevision } from "@project-memory/contracts/knowledge";
import type {
  AnalysisCandidate, AnalysisCompletion, AnalysisInput, DocumentationStepInput, RegistrationRequest,
} from "@project-memory/contracts/repository-analysis";
import { App } from "../src/bootstrap/App.ts";
import { createPool } from "../src/db/Pool.ts";

const database = process.env.R5_CI_TEST_DATABASE_URL;
const profileVersion = "hermes-documentation-workflows.v2";
const key = "documentation/workflows";
const workflow = "src/WorkflowService.cs";
const policy = "src/WorkflowPolicy.cs";
const before = "    public static bool AllowsTransition() => false;";
const after = "    public static bool AllowsTransition() => true;";

type Claim = { id: string; leaseId: string; input: AnalysisInput & { documentationStep: DocumentationStepInput } };
type Progress = { completed: number; total: number };
type RunReceipt = {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed";
  promptVersionId?: string;
  progress?: Progress;
  result: { reason?: string; documents?: { key: string; status: string; revisionId: string }[] } | null;
};
type ListedRun = Pick<RunReceipt, "id" | "status" | "progress"> & {
  proposalRevisionId?: string; reason?: string; canResume?: boolean;
};
type Evidence = AnalysisCandidate["evidence"][number];

function evidenceFor({ path, startLine, lines, commitSha }: DocumentationStepInput["passages"][number]): Evidence {
  return { path, start: startLine, end: startLine + lines.length - 1, quote: lines.join("\n"),
    ...(commitSha ? { commitSha } : {}) };
}

function analyzed(claim: Claim, markdown: string, evidence = claim.input.documentationStep.passages.map(evidenceFor)) {
  const [{ key, kind, expectedRevisionId }] = claim.input.targets;
  return {
    status: "analyzed",
    hermes: { callId: claim.leaseId, completionId: "chatcmpl-fixture" },
    output: { commitSha: claim.input.commitSha, profileVersion: claim.input.profileVersion,
      candidates: [{ key, kind, expectedRevisionId, purpose: "proposal", markdown, evidence }] },
  } satisfies AnalysisCompletion;
}

test("Documentation CI retains checkpoints across leases, retry and manual resume", { skip: !database }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "obsidian-ci-checkpoints-"));
  const checkout = join(directory, "checkout");
  const mirror = join(directory, "workflow.git");
  const catalog = join(directory, "sources.json");
  const schema = `ci_checkpoints_${randomBytes(8).toString("hex")}`;
  const databaseUrl = new URL(database!);
  databaseUrl.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPool(databaseUrl.href);
  let app: Awaited<ReturnType<typeof App.build>> | undefined;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await pool.end();
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  await mkdir(join(checkout, "src"), { recursive: true });
  git(checkout, "init", "--initial-branch=main");
  git(checkout, "config", "user.email", "fixture@example.invalid");
  git(checkout, "config", "user.name", "Fixture");
  git(checkout, "config", "core.autocrlf", "false");
  const writePolicy = (line: string) => writeFile(join(checkout, policy), `public class WorkflowPolicy {\n${line}\n}\n`);
  const commit = (message: string) => {
    git(checkout, "add", "-A");
    git(checkout, "commit", "--quiet", "--allow-empty", "-m", message);
    return CommitSha.parse(git(checkout, "rev-parse", "HEAD"));
  };
  const pushSnapshot = (message: string) => {
    const sha = commit(message);
    git(mirror, "fetch", "--quiet", checkout, "refs/heads/main:refs/heads/main");
    return sha;
  };
  await writeFile(join(checkout, workflow), [
    "public class WorkflowService {",
    "    public bool TransitionState() => WorkflowPolicy.AllowsTransition();",
    "}",
    "",
  ].join("\n"));
  await writePolicy(before);
  const initialSha = commit("Initial workflow");
  git(directory, "clone", "--quiet", "--bare", checkout, mirror);

  const issuer = "https://identity.example.invalid";
  const origin = "https://memory.example.invalid";
  const repository = { provider: "gitea", repositoryId: "ci-checkpoints:1" } as const;
  await writeFile(catalog, JSON.stringify([{ ...repository, gitDir: mirror, paths: ["src"], publishKeys: [] }]));
  await pool.query(`CREATE SCHEMA ${schema}`);
  const server = await App.build({
    databaseUrl: databaseUrl.href,
    identity: { issuer, appOrigin: origin, clientId: "fixture", clientSecret: "unused" },
    repositoryFixtureFile: fileURLToPath(new URL("../../../tools/r1-docker/repositories.json", import.meta.url)),
    repositoryAnalysisSourcesFile: catalog,
    mcpTrustedProxyAddress: "127.0.0.1",
  });
  app = server;
  const projectId = ProjectId.parse(randomUUID());
  await pool.query(`INSERT INTO projects (id, name, description, status, repository_provider, repository_id,
    repository_name, repository_url, default_branch)
    VALUES ($1,'Workflow fixture','','active','gitea',$2,'fixture/workflow','https://gitea.example.invalid/fixture/workflow','main')`,
  [projectId, repository.repositoryId]);
  const sessionHeaders = async (role: "maintainer" | "reader") => {
    const id = randomUUID();
    const session = randomBytes(32).toString("base64url");
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1,$2,$3)", [id, issuer, role]);
    await pool.query("INSERT INTO project_memberships VALUES ($1,$2,$3)", [projectId, id, role]);
    await pool.query("INSERT INTO app_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '20 minutes')",
      [createHash("sha256").update(session).digest(), id]);
    return { cookie: `__Host-project_memory_session=${session}`, origin };
  };
  const maintainer = await sessionHeaders("maintainer");
  const reader = await sessionHeaders("reader");
  await pool.query("INSERT INTO app_platform_admin (issuer, subject) VALUES ($1,'maintainer')", [issuer]);
  const request = async <Result = unknown>(method: "GET" | "POST" | "PUT", url: string, status: number,
    payload?: object, headers: Record<string, string> = maintainer): Promise<Result> => {
    const response = await server.inject({ method, url, headers, payload });
    assert.equal(response.statusCode, status, `${method} ${url} ${response.body}`);
    return response.body ? response.json<Result>() : undefined as Result;
  };

  const projectPath = `/api/v1/projects/${projectId}`;
  const grantPath = `${projectPath}/ci-grants`;
  const runsPath = `${projectPath}/documentation/runs`;
  const docPath = `${projectPath}/documents/${encodeURIComponent(key)}`;
  const ref = "refs/heads/main";
  const job = "analyze-workflow";
  const logBase = `https://jenkins.example.invalid/job/${job}/`;
  const grant = async (action: "register" | "work", scope: object) => {
    const { token } = await request<{ token: string }>("POST", grantPath, 201, { action, profileVersion, scope });
    return { authorization: `Bearer ${token}` };
  };
  const registration = await grant("register", { job, logBase, ref, modes: ["bootstrap", "refresh"] });
  const workScope = { targets: [{ key, kind: "documentation", researchHints: [workflow, policy] }] };
  const worker = await grant("work", workScope);
  const replacement = await grant("work", workScope);
  assert.notDeepEqual(worker, replacement);
  const register = (commitSha: RegistrationRequest["commitSha"], mode: RegistrationRequest["mode"], externalId: string) =>
    request<RunReceipt>("POST", "/api/v1/ci/runs", 201,
      { projectId, repository, ref, commitSha, mode, profileVersion, job, externalId, logUrl: `${logBase}${externalId}/` },
      registration);
  const claimPath = "/internal/ci/claim";
  const claim = async (id: string, goal: DocumentationStepInput["goal"], headers = worker) => {
    const item = await request<Claim>("POST", claimPath, 200, undefined, headers);
    assert.equal(item.id, id);
    assert.equal(item.input.documentationStep?.goal, goal);
    assert.equal(typeof item.input.documentationStep.limited, "boolean");
    assert.ok(item.input.documentationStep.title);
    assert.ok(item.input.documentationStep.passages.length);
    assert.deepEqual(item.input.files, []);
    assert.equal(item.input.research, undefined);
    return item;
  };
  const finish = (item: Claim, completion: AnalysisCompletion, headers = worker, status = 200) =>
    request<RunReceipt>("POST", `/internal/ci/runs/${item.id}/result`, status, { leaseId: item.leaseId, completion }, headers);
  const timeout = (item: Claim) => finish(item, {
    status: "failed", reason: "analysis_timeout", hermes: { callId: item.leaseId },
  }, replacement);
  const listed = async (id: string) => {
    const { runs } = await request<{ runs: ListedRun[] }>("GET", runsPath, 200);
    const run = runs.find((entry) => entry.id === id);
    assert.ok(run);
    return run;
  };
  const checkProgress = async (id: string, status: RunReceipt["status"], completed: number, total: number,
    proposalRevisionId?: string) => {
    const run = await listed(id);
    assert.equal(run.status, status);
    assert.deepEqual(run.progress, { completed, total });
    assert.equal(run.proposalRevisionId, proposalRevisionId);
    return run;
  };
  const getDocument = (revisionId?: string) =>
    request<DocumentRevision>("GET", revisionId ? `${docPath}?revisionId=${revisionId}` : docPath, 200);
  const proposalId = (receipt: RunReceipt) => {
    assert.equal(receipt.status, "succeeded");
    const documents = receipt.result?.documents;
    assert.equal(documents?.length, 1);
    const [proposal] = documents;
    assert.equal(proposal.key, key);
    assert.equal(proposal.status, "proposed");
    assert.ok(proposal.revisionId);
    return proposal.revisionId;
  };

  const bootstrap = await register(initialSha, "bootstrap", "1");
  const behavior = await claim(bootstrap.id, "behavior");
  const prompt = behavior.input.prompt;
  assert.ok(prompt?.text);
  assert.equal(prompt.versionId, bootstrap.promptVersionId);
  await checkProgress(bootstrap.id, "running", 0, 2);
  const firstOutput = analyzed(behavior, "The workflow consults the transition policy.");
  const firstReceipt = await finish(behavior, firstOutput);
  assert.equal(firstReceipt.status, "queued");
  assert.deepEqual(firstReceipt.progress, { completed: 1, total: 2 });
  await checkProgress(bootstrap.id, "queued", 1, 2);
  await request("GET", `${docPath}/history`, 404);

  const dependencies = await claim(bootstrap.id, "dependencies", replacement);
  assert.deepEqual(dependencies.input.prompt, prompt);
  assert.deepEqual(await finish(behavior, firstOutput), firstReceipt);
  await finish(behavior, analyzed(behavior, "Altered checkpoint."), worker, 409);
  assert.equal((await timeout(dependencies)).status, "queued");
  await checkProgress(bootstrap.id, "queued", 1, 2);

  const promptsPath = "/api/v1/platform/prompts";
  const prompts = await request<{ id: string; purpose?: string }[]>("GET", promptsPath, 200);
  const configured = prompts.find(({ purpose }) => purpose === "documentation-workflows-steps");
  assert.ok(configured);
  const promptPath = `${promptsPath}/${configured.id}`;
  const readPrompt = () => request<{ stateVersion: number }>("GET", promptPath, 200);
  const updatedText = "Explain the changed transition rule from the supplied workflow passages.";
  const { versionId } = await request<{ versionId: string }>("POST", `${promptPath}/versions`, 201,
    { expectedVersion: (await readPrompt()).stateVersion, text: updatedText });
  await request("PUT", `${promptPath}/active`, 204, { expectedVersion: (await readPrompt()).stateVersion, versionId });

  const retry = await claim(bootstrap.id, "dependencies", replacement);
  assert.notEqual(retry.leaseId, dependencies.leaseId);
  assert.deepEqual(retry.input, dependencies.input);
  assert.equal((await pool.query("UPDATE ci_runs SET lease_until = clock_timestamp() - interval '1 minute' WHERE id = $1 AND lease_id = $2",
    [retry.id, retry.leaseId])).rowCount, 1);
  const reclaimed = await claim(bootstrap.id, "dependencies", replacement);
  assert.notEqual(reclaimed.leaseId, retry.leaseId);
  assert.deepEqual(reclaimed.input, retry.input);
  await finish(retry, analyzed(retry, "The timed-out worker returned late."), replacement, 409);
  await checkProgress(bootstrap.id, "running", 1, 2);

  const exhausted = await timeout(reclaimed);
  assert.equal(exhausted.status, "failed");
  assert.equal(exhausted.result?.reason, "analysis_timeout");
  const stopped = await checkProgress(bootstrap.id, "failed", 1, 2);
  assert.equal(stopped.canResume, true);
  await request("POST", claimPath, 204, undefined, replacement);
  await request("GET", `${docPath}/history`, 404);

  const resumePath = `${runsPath}/${bootstrap.id}/resume`;
  await request("POST", resumePath, 401, undefined, {});
  await request("POST", resumePath, 403, undefined, reader);
  await request("POST", resumePath, 403, undefined, { cookie: maintainer.cookie });
  const resumed = await request<RunReceipt>("POST", resumePath, 200);
  assert.equal(resumed.id, bootstrap.id);
  assert.equal(resumed.status, "queued");
  await checkProgress(bootstrap.id, "queued", 1, 2);
  const resumedStep = await claim(bootstrap.id, "dependencies", replacement);
  assert.notEqual(resumedStep.leaseId, reclaimed.leaseId);
  assert.deepEqual(resumedStep.input, dependencies.input);
  const resumedRetry = await finish(resumedStep, {
    status: "failed", reason: "analysis_failed", hermes: { callId: resumedStep.leaseId },
  }, replacement);
  assert.equal(resumedRetry.status, "queued");
  await checkProgress(bootstrap.id, "queued", 1, 2);
  const finalStep = await claim(bootstrap.id, "dependencies", replacement);
  assert.deepEqual(finalStep.input, dependencies.input);
  const finalOutput = analyzed(finalStep, "WorkflowService calls the policy before making a transition.");
  const finalReceipt = await finish(finalStep, finalOutput, replacement);
  const initialProposal = proposalId(finalReceipt);
  await checkProgress(bootstrap.id, "succeeded", 2, 2, initialProposal);
  assert.deepEqual(await finish(finalStep, finalOutput, replacement), finalReceipt);
  const proposed = await getDocument(initialProposal);
  assert.ok(proposed.markdown.includes(firstOutput.output.candidates[0].markdown));
  assert.ok(proposed.markdown.includes(finalOutput.output.candidates[0].markdown));
  const revisions = await request<{ id: string; status: string }[]>("GET", `${docPath}/history`, 200);
  assert.deepEqual(revisions.map(({ id, status }) => ({ id, status })), [{ id: initialProposal, status: "proposed" }]);
  await request("GET", docPath, 404);

  const address = new URL(await server.listen({ host: "127.0.0.1", port: 0 }));
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "document_publish", arguments: { projectId, key, proposalRevisionId: initialProposal, expectedRevisionId: null },
  } });
  const published = await new Promise<{ status: string; revisionId: string }>((resolve, reject) => {
    const publish = httpRequest(new URL("/mcp", address), { method: "POST", headers: {
      ...maintainer, host: "memory.example.invalid", "x-forwarded-proto": "https", "x-forwarded-host": "memory.example.invalid",
      "mcp-protocol-version": "2025-06-18", accept: "application/json, text/event-stream", "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    } }, (response) => {
      let payload = "";
      response.setEncoding("utf8").on("data", (chunk: string) => { payload += chunk; });
      response.on("error", reject);
      response.on("end", () => {
        try {
          assert.equal(response.statusCode, 200, payload);
          const event = payload.split("\n").find((line) => line.startsWith("data: "));
          const message = JSON.parse(event?.slice(6) ?? payload);
          assert.ok(message.result?.structuredContent, payload);
          resolve(message.result.structuredContent);
        } catch (error) {
          reject(error);
        }
      });
    });
    publish.on("error", reject).end(body);
  });
  assert.equal(published.status, "accepted");
  assert.equal((await getDocument()).id, published.revisionId);

  await t.test("refresh cites the published base and the new head in a single proposal", async () => {
    await writePolicy(after);
    const headSha = pushSnapshot("Allow workflow transitions");
    const refresh = await register(headSha, "refresh", "2");
    const change = await claim(refresh.id, "change");
    assert.deepEqual(change.input.prompt, { versionId, text: updatedText });
    assert.equal(change.input.targets[0].expectedRevisionId, published.revisionId);
    const changeEvidence = change.input.documentationStep.passages.map(evidenceFor);
    assert.ok(changeEvidence.some(({ path, quote, commitSha }) => path === policy && quote.includes(before) && commitSha === initialSha));
    assert.ok(changeEvidence.some(({ path, quote, commitSha }) => path === policy && quote.includes(after) && commitSha === undefined));
    assert.equal((await finish(change, analyzed(change, "The transition policy now returns true."))).status, "queued");
    await checkProgress(refresh.id, "queued", 1, 3);
    const currentBehavior = await claim(refresh.id, "behavior");
    assert.equal((await finish(currentBehavior, analyzed(currentBehavior, "The updated rule allows the transition."))).status, "queued");
    await checkProgress(refresh.id, "queued", 2, 3);
    const currentDependencies = await claim(refresh.id, "dependencies");
    const refreshed = proposalId(await finish(currentDependencies, analyzed(currentDependencies, "The service uses the updated rule.")));
    await checkProgress(refresh.id, "succeeded", 3, 3, refreshed);
    assert.equal((await getDocument()).id, published.revisionId);
    const { sources } = await getDocument(refreshed);
    for (const { path, start, end, commitSha } of changeEvidence) {
      assert.ok(sources.some((source) => source.type === "repository" && source.path === path &&
        source.commitSha === (commitSha ?? headSha) && source.lines?.start === start && source.lines.end === end));
    }
  });

  await t.test("rejects altered quotes, exact subranges and evidence from another step", async () => {
    const invalid = async (item: Claim, evidence: Evidence, completed: number, total: number) => {
      const failed = await finish(item, analyzed(item, "Unacceptable citation.", [evidence]));
      assert.equal(failed.status, "failed");
      assert.equal(failed.result?.reason, "invalid_analysis_output");
      await checkProgress(item.id, "failed", completed, total);
    };

    const quoteRun = await register(pushSnapshot("Quote fence fixture"), "bootstrap", "3");
    const quoteStep = await claim(quoteRun.id, "behavior");
    const exact = evidenceFor(quoteStep.input.documentationStep.passages[0]);
    await invalid(quoteStep, { ...exact, quote: `${exact.quote} altered` }, 0, 2);

    const rangeRun = await register(pushSnapshot("Range fence fixture"), "bootstrap", "4");
    const rangeStep = await claim(rangeRun.id, "behavior");
    const multiLine = rangeStep.input.documentationStep.passages.find(({ lines }) => lines.length > 1);
    assert.ok(multiLine);
    const innerLine = evidenceFor({ ...multiLine, lines: multiLine.lines.slice(0, 1) });
    await invalid(rangeStep, innerLine, 0, 2);

    const stepRun = await register(pushSnapshot("Step fence fixture"), "refresh", "5");
    const changeStep = await claim(stepRun.id, "change");
    const basePassage = changeStep.input.documentationStep.passages.find(({ commitSha }) => commitSha === initialSha);
    assert.ok(basePassage);
    assert.equal((await finish(changeStep, analyzed(changeStep, "The policy changed."))).status, "queued");
    const behaviorStep = await claim(stepRun.id, "behavior");
    assert.ok(behaviorStep.input.documentationStep.passages.every(({ commitSha }) => commitSha === undefined));
    await invalid(behaviorStep, evidenceFor(basePassage), 1, 3);
  });
});
