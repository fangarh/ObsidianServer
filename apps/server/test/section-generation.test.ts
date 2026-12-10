import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { HermesClient, hermesSectionProfile } from "../../worker/src/analysis/HermesClient.ts";
import { App } from "../src/bootstrap/App.ts";
import { migrate } from "../src/db/Migrations.ts";
import { createPool } from "../src/db/Pool.ts";
import { MarkdownParser } from "../src/documents/MarkdownParser.ts";
import { HermesSectionAnalyzer } from "../src/generation/HermesSectionAnalyzer.ts";
import { sectionAnalysisFixture } from "../src/generation/SectionGeneration.ts";
import type { SectionAnalysisInput } from "../src/generation/SectionGeneration.ts";

const database = process.env.R26_GENERATION_TEST_DATABASE_URL;
const playwright = process.env.R26_GENERATION_TEST_PLAYWRIGHT;
const origin = "https://generation.example.test";
const issuer = "https://identity.example.test";
const platform = "/api/v1/platform";
type Method = "GET" | "POST" | "PUT" | "DELETE";
type PromptRef = { promptId: string; versionId: string };
const prefix = "# Архитектура\r\n\r\nВведение.\r\n\r\n## Факты  \r\n\r\n";
const suffixIntro = "## Решения\r\n\r\n";
const suffixEnd = "## План\r\n\r\n* Утверждённый порядок\r\n";
const generation = "/section-generation";

test("R2.6 applies Markdown only within a top-level heading body", () => {
  const parser = new MarkdownParser();
  const base = prefix + "Старые факты.\r\n\r\n" + suffixIntro + "Вручную.\r\n\r\n" + suffixEnd;
  const replaced = parser.replaceSectionBody(base, "факты", "- Новые факты.");
  assert.ok(replaced);
  assert.equal(replaced.markdown, prefix + "- Новые факты.\r\n\r\n" + suffixIntro + "Вручную.\r\n\r\n" + suffixEnd);
  assert.deepEqual([...replaced.replacedHeadings], ["факты"]);
  assert.equal(parser.replaceSectionBody(base, "факты", "## Другой раздел\nТекст"), undefined);
  assert.equal(parser.replaceSectionBody(base, "факты", "```\nНезакрытый блок"), undefined);
  assert.equal(parser.replaceSectionBody(base, "факты", "<span>HTML</span>"), undefined);
  assert.equal(parser.replaceSectionBody("## Scope\n\n[ref]: /a\n\n## Next\n\n[ref]", "scope", "Text"), undefined);
  assert.equal(parser.replaceSectionBody("## Scope\n\nText\n\n## Next\n\n### Duplicate\n", "scope", "### Duplicate\n\nNew"), undefined);
  assert.equal(parser.replaceSectionBody("> ## Inside\n> Body", "inside", "New"), undefined);
  assert.equal(parser.replaceSectionBody("Scope\n=====\n\nOld\n", "scope", "New")?.markdown, "Scope\n=====\n\nNew\n\n");
});

test("R2.6 pins an authorized source snapshot and publishes one of two scoped proposals", {
  skip: database ? false : "Set R26_GENERATION_TEST_DATABASE_URL to an isolated local PostgreSQL database",
}, async (t) => {
  const schema = `r26_${randomBytes(8).toString("hex")}`;
  const databaseUrl = new URL(database!);
  databaseUrl.searchParams.set("options", `-csearch_path=${schema}`);
  const pool = createPool(databaseUrl.href);
  let app: FastifyInstance | undefined;
  t.after(async () => {
    try {
      await app?.close();
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await pool.query(`CREATE SCHEMA ${schema}`);
  await pool.query("CREATE TABLE schema_migrations (version bigint PRIMARY KEY, name text NOT NULL, checksum text NOT NULL)");
  const directory = new URL("../migrations/", import.meta.url);
  const names = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  for (const [index, name] of names.slice(0, 16).entries()) {
    const sql = await readFile(new URL(name, directory), "utf8");
    const checksum = createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
    await pool.query(sql);
    await pool.query("INSERT INTO schema_migrations VALUES ($1, $2, $3)", [index + 1, name, checksum]);
  }

  async function project(name: string) {
    const { rows: [{ id }] } = await pool.query<{ id: string }>(`
      INSERT INTO projects (name, description, status, repository_provider, repository_id, repository_name, repository_url, default_branch)
      VALUES ($1, '', 'active', 'github', $2, $1, 'https://example.test/repo', 'main') RETURNING id
    `, [name, randomUUID()]);
    return { id, path: `/api/v1/projects/${id}` };
  }

  async function session(subject: string, projectId?: string, role = "maintainer") {
    const userId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, $3)", [userId, issuer, subject]);
    await pool.query("INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')",
      [createHash("sha256").update(token).digest(), userId]);
    if (projectId) await pool.query("INSERT INTO project_memberships VALUES ($1, $2, $3)", [projectId, userId, role]);
    return token;
  }

  const local = await project("Проверка генерации");
  const foreign = await project("Закрытая память");
  const admin = await session("admin");
  await pool.query("INSERT INTO app_platform_admin (issuer, subject) VALUES ($1, 'admin')", [issuer]);
  const owner = await session("owner", local.id);
  const reader = await session("reader", local.id, "reader");
  const outsider = await session("outsider", foreign.id);
  const priorSections = (await pool.query("SELECT * FROM project_sections ORDER BY project_id, position")).rows;
  assert.equal(names[16], "017-section-generation.sql");
  assert.deepEqual(await migrate(pool), names.slice(16));
  assert.deepEqual((await pool.query("SELECT * FROM project_sections ORDER BY project_id, position")).rows, priorSections);
  assert.deepEqual(await migrate(pool), []);

  const analyzed = new Map<string, SectionAnalysisInput>();
  const gates = new Map<string, { started: () => void; proceed: Promise<void> }>();
  const outputs = new Map<string, unknown>();
  const config = {
    databaseUrl: databaseUrl.href,
    identity: { issuer, appOrigin: origin, clientId: "generation-test", clientSecret: "generation-test" },
    repositoryFixtureFile: fileURLToPath(new URL("../../../tools/r1-docker/repositories.json", import.meta.url)),
  };
  app = await App.build(config, false, {
    ...sectionAnalysisFixture,
    async analyze(input) {
      const { runId } = input.provenance;
      analyzed.set(runId, input);
      const gate = gates.get(runId);
      if (gate) {
        gate.started();
        await gate.proceed;
      }
      return outputs.get(runId) ?? sectionAnalysisFixture.analyze(input);
    },
  });

  async function expect(status: number, url: string, token?: string, method: Method = "GET", payload?: unknown, requestOrigin = origin) {
    const response = await app!.inject({ url, method, headers: {
      origin: requestOrigin, ...(token && { cookie: `__Host-project_memory_session=${token}` }),
      ...(payload !== undefined && { "content-type": "application/json" }),
    }, payload: payload === undefined ? undefined : JSON.stringify(payload) });
    assert.equal(response.statusCode, status, `${method} ${url} returned ${response.body}`);
    assert.equal(response.headers["cache-control"], "no-store");
    return status === 204 ? undefined : response.json();
  }

  async function createPrompt(path: string, token: string, kind: string, title: string, text: string): Promise<PromptRef> {
    const { id, versionId } = await expect(201, `${path}/prompts`, token, "POST", { kind, title, text });
    return { promptId: id, versionId };
  }
  const sys = await createPrompt(platform, admin, "system", "Правила платформы", "Точный текст системы v1");
  const sysV2: PromptRef = { promptId: sys.promptId, versionId: (await expect(201, `${platform}/prompts/${sys.promptId}/versions`,
    admin, "POST", { expectedVersion: 1, text: "Точный текст системы v2" })).versionId };
  const user = await createPrompt(local.path, owner, "user", "Правила проекта", "Точный текст пользователя");
  const other = await createPrompt(foreign.path, outsider, "system", "Закрытый промпт", "Текст вне проекта");
  const activate = (expectedVersion: number, { versionId }: PromptRef) => expect(204, `${platform}/prompts/${sys.promptId}/active`,
    admin, "PUT", { expectedVersion, versionId });
  const assign = (ref: PromptRef, method: "PUT" | "DELETE" = "PUT") => expect(204,
    `${platform}/prompts/${ref.promptId}/versions/${ref.versionId}/projects/${local.id}`, admin, method);
  await activate(2, sys);

  const path = local.path + generation;
  const settings = () => expect(200, path, owner);
  const bindingId = async () => (await settings()).sections.find(({ key }: { key: string }) => key === "architecture").binding?.id ?? null;
  const bindingPath = `${path}/bindings/architecture`;
  const templatePath = platform + generation + "/bindings/architecture";
  await expect(401, platform + generation);
  await expect(403, templatePath, owner, "PUT", { expectedBindingId: null, binding: { system: sys, user: null } });
  await expect(204, templatePath, admin, "PUT", { expectedBindingId: null, binding: { system: sys, user: null } });
  await expect(409, templatePath, admin, "PUT", { expectedBindingId: null, binding: { system: sysV2, user: null } });
  const findSection = (s: { sections: { key: string; template: unknown }[] }) => s.sections.find(({ key }) => key === "architecture");
  assert.equal(findSection(await settings())?.template, null);
  await assign(sys);
  await assign(sysV2);
  assert.deepEqual(findSection(await settings())?.template, { system: sys, user: null });

  const doc = `${local.path}/documents/${encodeURIComponent("architecture/concept")}`;
  const source = `${local.path}/documents/${encodeURIComponent("readme/input")}`;
  const originalSources = [{ type: "vault", path: "approved/architecture.md" }];
  const originalSymbols = [{
    symbol: "ExistingSymbol",
    source: { type: "repository", repository: { provider: "github", repositoryId: "test-repo" },
      commitSha: "a".repeat(40), path: "src/Existing.ts", lines: { start: 5, end: 9 } },
    verification: { status: "verified", checkedAt: "2026-12-09T12:00:00Z" },
  }];
  const write = (markdown: string, kind: string, published: string | null = null) => ({
    expectedRevisionId: published, kind, origin: "manual", state: { role: "fact", verification: "unverified" },
    markdown, sources: originalSources, codeSymbols: originalSymbols,
  });
  const text = prefix + "Старые факты.\r\n\r\n" + suffixIntro + "Старое решение.\r\n\r\n" + suffixEnd;
  const baseline = (await expect(201, doc, owner, "PUT", write(text, "architecture"))).revision.id;
  const sourceText = "# Источник\n\nПроверенные входные данные.\n";
  const sourceRevision = (await expect(201, source, owner, "PUT", write(sourceText, "requirements"))).revision.id;
  const sourceProposed = (await expect(201, `${source}/proposals`, owner, "POST", write("Черновик", "requirements", sourceRevision))).revision.id;
  const privateDoc = `${foreign.path}/documents/${encodeURIComponent("private/input")}`;
  const privateRevision = (await expect(201, privateDoc, outsider, "PUT", write("Private", "requirements"))).revision.id;

  const target = { documentKey: "architecture/concept", headingId: "решения" };
  const bind = (status: number, id: string | null, system: PromptRef, target: { documentKey: string; headingId: string }, token = owner) =>
    expect(status, bindingPath, token, "PUT", { expectedBindingId: id, binding: { system, user, target } });
  await bind(403, null, sys, target, reader);
  await bind(404, null, other, target);
  await bind(404, null, user, target);
  await bind(404, null, sys, { ...target, documentKey: "readme/input" });
  await bind(422, null, sys, { ...target, headingId: "missing" });
  await bind(204, null, sys, target);
  const firstBindingId = await bindingId();
  const createRun = (system: PromptRef, expectedRevisionId: string, bindingId: string, headingId = "факты") => ({
    runId: randomUUID(), projectId: local.id, sectionKey: "architecture", documentKey: target.documentKey,
    headingId, system, user, bindingId, expectedRevisionId, profileVersion: sectionAnalysisFixture.profileVersion,
    sources: [{ key: "readme/input", revisionId: sourceRevision }],
  });
  const run = (status: number, input: ReturnType<typeof createRun>, token = owner, requestOrigin = origin) =>
    expect(status, `${path}/runs`, token, "POST", input, requestOrigin);
  const publish = (status: number, input: ReturnType<typeof createRun>, token = owner, expected = input.expectedRevisionId) =>
    expect(status, `${path}/runs/${input.runId}/publish`, token, "POST", { expectedRevisionId: expected });
  const old = createRun(sys, baseline, firstBindingId, "решения");
  await run(403, old, reader);
  await run(404, old, admin);
  await run(403, old, owner, "https://other.example.test");
  await run(409, { ...old, headingId: "факты" });
  await run(422, { ...old, profileVersion: "custom/v99" });
  await run(422, { ...old, sources: [{ key: target.documentKey, revisionId: baseline }] });
  await run(404, { ...old, sources: [{ key: "private/input", revisionId: privateRevision }] });
  await run(404, { ...old, sources: [{ key: "readme/input", revisionId: sourceProposed }] });
  assert.equal(analyzed.size, 0);

  outputs.set(old.runId, { markdown: "Решение с сохранённым происхождением." });
  const initial = await run(201, old);
  const priorPublication = await publish(201, old);
  assert.ok(initial.proposalRevisionId);
  const base = await expect(200, doc, reader);
  assert.equal(base.id, priorPublication.revisionId);
  assert.deepEqual(base.generationProvenance, [initial.provenance]);

  await bind(204, firstBindingId, sys, { ...target, headingId: "факты" });
  const v1BindingId = await bindingId();
  const one = createRun(sys, base.id, v1BindingId);
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  gates.set(one.runId, { started: started.resolve, proceed: proceed.promise });
  outputs.set(one.runId, { markdown: "Факты, подготовленные с версией 1." });
  const inflight = run(201, one);
  try {
    await started.promise;
    assert.equal((await expect(200, `${path}/runs/${one.runId}`, owner)).status, "running");
    assert.equal((await run(200, one)).status, "running");
    await activate(3, sysV2);
    assert.equal(await bindingId(), v1BindingId);
    assert.deepEqual(findSection(await settings())?.template, { system: sys, user: null });
    await bind(204, v1BindingId, sysV2, { ...target, headingId: "факты" });
  } finally {
    proceed.resolve();
  }
  const result1 = await inflight;
  assert.equal(analyzed.get(one.runId)?.system, "Точный текст системы v1");
  assert.equal(analyzed.get(one.runId)?.user, "Точный текст пользователя");
  assert.equal(analyzed.get(one.runId)?.sources[0]?.markdown, sourceText);
  assert.equal(analyzed.get(one.runId)?.targetMarkdown?.includes("Решение"), false);
  assert.deepEqual(result1.provenance.system, sys);
  assert.equal(result1.provenance.sources[0].markdownSha256, createHash("sha256").update(sourceText).digest("hex"));
  assert.deepEqual(await run(200, one), result1);

  const two = createRun(sysV2, base.id, await bindingId());
  const result2 = await run(201, two);
  assert.notEqual(result1.proposalRevisionId, result2.proposalRevisionId);
  assert.deepEqual(result2.provenance.system, sysV2);
  const proposal = await expect(200, `${doc}?revisionId=${result2.proposalRevisionId}`, owner);
  assert.equal(result2.proposalHref, `${doc}?revisionId=${result2.proposalRevisionId}`);
  assert.deepEqual(await expect(200, result2.proposalHref, owner), proposal);
  assert.equal(proposal.previousRevisionId, base.id);
  assert.deepEqual(proposal.sources, originalSources);
  assert.deepEqual(proposal.codeSymbols, originalSymbols);
  assert.deepEqual(proposal.generationProvenance, [initial.provenance, result2.provenance]);
  assert.equal(proposal.markdown, prefix + "Проверочный результат генерации раздела.\r\n\r\n" +
    suffixIntro + "Решение с сохранённым происхождением.\r\n\r\n" + suffixEnd);
  await expect(404, `${doc}?revisionId=${result2.proposalRevisionId}`, reader);
  assert.equal((await expect(200, doc, owner)).id, base.id);

  const invalid = { ...two, runId: randomUUID() };
  outputs.set(invalid.runId, { markdown: "## За пределами цели\n\nТекст" });
  const failure = await run(422, invalid);
  assert.equal(failure.error, "invalid_analysis_output");
  assert.equal(failure.proposalRevisionId, null);
  const unexpected = { ...two, runId: randomUUID() };
  outputs.set(unexpected.runId, { markdown: "Текст", documentKey: "private/input" });
  assert.equal((await run(422, unexpected)).error, "invalid_analysis_output");

  await publish(403, one, reader);
  await publish(409, one, owner, baseline);
  const race = await Promise.all([one, two].map(async (input) => {
    const response = await app!.inject({ method: "POST", url: `${path}/runs/${input.runId}/publish`,
      headers: { origin, cookie: `__Host-project_memory_session=${owner}` }, payload: { expectedRevisionId: base.id } });
    return { input, status: response.statusCode, body: response.json() };
  }));
  assert.deepEqual(race.map(({ status }) => status).sort(), [201, 409]);
  const success = race.find(({ status }) => status === 201)!;
  const conflict = race.find(({ status }) => status === 409)!;
  assert.equal(conflict.body.currentRevisionId, success.body.revisionId);
  assert.equal((await publish(200, success.input)).revisionId, success.body.revisionId);
  const current = await expect(200, doc, reader);
  assert.equal(current.id, success.body.revisionId);
  assert.deepEqual(current.generationProvenance[0], initial.provenance);
  assert.deepEqual(current.codeSymbols, originalSymbols);
  assert.ok(current.markdown.endsWith(suffixIntro + "Решение с сохранённым происхождением.\r\n\r\n" + suffixEnd));
  assert.equal((await expect(200, `${doc}/history`, owner)).filter(({ status }: { status: string }) => status === "proposed").length, 3);

  const expired = createRun(sysV2, current.id, await bindingId());
  const expiredStarted = Promise.withResolvers<void>();
  const expiredProceed = Promise.withResolvers<void>();
  gates.set(expired.runId, { started: expiredStarted.resolve, proceed: expiredProceed.promise });
  const late = run(422, expired);
  try {
    await expiredStarted.promise;
    await pool.query("UPDATE section_generation_runs SET deadline_at = statement_timestamp() WHERE project_id = $1 AND id = $2",
      [local.id, expired.runId]);
    assert.equal((await expect(200, `${path}/runs/${expired.runId}`, owner)).status, "failed");
  } finally {
    expiredProceed.resolve();
  }
  assert.equal((await late).error, "analysis_timeout");
  assert.equal((await expect(200, `${doc}/history`, owner)).filter(({ status }: { status: string }) => status === "proposed").length, 3);

  await t.test("Edge uses platform and project settings, then publishes one preview and displays the conflict", {
    skip: playwright ? false : "Build apps/web and set R26_GENERATION_TEST_PLAYWRIGHT to playwright-core/index.mjs",
  }, async () => {
    const url = new URL("../../web/test/section-generation.browser.mjs", import.meta.url);
    const { checkSectionGeneration } = await import(url.href);
    await checkSectionGeneration({ app, playwright, origin, projectId: local.id, admin, owner, sysV2, user });
  });

  const after = await expect(200, doc, owner);
  const revoked = createRun(sysV2, after.id, await bindingId());
  const revokedStarted = Promise.withResolvers<void>();
  const revokedProceed = Promise.withResolvers<void>();
  gates.set(revoked.runId, { started: revokedStarted.resolve, proceed: revokedProceed.promise });
  const denied = run(404, revoked);
  try {
    await revokedStarted.promise;
    await assign(sysV2, "DELETE");
  } finally {
    revokedProceed.resolve();
  }
  await denied;
  assert.equal((await expect(200, `${path}/runs/${revoked.runId}`, owner)).status, "failed");
  await run(404, createRun(sysV2, after.id, await bindingId()));
  assert.equal((await expect(200, doc, reader)).id, after.id);

  await t.test("Hermes previews retain their generation rules across activation and retries", async () => {
    await assign(sysV2);
    await app!.close();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: { callId: string; system: string; context: string }[] = [];
    class FixtureHermes extends HermesClient {
      override async complete(callId: string, system: string, context: string) {
        calls.push({ callId, system, context });
        if (calls.length === 1) {
          entered.resolve();
          await release.promise;
        }
        return { completionId: "chatcmpl-section-rules-fixture", text: JSON.stringify({ markdown: "Результат Hermes." }) };
      }
    }
    const client = new FixtureHermes(new URL("https://unused.example.test"), "fixture", "qwen-fixture");
    app = await App.build(config, false, new HermesSectionAnalyzer(client));
    const prompt = (await expect(200, `${platform}/prompts`, admin))
      .find(({ purpose }: { purpose: string }) => purpose === "section-generation");
    const promptPath = `${platform}/prompts/${prompt.id}`;
    const initialPrompt = await expect(200, `${promptPath}/versions/${prompt.activeVersionId}`, admin);
    const latestBindingId = await bindingId();
    const first = { ...createRun(sysV2, after.id, latestBindingId), profileVersion: hermesSectionProfile };
    const second = { ...first, runId: randomUUID() };
    const editedText = "Updated output rules for the section fixture.";
    let updatedVersionId: string;
    try {
      const firstReceipt = await run(202, first);
      assert.equal(firstReceipt.provenance.modelPromptVersionId, initialPrompt.id);
      await entered.promise;
      updatedVersionId = (await expect(201, `${promptPath}/versions`, admin, "POST",
        { expectedVersion: prompt.stateVersion, text: editedText })).versionId;
      await expect(204, `${promptPath}/active`, admin, "PUT",
        { expectedVersion: prompt.stateVersion + 1, versionId: updatedVersionId });
      assert.deepEqual(await run(200, first), firstReceipt);
      const secondReceipt = await run(202, second);
      assert.equal(secondReceipt.provenance.modelPromptVersionId, updatedVersionId);
      assert.equal(secondReceipt.provenance.modelPrompt, undefined);
    } finally {
      release.resolve();
    }
    await app.close();
    assert.deepEqual(calls.map(({ system }) => system), [
      initialPrompt.text + "\n\nТочный текст системы v2",
      editedText + "\n\nТочный текст системы v2",
    ]);
    assert.deepEqual(calls.map(({ context }) => JSON.parse(context).userInstruction),
      ["Точный текст пользователя", "Точный текст пользователя"]);
    app = await App.build(config);
    const firstResult = await run(200, first);
    const secondResult = await run(200, second);
    assert.equal(firstResult.status, "proposed");
    assert.equal(secondResult.status, "proposed");
    assert.equal(firstResult.provenance.modelPromptVersionId, initialPrompt.id);
    assert.equal(secondResult.provenance.modelPromptVersionId, updatedVersionId);
    assert.ok(!JSON.stringify(secondResult).includes(editedText));
    const preview = await expect(200, secondResult.proposalHref, owner);
    assert.equal(preview.generationProvenance.at(-1).modelPromptVersionId, updatedVersionId);
  });
});
