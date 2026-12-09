import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ArchitectureDocument, MAX_ARCHITECTURE_BLOCK_LENGTH, MAX_ARCHITECTURE_DIAGRAMS } from "@project-memory/contracts/architecture";
import { CodeSymbolRef, DocumentRevision } from "@project-memory/contracts/knowledge";
import { App } from "../src/bootstrap/App.ts";
import { createPool } from "../src/db/Pool.ts";

const database = process.env.R31_ARCHITECTURE_TEST_DATABASE_URL;
const origin = "https://app.example.invalid";
const issuer = "https://issuer.example.invalid";
const write = { kind: "architecture", origin: "manual", state: { role: "fact", verification: "unverified" }, sources: [] };
const missingProject = { status: 404, body: { error: "Project not found" } };
const missingDocument = { status: 404, body: { error: "Document not found" } };
const fence = (language: string, value: string) => `\`\`\`${language}\n${value}\n\`\`\``;
const map = (nodes: unknown[]) => fence("architecture-map", JSON.stringify({ version: 1, nodes }));

test("R3.1 resolves diagram snapshots and allowed targets over HTTP on PostgreSQL", {
  skip: database ? false : "Set R31_ARCHITECTURE_TEST_DATABASE_URL to an isolated PostgreSQL 19 test database",
}, async (t) => {
  assert.ok(database);
  const schema = `architecture_test_${randomBytes(8).toString("hex")}`;
  const url = new URL(database);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPool(url.href);
  let app: Awaited<ReturnType<typeof App.build>> | undefined;
  t.after(async () => {
    try {
      await app?.close();
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await pool.query(`CREATE SCHEMA ${schema}`);
  app = await App.build({ databaseUrl: url.href,
    repositoryFixtureFile: fileURLToPath(new URL("../../../tools/r1-docker/repositories.json", import.meta.url)),
    identity: { issuer, appOrigin: origin, clientId: "architecture", clientSecret: "architecture" } });
  const endpoint = await app.listen({ host: "127.0.0.1", port: 0 });

  async function project(name: string) {
    const { rows: [row] } = await pool.query<{ id: string }>(`
      INSERT INTO projects
        (name, description, status, repository_provider, repository_id, repository_name, repository_url, default_branch)
      VALUES ($1, '', 'active', 'github', $2, $1, 'https://example.invalid/repository', 'main') RETURNING id
    `, [name, randomUUID()]);
    return row.id;
  }

  async function session(subject: string, projectId?: string, role?: "reader" | "maintainer") {
    const userId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(token).digest();
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, $3)", [userId, issuer, subject]);
    await pool.query(`INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')`,
      [hash, userId]);
    if (projectId && role) await pool.query("INSERT INTO project_memberships VALUES ($1, $2, $3)", [projectId, userId, role]);
    return { userId, cookie: `__Host-project_memory_session=${token}` };
  }

  const projectId = await project("Architecture");
  const otherProjectId = await project("Private target");
  const maintainer = await session("maintainer", projectId, "maintainer");
  const reader = await session("reader", projectId, "reader");
  const otherMaintainer = await session("other-maintainer", otherProjectId, "maintainer");
  const admin = await session("admin");
  await pool.query("INSERT INTO app_platform_admin (issuer, subject) VALUES ($1, 'admin')", [issuer]);

  async function request(path: string, actor?: typeof reader, method = "GET", body?: unknown) {
    const headers: Record<string, string> = { Origin: origin };
    if (actor) headers.Cookie = actor.cookie;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${endpoint}${path}`, { method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    if (path.includes("/architecture")) assert.equal(response.headers.get("Cache-Control"), "no-store");
    return { status: response.status, body: response.status === 204 ? undefined : await response.json() };
  }

  const projects = "/api/v1/projects";
  const document = (projectId: string, key: string) => `${projects}/${projectId}/documents/${encodeURIComponent(key)}`;
  const chartKey = "architecture/backend";
  const chart = document(projectId, chartKey);
  const route = `${chart}/architecture`;
  const detail = document(projectId, "overview");
  const external = document(otherProjectId, "private/interface");
  const explicit = (url: string, id: string) => `${url}?revisionId=${id}`;

  async function publish(path: string, markdown: string, expectedRevisionId: string | null = null,
    actor = maintainer, codeSymbols: CodeSymbolRef[] = []) {
    const result = await request(path, actor, "PUT", { ...write, expectedRevisionId, markdown, codeSymbols });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return DocumentRevision.parse(result.body.revision);
  }

  async function read(path: string, actor = reader) {
    const result = await request(path, actor);
    assert.equal(result.status, 200);
    return ArchitectureDocument.parse(result.body);
  }

  const earlier = await publish(detail, "# Первая редакция");
  const current = await publish(detail, "# Обзор\n\n> ```mermaid\n> flowchart TD\n> nested-->only\n> ```", earlier.id);
  const privateTarget = await publish(external, "# Закрытая цель", null, otherMaintainer);
  const proposal = await request(`${detail}/proposals`, maintainer, "POST", {
    ...write, expectedRevisionId: current.id, markdown: "# Предложение", codeSymbols: [],
  });
  assert.equal(proposal.status, 201);
  assert.deepEqual(await read(`${detail}/architecture`), { projectId, key: "overview", revisionId: current.id, diagrams: [], issues: [] });

  const source = { type: "repository", repository: { provider: "github", repositoryId: "unverified-repository" },
    commitSha: "a".repeat(40), path: "unverified/Reader.kt", lines: { start: 5, end: 9 } };
  const codeSymbols = [
    CodeSymbolRef.parse({ source, symbol: "ReaderActivity", verification: { status: "unverified" } }),
    CodeSymbolRef.parse({ source, symbol: "OpenFile", verification: { status: "stale", checkedAt: "2026-12-09T01:00:00.000Z" } }),
    CodeSymbolRef.parse({ source, symbol: "Lookup", verification: { status: "verified", checkedAt: "2026-12-09T01:00:00.000Z" } }),
    CodeSymbolRef.parse({ source, symbol: "Ambiguous", verification: { status: "unverified" } }),
    CodeSymbolRef.parse({ source, symbol: "Ambiguous", verification: { status: "unverified" } }),
  ];
  const flow = ["%% Сохранённый комментарий", "flowchart LR", '  reader["Читалка"] --> catalog["Каталог"]',
    '  click reader "https://example.invalid/unverified.kt"'].join("\n");
  const sequence = ["sequenceDiagram", "  participant reader as Читалка", "  participant catalog as Каталог",
    "  reader->>catalog: Открыть список"].join("\n");
  const originalMarkdown = ["# Два представления", fence("mermaid", flow), map([
    { id: "reader", title: "Читалка", description: "Редакция A", links: [
      { kind: "document", label: "Текущая цель", key: "overview" },
      { kind: "document", label: "Межпроектная цель", projectId: otherProjectId.toUpperCase(), key: "private/interface" },
      { kind: "document", label: "Историческая цель", key: "overview", revisionId: earlier.id.toUpperCase() },
      { kind: "document", label: "Предложение", key: "overview", revisionId: proposal.body.revision.id },
      { kind: "document", label: "Нет цели", key: "missing" },
      { kind: "source", label: "Сведения", symbol: "ReaderActivity" },
      { kind: "source", label: "Нет символа", symbol: "readeractivity" },
      { kind: "source", label: "Неоднозначный символ", symbol: "Ambiguous" },
    ] },
    { id: "catalog", title: "Каталог", links: [
      { kind: "source", label: "Устаревшая запись", symbol: "OpenFile" },
      { kind: "source", label: "Проверенная запись", symbol: "Lookup" },
      { kind: "document", label: "Чужая редакция", key: "overview", revisionId: privateTarget.id },
    ] },
  ]), fence("mermaid", sequence), map([{ id: "reader", title: "Участник", links: [] }]), fence("mermaid", "flowchart TD\nX-->Y")].join("\n\n");
  const first = await publish(chart, originalMarkdown, null, maintainer, codeSymbols);

  assert.equal((await request(route)).status, 401);
  assert.deepEqual(await request(route, admin), missingProject);
  assert.deepEqual(await request(`${document(randomUUID(), chartKey)}/architecture`, reader), missingProject);
  assert.deepEqual(await request(`${external}/architecture?revisionId=garbage`, reader), missingProject);
  assert.deepEqual(await request(`${document(projectId, "missing")}/architecture`, reader), missingDocument);
  assert.deepEqual(await request(explicit(`${detail}/architecture`, proposal.body.revision.id), maintainer), missingDocument);
  assert.deepEqual(await request(explicit(route, privateTarget.id), maintainer), missingDocument);
  assert.equal((await request(explicit(route, "garbage"), reader)).status, 400);

  const snapshot = await read(route);
  assert.equal(snapshot.revisionId, first.id);
  assert.deepEqual(snapshot.issues, []);
  assert.deepEqual(snapshot.diagrams.map(({ id, type, source, mapStatus }) => ({ id, type, source, mapStatus })), [
    { id: "diagram-1", type: "flowchart", source: flow, mapStatus: "available" },
    { id: "diagram-2", type: "sequenceDiagram", source: sequence, mapStatus: "available" },
    { id: "diagram-3", type: "flowchart", source: "flowchart TD\nX-->Y", mapStatus: "missing" },
  ]);
  assert.deepEqual(snapshot.diagrams.map(({ line, column }) => ({ line, column })), originalMarkdown.split("\n")
    .flatMap((line, index) => line === "```mermaid" ? [{ line: index + 1, column: 1 }] : []));
  assert.deepEqual(snapshot.diagrams[0].nodes, [
    { id: "reader", title: "Читалка", description: "Редакция A", links: [
      { kind: "document", label: "Текущая цель", projectId, key: "overview", revisionId: current.id },
      { kind: "document", label: "Историческая цель", projectId, key: "overview", revisionId: earlier.id },
      { kind: "source", label: "Сведения", symbol: "ReaderActivity", verification: "unverified" },
    ] },
    { id: "catalog", title: "Каталог", links: [
      { kind: "source", label: "Устаревшая запись", symbol: "OpenFile", verification: "stale" },
      { kind: "source", label: "Проверенная запись", symbol: "Lookup", verification: "verified" },
    ] },
  ]);
  assert.deepEqual(snapshot.diagrams[1].nodes, [{ id: "reader", title: "Участник", links: [] }]);
  assert.deepEqual(snapshot.diagrams[2].nodes, []);

  const actorMembership = `${projects}/${otherProjectId}/members/${reader.userId}`;
  assert.equal((await request(actorMembership, otherMaintainer, "PUT", { role: "reader" })).status, 204);
  const crossProject = (await read(route)).diagrams[0].nodes[0].links[1];
  assert.deepEqual(crossProject, { kind: "document", label: "Межпроектная цель", projectId: otherProjectId,
    key: "private/interface", revisionId: privateTarget.id });
  assert.equal((await request(explicit(external, privateTarget.id), reader)).status, 200);
  assert.equal((await request(actorMembership, otherMaintainer, "DELETE")).status, 204);
  assert.deepEqual(await read(route), snapshot);
  assert.deepEqual(await request(explicit(external, privateTarget.id), reader), missingProject);

  const second = await publish(chart, [fence("mermaid", "flowchart TB\nreader-->next"),
    map([{ id: "reader", title: "Читалка B", links: [] }])].join("\n\n"), first.id);
  assert.equal((await read(route)).revisionId, second.id);
  assert.equal((await read(route)).diagrams[0].nodes[0].title, "Читалка B");
  assert.deepEqual(await read(explicit(route, first.id)), snapshot);
  assert.equal((await request(`${detail}/archive`, maintainer, "POST", { expectedRevisionId: current.id })).status, 201);
  assert.deepEqual((await read(explicit(route, first.id))).diagrams[0].nodes[0].links,
    snapshot.diagrams[0].nodes[0].links.slice(1));

  const invalid = document(projectId, "invalid-diagrams");
  const valid = fence("mermaid", "flowchart TD\nReader-->Catalog");
  const node = { id: "Reader", title: "Читалка", links: [] };
  await publish(invalid, [map([node]), fence("mermaid", "pie\n  title Other"),
    fence("mermaid", "flowchart LR\n" + "x".repeat(MAX_ARCHITECTURE_BLOCK_LENGTH)),
    fence("mermaid", "%%{init: {}}%%\nflowchart LR\nA-->B"),
    fence("mermaid", "---\nconfig: {}\n---\nflowchart LR\nA-->B"),
    valid, map([node, node]),
    valid, fence("architecture-map", "{bad json"),
    valid, fence("architecture-map", " ".repeat(MAX_ARCHITECTURE_BLOCK_LENGTH) + JSON.stringify({ version: 1, nodes: [] })),
    valid, map([{ ...node, links: [{ kind: "document", label: "Адрес", key: "overview", href: "https://example.invalid/raw" }] }]),
    valid, "Обычный абзац отделяет карту от схемы.", map([node]),
  ].join("\n\n"));
  const rejected = await read(`${invalid}/architecture`);
  assert.deepEqual(rejected.issues.map(({ code }) => code), ["orphan-map", "unsupported-diagram", "diagram-too-large",
    "invalid-diagram", "invalid-diagram", "invalid-map", "invalid-map", "invalid-map", "invalid-map", "orphan-map"]);
  assert.deepEqual(rejected.issues.map(({ line }) => line), rejected.issues.map(({ line }) => line).sort((a, b) => a - b));
  assert.deepEqual(rejected.diagrams.map(({ id, mapStatus }) => [id, mapStatus]), [
    ["diagram-5", "invalid"], ["diagram-6", "invalid"], ["diagram-7", "invalid"], ["diagram-8", "invalid"], ["diagram-9", "missing"],
  ]);
  assert.ok(rejected.diagrams.every(({ nodes }) => nodes.length === 0));

  const many = document(projectId, "many-diagrams");
  await publish(many, Array.from({ length: MAX_ARCHITECTURE_DIAGRAMS + 2 }, () => valid).join("\n\n"));
  const bounded = await read(`${many}/architecture`);
  assert.equal(bounded.diagrams.length, MAX_ARCHITECTURE_DIAGRAMS);
  assert.deepEqual(bounded.issues.map(({ code }) => code), ["diagram-limit"]);

  assert.equal((await request(`${chart}/archive`, maintainer, "POST", { expectedRevisionId: second.id })).status, 201);
  assert.deepEqual(await request(route, reader), missingDocument);
  assert.equal((await read(explicit(route, second.id))).revisionId, second.id);
  const sourceMembership = `${projects}/${projectId}/members/${reader.userId}`;
  assert.equal((await request(sourceMembership, maintainer, "DELETE")).status, 204);
  assert.deepEqual(await request(explicit(route, first.id), reader), missingProject);
});
