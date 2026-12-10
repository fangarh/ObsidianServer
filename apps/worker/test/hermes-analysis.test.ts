import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { CommitSha, DocumentKey, ProjectId, RevisionId } from "@project-memory/contracts/ids";
import { PromptVersionId } from "@project-memory/contracts/prompts";
import type { AnalysisInput, ResearchContext } from "@project-memory/contracts/repository-analysis";
import { createLoopbackTls } from "../../../tools/r0-identity/tls.ts";
import {
  HermesAnalysisAdapter, legacyRepositoryPrompt, repositoryBootstrapPrompt, repositoryRefreshPrompt,
} from "../src/analysis/HermesAnalysisAdapter.ts";
import {
  HermesClient, HermesError, hermesRepositoryProfile, hermesRepositoryResearchProfile,
} from "../src/analysis/HermesClient.ts";

const id = "b7af03d5-3400-4b1f-bcdc-aa00334aa4d2";
const completionId = "chatcmpl-fixture";
const commitSha = CommitSha.parse("a".repeat(40));
const baseSha = CommitSha.parse("b".repeat(40));
const otherSha = CommitSha.parse("c".repeat(40));
const target = { key: DocumentKey.parse("architecture.jobs"), kind: "architecture" as const,
  expectedRevisionId: RevisionId.parse(id), changedPaths: [], removedPaths: [] };
const otherTarget = { ...target, key: DocumentKey.parse("architecture.audit") };
const sourcePath = "src/entry.ts";
const storePath = "src/store.ts";
const testPath = "tests/handler.test.ts";

const input: AnalysisInput = {
  projectId: ProjectId.parse(id), commitSha, mode: "bootstrap", profileVersion: hermesRepositoryResearchProfile,
  files: [], targets: [target], research: { limited: false, comparisons: [], fragments: [
    { path: sourcePath, category: "source", startLine: 120, lines: ["  authorize(user);", "  return store.save(job);"] },
    { path: storePath, category: "source", startLine: 38, lines: ["  save(job) {", "    return db.jobs.insert(job);", "  }"] },
    { path: testPath, category: "test", startLine: 52, lines: ["  assert.equal(await db.jobs.count(), 0);"] },
  ] },
};

function fixture(reply: unknown) {
  const calls: { callId: string; system: string; user: string }[] = [];
  const receipts: string[] = [];
  const transport = new HermesClient(new URL("https://unused.invalid"), "fixture-key", "fixture-model");
  transport.complete = async (callId, system, user) => {
    calls.push({ callId, system, user });
    return { completionId, text: JSON.stringify(reply) };
  };
  const adapter = new HermesAnalysisAdapter(transport);
  return { calls, receipts, run: (source: AnalysisInput) => adapter.analyze(source, id, (value) => receipts.push(value)) };
}

function reference(path: string, start: number, end = start, side = "head") {
  return { path, side, start, end };
}

function candidate(key: string, ...evidence: ReturnType<typeof reference>[]) {
  return { key, sections: [{ heading: "Job registration", claims: [
    { kind: "observed", text: "The handler authorizes the caller and stores the job.", evidence },
  ] }], unknowns: ["The caller role definition is outside these fragments."] };
}

function invalidOutput(error: unknown) {
  return error instanceof HermesError && error.reason === "invalid_analysis_output" && error.completionId === completionId;
}

test("bootstrap connects the entry point, storage and verification with exact ranges", async () => {
  const reply = candidate(target.key, reference(sourcePath, 120, 121), reference(storePath, 38, 40));
  reply.sections.push({ heading: "Permission failure", claims: [{ kind: "tested", text: "The denied request leaves jobs empty.",
    evidence: [reference(sourcePath, 120, 121), reference(testPath, 52)] }] });
  const model = fixture({ candidates: [reply] });
  const result = await model.run(input);
  assert.equal(model.calls[0].callId, id);
  assert.equal(model.calls[0].system, repositoryBootstrapPrompt);
  assert.deepEqual(JSON.parse(model.calls[0].user).research, input.research);
  assert.deepEqual(model.receipts, [completionId]);
  assert.equal(result.commitSha, commitSha);
  assert.equal(result.profileVersion, hermesRepositoryResearchProfile);
  const [proposal] = result.candidates;
  assert.equal(proposal.key, target.key);
  assert.equal(proposal.kind, target.kind);
  assert.equal(proposal.expectedRevisionId, target.expectedRevisionId);
  assert.equal(proposal.purpose, "proposal");
  assert.deepEqual(proposal.evidence, [
    { path: sourcePath, start: 120, end: 121, quote: "  authorize(user);\n  return store.save(job);" },
    { path: storePath, start: 38, end: 40, quote: "  save(job) {\n    return db.jobs.insert(job);\n  }" },
    { path: testPath, start: 52, end: 52, quote: "  assert.equal(await db.jobs.count(), 0);" },
  ]);
  assert.match(proposal.markdown, /## Job registration[\s\S]*\(evidence 1, 2\)/u);
  assert.match(proposal.markdown, /## Permission failure[\s\S]*\*\*Tested\*\*[\s\S]*\(evidence 1, 3\)/u);
  assert.match(proposal.markdown, /## Coverage and open questions[\s\S]*caller role definition/u);
  assert.ok(proposal.markdown.includes(`\` ${sourcePath} \` · lines 120–121 · \`${commitSha}\``));
});

const refresh: AnalysisInput = {
  ...input, mode: "refresh", targets: [target, otherTarget], research: {
    fragments: [], limited: false, comparisons: [
      { key: target.key, baseSha, limited: true, changes: [
        { path: sourcePath, side: "base", line: 120, text: "  authorize(user);" },
        { path: sourcePath, side: "base", line: 121, text: "  return store.save(job);" },
        { path: sourcePath, side: "head", line: 123, text: "  return store.enqueue(job);" },
      ] },
      { key: otherTarget.key, baseSha: otherSha, limited: false, changes: [
        { path: sourcePath, side: "base", line: 120, text: "  guardAudit(user);" },
        { path: sourcePath, side: "base", line: 122, text: "  inspect(job);" },
      ] },
    ],
  },
};

test("refresh materializes base evidence from the target comparison and head evidence from the current commit", async () => {
  const model = fixture({ candidates: [candidate(target.key, reference(sourcePath, 120, 121, "base"), reference(sourcePath, 123))] });
  const [proposal] = (await model.run(refresh)).candidates;
  assert.equal(model.calls[0].system, repositoryRefreshPrompt);
  assert.deepEqual(proposal.evidence, [
    { path: sourcePath, start: 120, end: 121, commitSha: baseSha, quote: "  authorize(user);\n  return store.save(job);" },
    { path: sourcePath, start: 123, end: 123, quote: "  return store.enqueue(job);" },
  ]);
  assert.ok(proposal.markdown.includes(`\`${baseSha}\``));
  assert.ok(proposal.markdown.includes(`\`${commitSha}\``));
  assert.match(proposal.markdown, /previous revision comparison contains only some changed lines/u);
});

test("rejects fabricated paths, unavailable lines, and previous-side evidence from a different target", async () => {
  const cases = [
    { source: input, ref: reference("src/foreign.ts", 120) },
    { source: input, ref: reference(sourcePath, 119, 121) },
    { source: input, ref: reference(sourcePath, 120, 122) },
    { source: input, ref: reference(sourcePath, 120, 121, "base") },
    { source: refresh, ref: reference(sourcePath, 120, 122, "base") },
    { source: refresh, ref: reference(sourcePath, 120) },
    { source: input, ref: { ...reference(sourcePath, 120), quote: "model-authored quote" } },
  ];
  for (const { source, ref } of cases) {
    const model = fixture({ candidates: [candidate(target.key, ref)] });
    await assert.rejects(model.run(source), invalidOutput);
    assert.deepEqual(model.receipts, [completionId]);
  }
});

test("rejects conflicting text for one line and claims without evidence", async () => {
  const research = input.research!;
  const conflicting = { ...input, research: { ...research, fragments: [...research.fragments,
    { path: sourcePath, category: "source" as const, startLine: 120, lines: [" authorizeAdmin(user);"] },
  ] } };
  for (const [source, reply] of [[conflicting, candidate(target.key, reference(sourcePath, 120))],
    [input, candidate(target.key)]] as const) {
    const model = fixture({ candidates: [reply] });
    await assert.rejects(model.run(source), invalidOutput);
  }
});

test("uses available files on older claims and records missing comparison coverage", async () => {
  const source: AnalysisInput = { ...input, mode: "refresh", research: undefined,
    files: [{ path: sourcePath, category: "source", text: "one\r\n\r\nthree\r\n" }] };
  const model = fixture({ candidates: [candidate(target.key, reference(sourcePath, 1, 3))] });
  const [proposal] = (await model.run(source)).candidates;
  assert.deepEqual(proposal.evidence, [{ path: sourcePath, start: 1, end: 3, quote: "one\n\nthree" }]);
  assert.match(proposal.markdown, /A previous revision comparison was unavailable for this target/u);
  const context = JSON.parse(model.calls[0].user).research as ResearchContext;
  assert.deepEqual(context, { limited: true, comparisons: [], fragments: [
    { path: sourcePath, category: "source", startLine: 1, lines: ["one", "", "three"] },
  ] });
});

test("limits the transmitted snapshot and rejects references to omitted lines", async () => {
  const source: AnalysisInput = { ...input, research: { limited: false, comparisons: [], fragments:
    Array.from({ length: 60 }, (_, index) => ({
      path: `src/file-${index}.ts`, category: "source", startLine: 10, lines: Array(200).fill('"é\\'.repeat(50)),
    })) } };
  const model = fixture({ candidates: [candidate(target.key, reference("src/file-0.ts", 130))] });
  await assert.rejects(model.run(source), invalidOutput);
  const [{ system, user }] = model.calls;
  const context = JSON.parse(user).research as ResearchContext;
  assert.equal(context.limited, true);
  assert.ok(context.fragments.length > 1 && context.fragments.length < 60);
  assert.ok(Buffer.byteLength(JSON.stringify({ messages: [{ role: "system", content: system },
    { role: "user", content: user }] })) < 96_000);
});

test("renders model markup as text and leaves source markup inside a code block", async () => {
  const source: AnalysisInput = { ...input, research: { limited: false, comparisons: [], fragments: [
    { path: sourcePath, category: "source", startLine: 8, lines: ["```", "<img src=x>", "````"] },
  ] } };
  const reply = candidate(target.key, reference(sourcePath, 8, 10));
  reply.sections[0].heading = "[Fake heading](somewhere)";
  reply.sections[0].claims[0].text = "<img> ![preview](https://example.test/a) [[Link]] user@example.test";
  const model = fixture({ candidates: [reply] });
  const [proposal] = (await model.run(source)).candidates;
  assert.ok(proposal.markdown.includes("## \\[Fake heading\\]\\(somewhere\\)"));
  assert.ok(proposal.markdown.includes("\\<img\\> ` ![preview](https://example.test/a) ` \\[\\[Link\\]\\] ` user@example.test `"));
  assert.ok(proposal.markdown.includes("\n~~~\n```\n<img src=x>\n````\n~~~"));
});

test("keeps V1 wire format and selects a supplied prompt for either profile", async () => {
  const files: AnalysisInput["files"] = [{ path: sourcePath, category: "source", text: "\r\nregisterJob();\r\n" }];
  const previous = { ...input, profileVersion: hermesRepositoryProfile, files };
  const legacy = fixture({ candidates: [{ key: target.key, summary: "Registers jobs.", evidence: [{ path: sourcePath, line: 2 }] }] });
  const [proposal] = (await legacy.run(previous)).candidates;
  assert.equal(legacy.calls[0].system, legacyRepositoryPrompt);
  assert.deepEqual(JSON.parse(legacy.calls[0].user), { commitSha, mode: "bootstrap", targets: [
    { key: target.key, kind: target.kind, changedPaths: [], removedPaths: [] },
  ], files: [{ path: sourcePath, category: "source", lines: { 2: "registerJob();" } }] });
  assert.equal(proposal.markdown, "Registers jobs.\n\n# Repository evidence\n\n> registerJob();");
  assert.deepEqual(proposal.evidence, [{ path: sourcePath, start: 2, end: 2, quote: "registerJob();" }]);

  const prompt = { versionId: PromptVersionId.parse(id), text: "  Portal-selected prompt\n" };
  await legacy.run({ ...previous, prompt });
  assert.equal(legacy.calls[1].system, prompt.text);
  const research = fixture({ candidates: [candidate(target.key, reference(sourcePath, 120))] });
  await research.run({ ...input, prompt });
  assert.equal(research.calls[0].system, prompt.text);
});

const workflowTarget = { ...target, key: DocumentKey.parse("documentation/workflows"), kind: "documentation" as const };
const compact: AnalysisInput = {
  ...input, profileVersion: "hermes-documentation-workflows.v2", mode: "refresh", targets: [workflowTarget],
  prompt: { versionId: PromptVersionId.parse(id), text: "Use the pinned Documentation step prompt." },
  documentationStep: { title: "Job registration", goal: "change", limited: true, passages: [
    { path: sourcePath, startLine: 120, lines: ["  authorize(user);", "", "  return store.save(job);"], commitSha: baseSha },
    { path: sourcePath, startLine: 123, lines: ["  authorize(user);", "  return store.enqueue(job);"] },
  ] },
};

test("checkpointed Documentation sends compact phased passages through Hermes HTTPS and records the receipt", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "obsidian-documentation-adapter-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tls = createLoopbackTls(directory);
  const originalCAs = getCACertificates();
  const model = "hermes-fixture";
  const calls: { headers: IncomingHttpHeaders; body: string }[] = [];
  const server = createServer(tls.server, async (request, response) => {
    request.setEncoding("utf8");
    let body = "";
    for await (const chunk of request) body += chunk;
    calls.push({ headers: request.headers, body });
    response.writeHead(200, { "content-type": "application/json", "x-hermes-completed": "true", "x-hermes-session-id": id });
    const content = JSON.stringify({
      f: [["The job is queued instead of saved directly.", [1, 2]], ["The caller remains subject to authorization.", [2]]],
      g: ["Worker delivery is outside these passages.", "The queue configuration is unavailable."],
    });
    response.end(JSON.stringify({ id: completionId, object: "chat.completion", model,
      choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
    }));
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    setDefaultCACertificates(originalCAs);
    await new Promise<void>((complete) => {
      server.close(() => complete());
      server.closeAllConnections();
    });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  setDefaultCACertificates([...originalCAs, tls.ca]);
  const endpoint = new URL(`https://127.0.0.1:${address.port}/v1/chat/completions`);
  const adapter = new HermesAnalysisAdapter(new HermesClient(endpoint, "fixture-key", model));
  const receipts: string[] = [];
  const output = await adapter.analyze(compact, id, (value) => receipts.push(value));
  assert.deepEqual(receipts, [completionId]);
  assert.equal(calls.length, 1);
  const [{ headers, body }] = calls;
  assert.equal(headers["idempotency-key"], id);
  assert.equal(headers["x-hermes-session-id"], id);
  assert.deepEqual(JSON.parse(body), {
    model, stream: false, model_options: { reasoning_effort: "none" }, messages: [
      { role: "system", content: compact.prompt!.text },
      { role: "user", content: JSON.stringify({
        title: "Job registration", goal: "change", mode: "refresh", limited: true, passages: [
          [1, "before", "entry.ts", "  authorize(user);\n\n  return store.save(job);"],
          [2, "after", "entry.ts", "  authorize(user);\n  return store.enqueue(job);"],
        ],
      }) },
    ],
  });
  assert.ok(Buffer.byteLength(body) < 800);
  assert.equal(output.commitSha, commitSha);
  assert.equal(output.profileVersion, compact.profileVersion);
  assert.equal(output.candidates.length, 1);
  const [proposal] = output.candidates;
  assert.equal(proposal.key, workflowTarget.key);
  assert.equal(proposal.kind, workflowTarget.kind);
  assert.equal(proposal.expectedRevisionId, workflowTarget.expectedRevisionId);
  assert.equal(proposal.purpose, "proposal");
  assert.deepEqual(proposal.evidence, [
    { path: sourcePath, start: 120, end: 122, quote: "  authorize(user);\n\n  return store.save(job);", commitSha: baseSha },
    { path: sourcePath, start: 123, end: 124, quote: "  authorize(user);\n  return store.enqueue(job);" },
  ]);
  assert.match(proposal.markdown, /^- The job is queued/u);
  assert.ok(proposal.markdown.includes(`\` ${sourcePath} \` · lines 120–122 · \`${baseSha}\``));
  assert.doesNotMatch(proposal.markdown, /^#/mu);
});

test("checkpointed Documentation requires the pinned prompt, step and exact single target", async () => {
  const model = fixture({ f: [], g: ["Missing caller."] });
  for (const source of [
    { ...compact, prompt: undefined },
    { ...compact, prompt: { ...compact.prompt!, text: " " } },
    { ...compact, documentationStep: undefined },
    { ...compact, targets: [] },
    { ...compact, targets: [workflowTarget, workflowTarget] },
    { ...compact, targets: [target] },
    { ...compact, targets: [{ ...workflowTarget, kind: target.kind }] },
    { ...compact, profileVersion: "hermes-documentation-integrations.v2" },
  ]) {
    await assert.rejects(model.run(source), { reason: "invalid_analysis_output" });
  }
  assert.deepEqual(model.calls, []);
  assert.deepEqual(model.receipts, []);
});

test("checkpointed Documentation rejects dangling IDs and malformed or over-limit replies", async () => {
  for (const reply of [
    { f: [["Dangling citation.", [3]]], g: [] },
    { f: [["Positions start at one.", [0]]], g: [] },
    { f: [["No citation.", []]], g: ["Missing caller."] },
    { f: [["Too many citations.", [1, 2, 1]]], g: [] },
    { f: [["First.", [1]], ["Second.", [1]], ["Third.", [1]]], g: [] },
    { f: [["x".repeat(221), [1]]], g: [] },
    { f: [], g: ["One.", "Two.", "Three."] },
    { f: [], g: ["x".repeat(121)] },
    { f: [], g: [] },
    { f: [], g: ["Missing caller.\n## False heading"] },
    { f: [], g: ["Missing caller."], markdown: "unexpected" },
    { f: [["fact", [1, 2]]], g: [] },
    { f: [["The reviewer can return the task.", [1, 2]]], g: ["Gap."] },
    { f: [["«Факт.»", [1]]], g: [] },
    { f: [], g: ["..."] },
  ]) {
    const model = fixture(reply);
    await assert.rejects(model.run(compact), invalidOutput);
    assert.deepEqual(model.receipts, [completionId]);
  }
});

test("checkpointed Documentation bounds messages without truncating a cited passage", async () => {
  const retained = { path: "deep/another/provider.ts", startLine: 38, lines: ['const url = "é\\";', "connect(url);"] };
  const huge = { ...retained, path: "private/huge.ts", lines: ['"é\\'.repeat(500)] };
  const source: AnalysisInput = {
    ...compact, mode: "bootstrap", profileVersion: "hermes-documentation-integrations.v2",
    targets: [{ ...workflowTarget, key: DocumentKey.parse("documentation/integrations"), expectedRevisionId: null }],
    documentationStep: { title: "Service integrations", goal: "dependencies", limited: false,
      passages: [retained, huge, ...Array.from({ length: 10 }, (_, index) => ({ ...retained, path: `src/connection-${index}.ts` }))] },
  };
  const model = fixture({ f: [["<img> [[Fake link]]", [1, 3]]], g: ["[Unseen](https://example.test/)"] });
  const [proposal] = (await model.run(source)).candidates;
  const [{ user }] = model.calls;
  const context = JSON.parse(user);
  assert.equal(context.goal, "dependencies");
  assert.equal(context.limited, true);
  assert.equal(context.passages.length, 8);
  assert.deepEqual(context.passages[0], [1, "current", "provider.ts", retained.lines.join("\n")]);
  assert.deepEqual(context.passages[1], [3, "current", "connection-0.ts", retained.lines.join("\n")]);
  assert.doesNotMatch(user, /deep\/another|private|src\//u);
  assert.ok(Buffer.byteLength(JSON.stringify(user)) - 2 <= 3_200);
  assert.equal(proposal.key, source.targets[0].key);
  assert.equal(proposal.expectedRevisionId, null);
  assert.deepEqual(proposal.evidence, [retained.path, "src/connection-0.ts"].map((path) => ({
    path, start: 38, end: 39, quote: retained.lines.join("\n"),
  })));
  assert.ok(proposal.markdown.startsWith("- \\<img\\> \\[\\[Fake link\\]\\]"));
  assert.ok(proposal.markdown.includes("` [Unseen](https://example.test/) `"));
  assert.match(proposal.markdown, /Some repository passages were excluded/u);
  await assert.rejects(fixture({ f: [["An omitted passage.", [2]]], g: [] }).run(source), invalidOutput);
  await assert.rejects(fixture({ f: [["A passage beyond the limit.", [10]]], g: [] }).run(source), invalidOutput);
});

test("checkpointed Documentation can record a gap without evidence and preserves V1 research output", async () => {
  const model = fixture({ f: [], g: ["No handler source was supplied."] });
  const [proposal] = (await model.run({
    ...compact, documentationStep: { ...compact.documentationStep!, passages: [], limited: true },
  })).candidates;
  assert.deepEqual(proposal.evidence, []);
  assert.match(proposal.markdown, /\*\*Gap\*\* · No handler source was supplied/u);

  const research = fixture({ candidates: [candidate(workflowTarget.key, reference(sourcePath, 120))] });
  const [previous] = (await research.run({ ...input, profileVersion: "hermes-documentation-workflows.v1",
    targets: [workflowTarget], prompt: compact.prompt })).candidates;
  assert.deepEqual(JSON.parse(research.calls[0].user).research, input.research);
  assert.match(previous.markdown, /^# Сценарии и бизнес-правила/u);
});
