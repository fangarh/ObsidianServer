import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { DocumentCommentThread, DocumentRevision, RevisionId } from "@project-memory/contracts/knowledge";
import { VaultImportReview } from "@project-memory/contracts/vault-import";
import { createLoopbackTls } from "../../../tools/r0-identity/tls.ts";
import { App } from "../src/bootstrap/App.ts";
import { createPool } from "../src/db/Pool.ts";

const database = process.env.R41_MCP_TEST_DATABASE_URL;

function sdkError(result: Awaited<ReturnType<Client["callTool"]>>) {
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  assert.equal(result.content.length, 1);
  const item = result.content[0];
  assert.equal(item.type, "text");
  return JSON.parse(item.text).error;
}

test("MCP grants, document writes and vault import against HTTPS and PostgreSQL", {
  skip: database ? false : "Set R41_MCP_TEST_DATABASE_URL to an isolated local PostgreSQL database",
}, async (t) => {
  assert.ok(database);
  const schema = `mcp_test_${randomBytes(8).toString("hex")}`;
  const databaseUrl = new URL(database);
  databaseUrl.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPool(databaseUrl.href);
  const directory = await mkdtemp(join(tmpdir(), "project-memory-mcp-access-"));
  const previousCa = getCACertificates("default");
  let app: Awaited<ReturnType<typeof App.build>> | undefined;
  t.after(async () => {
    setDefaultCACertificates(previousCa);
    await app?.close();
    try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await pool.end(); }
    await rm(directory, { recursive: true, force: true });
  });
  await pool.query(`CREATE SCHEMA ${schema}`);

  const tls = createLoopbackTls(directory);
  setDefaultCACertificates([...previousCa, tls.ca]);
  const gatewayAddress = "127.0.0.2";
  const mcpTraffic: Array<{ protocol: string | undefined; session: boolean }> = [];
  const playwright = process.env.R42_MCP_TEST_PLAYWRIGHT;
  const webDist = new URL("../../../apps/web/dist/", import.meta.url);
  let backend: URL;
  let origin: URL;
  let memoryFault: "offline" | "document_propose" | "document_publish" | undefined;
  let beforeProposalReplay: (() => Promise<void>) | undefined;
  const gateway = createServer(tls.server, (incoming, outgoing) => {
    if (incoming.headersDistinct.host?.length !== 1 || incoming.headers.host !== origin.host) {
      outgoing.writeHead(403, { "Cache-Control": "no-store" }).end();
      return;
    }
    const fault = incoming.url === "/mcp" ? memoryFault : undefined;
    if (fault === "offline") {
      incoming.resume();
      outgoing.writeHead(503).end();
      return;
    }
    if (playwright && incoming.method === "GET") {
      const { pathname } = new URL(incoming.url ?? "/", origin);
      const asset = /^\/assets\/([\w-]+\.(js|css))$/.exec(pathname);
      if (asset || /^\/projects\/[a-f0-9-]+$/.test(pathname)) {
        const contentType = asset ? (asset[2] === "js" ? "text/javascript" : "text/css") : "text/html";
        const file = new URL(asset ? `assets/${asset[1]}` : "index.html", webDist);
        void readFile(file).then(
          (data) => outgoing.writeHead(200, { "Content-Type": contentType }).end(data),
          () => outgoing.writeHead(404).end(),
        );
        return;
      }
    }
    const headers = { ...incoming.headers };
    for (const name of Object.keys(headers)) {
      if (name === "forwarded" || name.startsWith("x-forwarded-")) delete headers[name];
    }
    function forward(body?: Buffer, tool?: string) {
      const upstream = httpRequest(backend, {
        localAddress: gatewayAddress, method: incoming.method, path: incoming.url,
        headers: { ...headers, "x-forwarded-host": origin.host, "x-forwarded-proto": "https" },
      }, (response) => {
        if (incoming.url === "/mcp") mcpTraffic.push({
          protocol: incoming.headersDistinct["mcp-protocol-version"]?.[0],
          session: response.headers["mcp-session-id"] !== undefined,
        });
        if (fault && tool === fault && response.statusCode === 200) {
          response.once("end", () => { memoryFault = undefined; outgoing.destroy(); });
          response.resume();
          return;
        }
        outgoing.writeHead(response.statusCode!, response.headers);
        response.pipe(outgoing);
      });
      upstream.on("error", () => outgoing.writeHead(502).end());
      if (body) upstream.end(body);
      else incoming.pipe(upstream);
    }
    async function intercept() {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const request = body.length ? JSON.parse(body.toString("utf8")) : undefined;
      const tool = request?.method === "tools/call" ? request.params.name : undefined;
      if (tool === "document_propose" && beforeProposalReplay) {
        const runBeforeReplay = beforeProposalReplay;
        beforeProposalReplay = undefined;
        await runBeforeReplay();
      }
      forward(body, tool);
    }
    if (incoming.url === "/mcp" && incoming.method === "POST" && (fault || beforeProposalReplay)) {
      void intercept().catch((error: unknown) => outgoing.destroy(error instanceof Error ? error : undefined));
    } else forward();
  });
  t.after(() => new Promise<void>((resolve, reject) => gateway.close((error) => error ? reject(error) : resolve())));
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  origin = new URL(`https://127.0.0.1:${(gateway.address() as AddressInfo).port}`);
  const issuer = "https://identity.example.invalid";
  const config = { databaseUrl: databaseUrl.href,
    identity: { issuer, appOrigin: origin.origin, clientId: "mcp-integration", clientSecret: "unused-test-secret" },
    repositoryFixtureFile: fileURLToPath(new URL("../../../tools/r1-docker/repositories.json", import.meta.url)) };
  const migrationDirectory = new URL("../migrations/", import.meta.url);
  const baseline = (await readdir(migrationDirectory)).filter((name) => /^0(?:0[1-9]|1[012])-.*\.sql$/.test(name)).sort();
  assert.equal(baseline.length, 12);
  await pool.query("CREATE TABLE schema_migrations (version bigint PRIMARY KEY, name text NOT NULL, checksum text NOT NULL)");
  for (const [index, name] of baseline.entries()) {
    const sql = await readFile(new URL(name, migrationDirectory), "utf8");
    const checksum = createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
    await pool.query(sql);
    await pool.query("INSERT INTO schema_migrations VALUES ($1, $2, $3)", [index + 1, name, checksum]);
  }
  const visible = await createProject("Visible fixture");
  const legacyToken = `pmr_${randomBytes(32).toString("base64url")}`;
  const legacyGrantId = randomUUID();
  await pool.query(`
    INSERT INTO mcp_service_grants (id, project_id, action, label, token_hash, issued_by_user_id, issued_at, expires_at)
    VALUES ($1, $2, 'read', 'Legacy reader', $3, $4, now(), now() + interval '10 minutes')
  `, [legacyGrantId, visible.id, createHash("sha256").update(legacyToken).digest(), visible.userId]);
  const defaultApp = await App.build(config);
  try {
    assert.equal((await defaultApp.inject({ method: "POST", url: "/mcp" })).statusCode, 404);
    assert.equal((await defaultApp.inject({ method: "GET", url: `/api/v1/projects/${randomUUID()}/service-grants` })).statusCode, 401);
  } finally {
    await defaultApp.close();
  }
  app = await App.build({ ...config, mcpTrustedProxyAddress: gatewayAddress });
  backend = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));

  async function createSession(name: string, projectId: string, role: "reader" | "maintainer") {
    const userId = randomUUID();
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, $3)", [userId, issuer, name]);
    await pool.query("INSERT INTO project_memberships VALUES ($1, $2, $3)", [projectId, userId, role]);
    return issueSession(userId);
  }

  async function issueSession(userId: string) {
    const token = randomBytes(32).toString("base64url");
    await pool.query("INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')",
      [createHash("sha256").update(token).digest(), userId]);
    return { userId, cookie: `__Host-project_memory_session=${token}` };
  }

  async function createProject(name: string) {
    const { rows: [project] } = await pool.query<{ id: string }>(`
      INSERT INTO projects
        (name, description, status, repository_provider, repository_id, repository_name, repository_url, default_branch)
      VALUES ($1, '', 'active', 'github', $2, $1, 'https://example.invalid/repository', 'main') RETURNING id
    `, [name, randomUUID()]);
    return { ...project, ...await createSession(name, project.id, "maintainer") };
  }

  const hidden = await createProject("Hidden fixture");
  const base = `/api/v1/projects/${visible.id}`;
  const key = "architecture/backend";
  const document = `${base}/documents/${encodeURIComponent(key)}`;

  async function api(path: string, method: string, status: number, body?: unknown, cookie = visible.cookie) {
    const response = await fetch(new URL(path, origin), {
      method, signal: AbortSignal.timeout(10_000), headers: {
        Cookie: cookie, Origin: origin.origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, `${method} ${path}`);
    return status === 204 ? undefined : response.json();
  }

  const write = { kind: "architecture", origin: "manual", state: { role: "fact", verification: "unverified" },
    sources: [], codeSymbols: [], authorUserId: visible.userId };
  const old = DocumentRevision.parse((await api(document, "PUT", 201, {
    ...write, expectedRevisionId: null, markdown: "# Earlier architecture\nEarlier content.",
  })).revision);
  const commentPath = `${document}/comments`;
  const open = DocumentCommentThread.parse(await api(commentPath, "POST", 201, { revisionId: old.id, body: "Check the wording" }));
  const current = DocumentRevision.parse((await api(document, "PUT", 201, {
    ...write, expectedRevisionId: old.id, markdown: "# Current architecture\nIndexable roadmapmarker.",
  })).revision);
  const resolved = DocumentCommentThread.parse(await api(`${commentPath}/${open.id}/resolve`, "POST", 200, {
    expectedVersion: open.version, resolvedInRevisionId: current.id,
  }));
  const proposed = DocumentRevision.parse((await api(`${document}/proposals`, "POST", 201, {
    ...write, expectedRevisionId: current.id, markdown: "# Unpublished\nproposalmarker",
  })).revision);
  await api(`/api/v1/projects/${hidden.id}/documents/${encodeURIComponent(key)}`, "PUT", 201,
    { ...write, authorUserId: hidden.userId, expectedRevisionId: null, markdown: "# Hidden\nroadmapmarker" }, hidden.cookie);
  const { grant, token } = await api(`${base}/service-grants`, "POST", 201, { label: "Isolated MCP smoke test" });
  const url = new URL("/mcp", origin);

  async function connect(headers: Record<string, string>) {
    const client = new Client({ name: "r41-integration", version: "0.0.0" });
    t.after(() => client.close());
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
    await client.connect(transport, { timeout: 10_000 });
    return {
      call: (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }),
      names: async () => (await client.listTools()).tools.map(({ name }) => name),
    };
  }

  const serviceHeaders = { Authorization: `Bearer ${token}` };
  const { call: human, names: humanNames } = await connect({ Cookie: visible.cookie, Origin: origin.origin });
  const { call: service, names: serviceNames } = await connect(serviceHeaders);
  const catalog = { projects: [{ id: visible.id, name: "Visible fixture", description: "", status: "active" }] };
  const address = { projectId: visible.id, key };
  for (const tool of [human, service]) {
    assert.deepEqual((await tool("project_list")).structuredContent, catalog);
    assert.deepEqual((await tool("document_search", { projectId: visible.id, q: "roadmapmarker" })).structuredContent,
      await api(`${base}/search?q=roadmapmarker`, "GET", 200));
    assert.deepEqual((await tool("document_search", { projectId: visible.id, q: "proposalmarker" })).structuredContent,
      { total: 0, results: [] });
    assert.deepEqual((await tool("document_read", address)).structuredContent, current);
    assert.deepEqual((await tool("document_read", { ...address, revisionId: old.id })).structuredContent, old);
    assert.deepEqual((await tool("comment_list", { ...address, revisionId: old.id })).structuredContent, { comments: [resolved] });
    for (const [name, args] of [["document_search", { q: "roadmapmarker" }], ["document_read", { key }], ["comment_list", { key }]] as const) {
      const readHidden = await tool(name, { ...args, projectId: hidden.id });
      const readMissing = await tool(name, { ...args, projectId: randomUUID() });
      assert.equal(readHidden.isError, true);
      assert.deepEqual(readHidden.content, readMissing.content);
    }
  }
  assert.deepEqual((await human("document_read", { ...address, revisionId: proposed.id })).structuredContent, proposed);
  assert.equal((await service("document_read", { ...address, revisionId: proposed.id })).isError, true);
  assert.equal((await service("comment_list", { ...address, revisionId: proposed.id })).isError, true);

  const codex = process.env.R41_MCP_TEST_CODEX;
  if (codex) await t.test("Codex App Server reads through the real service grant", async (native) => {
    const from = mcpTraffic.length;
    await checkCodex(codex, directory, url, token, [
      ["project_list", {}, catalog],
      ["document_search", { projectId: visible.id, q: "roadmapmarker" }, await api(`${base}/search?q=roadmapmarker`, "GET", 200)],
      ["document_read", { ...address, revisionId: old.id }, old],
      ["comment_list", { ...address, revisionId: old.id }, { comments: [resolved] }],
    ]);
    const traffic = mcpTraffic.slice(from);
    const protocols = [...new Set(traffic.flatMap(({ protocol }) => protocol ? [protocol] : []))];
    assert.ok(protocols.length > 0);
    assert.ok(traffic.every(({ session }) => !session));
    native.diagnostic(`Codex MCP protocol ${protocols.join(", ")}, no session header`);
  });

  await t.test("write tools preserve proposal privacy and exact replay through the real API", async (writing) => {
    const readNames = ["project_list", "document_search", "document_read", "comment_list"];
    assert.deepEqual(await humanNames(), [...readNames, "document_propose", "document_publish", "import_preview", "import_apply"]);
    assert.deepEqual(await serviceNames(), readNames);
    const legacy = await connect({ Authorization: `Bearer ${legacyToken}` });
    assert.deepEqual(await legacy.names(), readNames);
    assert.deepEqual((await legacy.call("project_list")).structuredContent, catalog);
    const readerSession = await createSession("Reader fixture", visible.id, "reader");
    const reader = await connect({ Cookie: readerSession.cookie, Origin: origin.origin });
    assert.deepEqual(await reader.names(), [...readNames, "import_preview"]);

    const grantPath = `${base}/service-grants`;
    const scope = { key, kind: "architecture", origin: "manual" };
    const proposalGrant = await api(grantPath, "POST", 201, { ...scope, label: "Proposer fixture", action: "document:propose" });
    const publicationGrant = await api(grantPath, "POST", 201, { ...scope, label: "Publisher fixture", action: "document:publish" });
    const proposer = await connect({ Authorization: `Bearer ${proposalGrant.token}` });
    const publisher = await connect({ Authorization: `Bearer ${publicationGrant.token}` });
    assert.deepEqual(await proposer.names(), ["document_propose"]);
    assert.deepEqual(await publisher.names(), ["document_publish"]);

    const revisionFromReceipt = (value: unknown, revisionStatus: "proposed" | "published") => {
      assert.ok(value && typeof value === "object" && "revisionId" in value);
      const revisionId = RevisionId.parse(value.revisionId);
      assert.deepEqual(value, { status: "accepted", revisionId, revisionStatus });
      return revisionId;
    };

    const proposalInput = { ...address, expectedRevisionId: current.id, kind: "architecture", markdown: "  # Write candidate 😀\r\n\r\nwritecandidate  \n" };
    assert.equal(sdkError(await service("document_propose", proposalInput)).code, "FORBIDDEN");
    assert.equal(sdkError(await legacy.call("document_propose", proposalInput)).code, "FORBIDDEN");
    assert.equal(sdkError(await reader.call("document_propose", proposalInput)).code, "FORBIDDEN");
    assert.equal(sdkError(await publisher.call("document_propose", proposalInput)).code, "FORBIDDEN");
    assert.equal(sdkError(await proposer.call("document_propose", { ...proposalInput, authorUserId: visible.userId })).code, "INVALID_ARGUMENT");
    assert.equal(sdkError(await proposer.call("document_propose", { ...proposalInput, key: "other" })).code, "FORBIDDEN");
    assert.deepEqual(sdkError(await human("document_propose", { ...proposalInput, projectId: hidden.id })),
      sdkError(await human("document_propose", { ...proposalInput, projectId: randomUUID() })));

    let proposalId: DocumentRevision["id"] | undefined;
    const beforeNative = mcpTraffic.length;
    if (codex) {
      await checkCodex(codex, directory, url, proposalGrant.token, [["document_propose", proposalInput,
        (receipt: unknown) => { proposalId = revisionFromReceipt(receipt, "proposed"); }]]);
    } else {
      proposalId = revisionFromReceipt((await proposer.call("document_propose", proposalInput)).structuredContent, "proposed");
    }
    assert.ok(proposalId);
    const humanProposal = { ...proposalInput, markdown: "# Alternative\n", authorUserId: visible.userId };
    const alternativeId = revisionFromReceipt((await human("document_propose", humanProposal)).structuredContent, "proposed");
    const storedProposal = DocumentRevision.parse((await human("document_read", { ...address, revisionId: proposalId })).structuredContent);
    assert.equal(storedProposal.markdown, proposalInput.markdown);
    assert.equal(sdkError(await service("document_read", { ...address, revisionId: proposalId })).code, "DOCUMENT_NOT_FOUND");
    assert.equal(sdkError(await proposer.call("document_read", { ...address, revisionId: proposalId })).code, "FORBIDDEN");
    assert.deepEqual((await service("document_search", { projectId: visible.id, q: "writecandidate" })).structuredContent,
      { total: 0, results: [] });

    const publishInput = { ...address, expectedRevisionId: current.id, proposalRevisionId: proposalId };
    assert.equal(sdkError(await service("document_publish", publishInput)).code, "FORBIDDEN");
    assert.equal(sdkError(await legacy.call("document_publish", publishInput)).code, "FORBIDDEN");
    assert.equal(sdkError(await proposer.call("document_publish", publishInput)).code, "FORBIDDEN");
    let publishedId: DocumentRevision["id"] | undefined;
    if (codex) {
      await checkCodex(codex, directory, url, publicationGrant.token, [["document_publish", publishInput,
        (receipt: unknown) => { publishedId = revisionFromReceipt(receipt, "published"); }]]);
      const traffic = mcpTraffic.slice(beforeNative);
      assert.ok(traffic.some(({ protocol }) => protocol === "2025-06-18"));
      assert.ok(traffic.every(({ session }) => !session));
      writing.diagnostic("Codex App Server used separate HTTPS write grants without a model turn or MCP session");
    } else {
      publishedId = revisionFromReceipt((await publisher.call("document_publish", publishInput)).structuredContent, "published");
    }
    assert.ok(publishedId);
    assert.notEqual(publishedId, proposalId);
    const conflict = { code: "REVISION_CONFLICT", status: 409, message: "Revision conflict", currentRevisionId: publishedId };
    assert.deepEqual(sdkError(await human("document_publish", { ...publishInput, proposalRevisionId: alternativeId })), conflict);
    assert.deepEqual(sdkError(await human("document_publish", {
      ...publishInput, expectedRevisionId: publishedId, proposalRevisionId: alternativeId,
    })), conflict);
    assert.deepEqual((await proposer.call("document_propose", proposalInput)).structuredContent,
      { status: "unchanged", revisionId: proposalId, revisionStatus: "proposed" });
    assert.deepEqual((await publisher.call("document_publish", publishInput)).structuredContent,
      { status: "unchanged", revisionId: publishedId, revisionStatus: "published" });
    const head = DocumentRevision.parse(await api(document, "GET", 200));
    assert.equal(head.id, publishedId);
    assert.equal(head.markdown, proposalInput.markdown);
    assert.equal(head.previousRevisionId, current.id);
    assert.deepEqual((await service("document_read", address)).structuredContent, head);
    const { rows: [audit] } = await pool.query(`
      SELECT recorded_by_service_grant_id AS "grantId", published_from_proposal_id AS "proposalId"
      FROM document_revisions WHERE id = $1
    `, [publishedId]);
    assert.deepEqual(audit, { grantId: publicationGrant.grant.id, proposalId });

    const finalProposalId = revisionFromReceipt((await human("document_propose", {
      ...humanProposal, expectedRevisionId: publishedId,
    })).structuredContent, "proposed");
    const humanPublish = { ...address, expectedRevisionId: publishedId, proposalRevisionId: finalProposalId };
    const humanPublishedId = revisionFromReceipt((await human("document_publish", humanPublish)).structuredContent, "published");
    assert.deepEqual((await human("document_publish", humanPublish)).structuredContent,
      { status: "unchanged", revisionId: humanPublishedId, revisionStatus: "published" });
    const humanHead = DocumentRevision.parse((await human("document_read", address)).structuredContent);
    assert.equal(humanHead.authorUserId, visible.userId);
    assert.equal(humanHead.recordedByUserId, visible.userId);
    await api(document, "PUT", 201, {
      ...write, origin: "vault-import", expectedRevisionId: humanPublishedId, markdown: "# Head outside the grant scope",
    });
    assert.deepEqual(sdkError(await publisher.call("document_publish", { ...publishInput, proposalRevisionId: alternativeId })),
      { ...conflict, currentRevisionId: null });
    await api(`${grantPath}/${publicationGrant.grant.id}`, "DELETE", 204);
    await assert.rejects(publisher.call("document_publish", publishInput), /401|Unauthorized/);
  });

  await t.test("R4.3 routes memory, reconciles conflicts, and recovers lost write receipts", async () => {
    const vault = join(directory, "r43-vault");
    const source = join(directory, "r43-edit.md");
    const localMarkdown = "# Локальная запись\r\n\r\nНаблюдение 😀  \r\n";
    const sharedMarkdown = "# Общая правка\r\n\r\nНаблюдение 😀  \r\n";
    await mkdir(vault);
    await writeFile(source, localMarkdown);
    const r43Key = "r43/architecture";
    const newKey = "r43/new";
    const firstKey = "r43/first";
    const pathFor = (name: string) => `${base}/documents/${encodeURIComponent(name)}`;
    const author = await issueSession(visible.userId);
    const initial = DocumentRevision.parse((await api(pathFor(r43Key), "PUT", 201, {
      ...write, expectedRevisionId: null, markdown: "# Initial R4.3 architecture",
    })).revision);
    const grantScope = { key: r43Key, kind: "architecture", origin: "manual" };
    const grantPath = `${base}/service-grants`;
    const proposerGrant = await api(grantPath, "POST", 201, { ...grantScope, label: "R4.3 proposer", action: "document:propose" });
    const publisherGrant = await api(grantPath, "POST", 201, { ...grantScope, label: "R4.3 publisher", action: "document:publish" });
    const env = {
      ...process.env, NODE_EXTRA_CA_CERTS: join(directory, "ca.pem"), PROJECT_MEMORY_MCP_URL: url.href,
      PROJECT_MEMORY_PROJECT_ID: visible.id, PROJECT_MEMORY_OIDC_COOKIE: undefined, PROJECT_MEMORY_READ_TOKEN: token,
      PROJECT_MEMORY_PROPOSE_TOKEN: proposerGrant.token, PROJECT_MEMORY_PUBLISH_TOKEN: publisherGrant.token,
    };
    const cookieEnv = {
      PROJECT_MEMORY_OIDC_COOKIE: visible.cookie, PROJECT_MEMORY_READ_TOKEN: undefined,
      PROJECT_MEMORY_PROPOSE_TOKEN: undefined, PROJECT_MEMORY_PUBLISH_TOKEN: undefined,
    };
    async function cli(code: number, args: string[], overrides: NodeJS.ProcessEnv = {}) {
      const [mode, ...rest] = args;
      const executable = fileURLToPath(new URL("../../../packages/cli/src/memory/memory-cli.ts", import.meta.url));
      const child = spawn(process.execPath, [executable, mode, vault, ...rest], { windowsHide: true, env: { ...env, ...overrides } });
      let output = "";
      let errors = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
      assert.equal((await once(child, "close"))[0], code, errors);
      return output ? JSON.parse(output) : { error: errors.trim() };
    }
    const connected = (code: number, ...args: string[]) => cli(code, ["connected", ...args]);
    const share = (key: string, revision: string) => ["write", "shared", key, source, "--kind", "architecture", "--base", revision];
    const revisions = async (key: string) => (await pool.query<{ id: string; status: string; previous_revision_id: string | null }>(`
      SELECT id, status, previous_revision_id FROM document_revisions WHERE project_id = $1 AND key = $2 ORDER BY created_at, id
    `, [visible.id, key])).rows;

    try {
      memoryFault = "offline";
      const beforeLocal = mcpTraffic.length;
      assert.equal((await cli(0, ["local", "write", "shared", "Docs/Обзор.md", source])).route, "vault");
      assert.equal((await cli(0, ["local", "read", "shared", "Docs/Обзор.md"])).markdown, localMarkdown);
      assert.equal((await connected(0, "write", "working", "Work/Текущая.md", source)).route, "vault");
      assert.equal((await connected(0, "read", "working", "Work/Текущая.md")).markdown, localMarkdown);
      assert.equal(mcpTraffic.length, beforeLocal);
      assert.equal(await readFile(join(vault, "Work", "Текущая.md"), "utf8"), localMarkdown);
      assert.deepEqual(await readdir(vault), ["Docs", "Work"]);

      memoryFault = undefined;
      const read = await connected(0, "read", "shared", r43Key);
      assert.equal(read.baseRevisionId, initial.id);
      assert.equal(read.revision.markdown, initial.markdown);
      assert.equal((await connected(0, "read", "shared", newKey)).baseRevisionId, null);
      assert.match((await cli(1, ["connected", "read", "shared", newKey], {
        PROJECT_MEMORY_PROJECT_ID: randomUUID(),
      })).error, /PROJECT_NOT_FOUND/);

      await writeFile(source, sharedMarkdown);
      memoryFault = "offline";
      const queued = await connected(1, ...share(r43Key, read.baseRevisionId));
      const queuedNew = await connected(1, ...share(newKey, "absent"));
      assert.equal(queued.status, "pending");
      assert.equal(queued.expectedRevisionId, initial.id);
      assert.equal(queuedNew.status, "pending");
      assert.equal(queuedNew.expectedRevisionId, null);
      assert.equal((await connected(0, "status")).edits.length, 2);
      assert.equal((await connected(0, "show", queued.id)).markdown, sharedMarkdown);
      assert.match((await cli(1, ["connected", "show", queued.id], {
        PROJECT_MEMORY_PROJECT_ID: randomUUID(),
      })).error, /not found for this endpoint and project/);
      await writeFile(source, "# Changed source after staging");

      const competingEdits = [[r43Key, initial.id], [newKey, null]] as const;
      const [competing, created] = await Promise.all(competingEdits.map(async ([key, expectedRevisionId]) =>
        DocumentRevision.parse((await api(pathFor(key), "PUT", 201, {
          ...write, authorUserId: author.userId, expectedRevisionId, markdown: "# Competing server edit",
        }, author.cookie)).revision)));
      memoryFault = undefined;
      for (const [edit, latest] of [[queued, competing], [queuedNew, created]] as const) {
        const conflict = await connected(1, "reconcile", edit.id);
        assert.equal(conflict.status, "conflict");
        assert.equal(conflict.currentRevisionId, latest.id);
        assert.equal(conflict.expectedRevisionId, edit.expectedRevisionId);
        assert.equal((await connected(0, "show", edit.id)).markdown, sharedMarkdown);
        assert.deepEqual(await revisions(latest.key), latest.id === competing.id ? [
          { id: initial.id, status: "published", previous_revision_id: null },
          { id: competing.id, status: "published", previous_revision_id: initial.id },
        ] : [{ id: created.id, status: "published", previous_revision_id: null }]);
      }

      await writeFile(source, sharedMarkdown);
      memoryFault = "document_propose";
      const lostProposal = await connected(1, ...share(r43Key, competing.id));
      assert.equal(lostProposal.phase, "proposing");
      assert.equal(memoryFault, undefined);
      const [sentProposal] = (await revisions(r43Key)).filter(({ status }) => status === "proposed");
      assert.ok(sentProposal);
      const replacement = await api(grantPath, "POST", 201, { ...grantScope, label: "Different proposer", action: "document:propose" });
      const changedCredential = await cli(1, ["connected", "reconcile", lostProposal.id], { PROJECT_MEMORY_PROPOSE_TOKEN: replacement.token });
      assert.match(changedCredential.error, /original credential/);
      const proposed = await Promise.all([connected(0, "reconcile", lostProposal.id), connected(0, "reconcile", lostProposal.id)]);
      assert.ok(proposed.every((item) => item.status === "proposed" && item.proposalRevisionId === sentProposal.id));
      assert.equal((await revisions(r43Key)).length, 3);
      assert.equal((await connected(0, "read", "shared", r43Key)).baseRevisionId, competing.id);
      assert.match((await connected(1, "publish", lostProposal.id)).error, /--confirm/);
      assert.equal((await revisions(r43Key)).length, 3);

      memoryFault = "document_publish";
      const lostPublication = await connected(1, "publish", lostProposal.id, "--confirm");
      assert.equal(lostPublication.phase, "publishing");
      assert.equal(memoryFault, undefined);
      const published = await connected(0, "read", "shared", r43Key);
      assert.equal(published.revision.markdown, sharedMarkdown);
      assert.equal(published.revision.previousRevisionId, competing.id);
      const afterPublication = DocumentRevision.parse((await api(pathFor(r43Key), "PUT", 201, {
        ...write, authorUserId: author.userId, expectedRevisionId: published.baseRevisionId, markdown: "# Later edit after publication",
      }, author.cookie)).revision);
      const recovered = await connected(0, "reconcile", lostPublication.id);
      assert.equal(recovered.status, "published");
      assert.equal(recovered.publicationRevisionId, published.baseRevisionId);
      assert.deepEqual(await connected(0, "reconcile", lostPublication.id), recovered);
      assert.equal((await connected(0, "read", "shared", r43Key)).baseRevisionId, afterPublication.id);
      assert.equal((await revisions(r43Key)).length, 5);

      assert.equal((await cli(0, ["connected", "read", "shared", firstKey], cookieEnv)).baseRevisionId, null);
      memoryFault = "offline";
      const emptyBase = await cli(1, ["connected", ...share(firstKey, "absent")], cookieEnv);
      memoryFault = undefined;
      const firstProposal = await cli(0, ["connected", "reconcile", emptyBase.id], cookieEnv);
      assert.equal(firstProposal.expectedRevisionId, null);
      const firstPublication = await cli(0, ["connected", "publish", emptyBase.id, "--confirm"], cookieEnv);
      assert.deepEqual(await revisions(firstKey), [
        { id: firstProposal.proposalRevisionId, status: "proposed", previous_revision_id: null },
        { id: firstPublication.publicationRevisionId, status: "published", previous_revision_id: null },
      ]);

      const staleMarkdown = "\uFEFF# Proposal with a lost receipt and an advancing head 😀\r\n\r\nTrailing spaces  \r\n";
      await writeFile(source, staleMarkdown);
      memoryFault = "document_propose";
      const lostStaleProposal = await cli(1, ["connected", ...share(firstKey, firstPublication.publicationRevisionId)], cookieEnv);
      assert.equal(lostStaleProposal.phase, "proposing");
      assert.equal(memoryFault, undefined);
      const [stale] = (await revisions(firstKey)).filter(({ previous_revision_id }) =>
        previous_revision_id === firstPublication.publicationRevisionId);
      assert.equal(stale.status, "proposed");
      let advanced: DocumentRevision | undefined;
      beforeProposalReplay = async () => {
        advanced = DocumentRevision.parse((await api(pathFor(firstKey), "PUT", 201, {
          ...write, authorUserId: author.userId, expectedRevisionId: firstPublication.publicationRevisionId,
          markdown: "# Head moved while the proposal replay was in transit",
        }, author.cookie)).revision);
      };
      const staleConflict = await cli(1, ["connected", "reconcile", lostStaleProposal.id], cookieEnv);
      assert.equal(beforeProposalReplay, undefined);
      assert.equal(staleConflict.status, "conflict");
      assert.ok(advanced);
      assert.equal(staleConflict.currentRevisionId, advanced.id);
      assert.equal(staleConflict.expectedRevisionId, firstPublication.publicationRevisionId);
      assert.equal(staleConflict.proposalRevisionId, stale.id);
      assert.equal(staleConflict.phase, "proposed");
      assert.equal((await connected(0, "show", lostStaleProposal.id)).markdown, staleMarkdown);
      assert.equal(JSON.parse(await readFile(join(vault, ".project-memory", `${lostStaleProposal.id}.proposal.json`), "utf8")), stale.id);
      assert.deepEqual(await cli(1, ["connected", "reconcile", lostStaleProposal.id], cookieEnv), staleConflict);
      assert.equal((await revisions(firstKey)).length, 4);

      const archivedKey = "r43/archived-absent";
      const archivedAddress = { projectId: visible.id, key: archivedKey };
      const headAddress = { ...archivedAddress, headOnly: true };
      const absentHead = { state: "absent", currentRevisionId: null };
      assert.deepEqual((await service("document_read", headAddress)).structuredContent, absentHead);
      memoryFault = "document_propose";
      const lostAbsentProposal = await cli(1, ["connected", ...share(archivedKey, "absent")], cookieEnv);
      assert.equal(lostAbsentProposal.phase, "proposing");
      assert.equal(memoryFault, undefined);
      const [original] = await revisions(archivedKey);
      assert.deepEqual(original, { id: original.id, status: "proposed", previous_revision_id: null });
      assert.deepEqual((await service("document_read", headAddress)).structuredContent, absentHead);

      const publishedBeforeArchive = DocumentRevision.parse((await api(pathFor(archivedKey), "PUT", 201, {
        ...write, authorUserId: author.userId, expectedRevisionId: null, markdown: "# Published then archived",
      }, author.cookie)).revision);
      assert.deepEqual((await service("document_read", headAddress)).structuredContent,
        { state: "published", currentRevisionId: publishedBeforeArchive.id });
      await api(`${pathFor(archivedKey)}/archive`, "POST", 201, { expectedRevisionId: publishedBeforeArchive.id }, author.cookie);
      assert.deepEqual((await service("document_read", headAddress)).structuredContent, { state: "archived", currentRevisionId: null });
      assert.equal(sdkError(await service("document_read", archivedAddress)).code, "DOCUMENT_NOT_FOUND");
      assert.deepEqual((await service("document_read", { ...archivedAddress, revisionId: publishedBeforeArchive.id }))
        .structuredContent, publishedBeforeArchive);
      assert.equal(sdkError(await service("document_read", { ...headAddress, revisionId: publishedBeforeArchive.id })).code, "INVALID_ARGUMENT");
      assert.equal(sdkError(await service("document_read", { ...headAddress, projectId: hidden.id })).code, "PROJECT_NOT_FOUND");
      const writeOnly = await connect({ Authorization: `Bearer ${proposerGrant.token}` });
      assert.equal(sdkError(await writeOnly.call("document_read", { projectId: visible.id, key: r43Key, headOnly: true })).code, "FORBIDDEN");

      const archivedConflict = await cli(1, ["connected", "reconcile", lostAbsentProposal.id], cookieEnv);
      assert.equal(archivedConflict.status, "conflict");
      assert.equal(archivedConflict.currentRevisionId, null);
      assert.equal(archivedConflict.expectedRevisionId, null);
      assert.equal(archivedConflict.proposalRevisionId, original.id);
      assert.equal(archivedConflict.phase, "proposed");
      assert.equal((await connected(0, "show", lostAbsentProposal.id)).markdown, staleMarkdown);
      assert.equal(JSON.parse(await readFile(join(vault, ".project-memory", `${lostAbsentProposal.id}.proposal.json`), "utf8")), original.id);
      assert.deepEqual(await cli(1, ["connected", "reconcile", lostAbsentProposal.id], cookieEnv), archivedConflict);
      const newAttempt = await cli(1, ["connected", ...share(archivedKey, "absent")], cookieEnv);
      assert.equal(newAttempt.status, "conflict");
      assert.equal(newAttempt.currentRevisionId, null);
      assert.equal(newAttempt.phase, "queued");

      assert.deepEqual((await human("document_propose", { ...archivedAddress, expectedRevisionId: null,
        kind: "architecture", markdown: staleMarkdown })).structuredContent,
      { status: "unchanged", revisionId: original.id, revisionStatus: "proposed" });
      assert.deepEqual(await revisions(archivedKey), [original,
        { id: publishedBeforeArchive.id, status: "published", previous_revision_id: null }]);
    } finally {
      memoryFault = undefined;
      beforeProposalReplay = undefined;
    }
  });

  await t.test("R4.2 binds a selective import to the review, current permissions and source bytes", async () => {
    const grantPath = `${base}/service-grants`;
    const importKey = "architecture/import";
    const importDoc = `${base}/documents/${encodeURIComponent(importKey)}`;
    const fixture = DocumentRevision.parse((await api(importDoc, "PUT", 201, {
      ...write, expectedRevisionId: null, markdown: "# Baseline",
    })).revision);
    const scope = { key: importKey, kind: "architecture", origin: "manual" };
    const grantFor = (action: string, extra = {}) => api(grantPath, "POST", 201, { action, label: action, ...extra });
    const publish = await grantFor("document:publish", scope);
    const cannotPublish = await grantFor("document:propose", scope);
    const preview = await grantFor("import:preview");
    const apply = await grantFor("import:apply", { publicationGrantIds: [publish.grant.id] });
    const emptyApply = await grantFor("import:apply", { publicationGrantIds: [] });
    await api(grantPath, "POST", 422, {
      action: "import:apply", publicationGrantIds: [cannotPublish.grant.id], label: "Propose only",
    });
    const connectGrant = (token: string) => connect({ Authorization: `Bearer ${token}` });
    const viewer = await connectGrant(preview.token);
    const importer = await connectGrant(apply.token);
    const empty = await connectGrant(emptyApply.token);
    const proposalOnly = await connectGrant(cannotPublish.token);
    const readerSession = await createSession("Import reader", visible.id, "reader");
    const reader = await connect({ Cookie: readerSession.cookie, Origin: origin.origin });
    assert.deepEqual(await viewer.names(), ["import_preview"]);
    assert.deepEqual(await importer.names(), ["import_apply"]);

    const file = { path: "Архитектура.md", source: "# Импорт\r\n\r\nimportmarker" };
    const item = { ...file, ...scope, purpose: "fact", disposition: "publish", sectionId: null };
    const input = { projectId: visible.id, items: [item] };
    const request = async (position = item) => {
      const { source, path } = position;
      const review = VaultImportReview.parse((await viewer.call("import_preview", {
        ...input, items: [position],
      })).structuredContent);
      return { ...review, confirmed: true, files: [{ path, source }] };
    };
    const first = await request();
    assert.equal(first.manifest.items[0].comparison, "different");
    assert.equal(first.manifest.items[0].expectedRevisionId, fixture.id);
    assert.equal((await request({ ...item, source: fixture.markdown })).manifest.items[0].comparison, "identical");
    assert.equal(sdkError(await service("import_preview", input)).code, "FORBIDDEN");
    assert.equal(sdkError(await viewer.call("import_preview", { ...input, projectId: hidden.id })).code, "PROJECT_NOT_FOUND");
    assert.equal(sdkError(await viewer.call("import_preview", {
      ...input, items: [{ ...item, sectionId: "another-section" }],
    })).code, "SECTION_SCOPE_UNSUPPORTED");
    assert.equal(sdkError(await viewer.call("import_preview", {
      ...input, items: [{ ...item, purpose: "decision" }],
    })).code, "INVALID_ARGUMENT");
    assert.equal((await reader.call("import_preview", input)).isError, undefined);
    for (const call of [reader.call, service, viewer.call, proposalOnly.call, empty.call]) {
      assert.equal(sdkError(await call("import_apply", first)).code, "FORBIDDEN");
    }
    for (const changed of [{ ...file, source: file.source + " changed" }, { ...file, markdown: file.source }]) {
      assert.equal(sdkError(await importer.call("import_apply", { ...first, files: [changed] })).code, "INVALID_ARGUMENT");
    }
    const tampered = { ...first, manifest: {
      ...first.manifest, items: [{ ...first.manifest.items[0], expectedRevisionId: null }],
    } };
    assert.equal(sdkError(await importer.call("import_apply", tampered)).code, "INVALID_ARGUMENT");
    assert.equal(sdkError(await importer.call("import_apply", {
      ...first, manifest: { ...first.manifest, projectId: hidden.id },
    })).code, "PROJECT_NOT_FOUND");
    for (const invalid of [
      { ...item, origin: "vault-import" },
      { ...item, key: "architecture/unassigned" },
      { ...item, kind: "overview" },
      { ...item, disposition: "propose", origin: "vault-import" },
    ]) {
      assert.equal(sdkError(await importer.call("import_apply", await request(invalid))).code, "FORBIDDEN");
    }
    const mixed = VaultImportReview.parse((await viewer.call("import_preview", { ...input, items: [
      item, { ...item, path: "Other.md", key: "architecture/unassigned", disposition: "propose" },
    ] })).structuredContent);
    assert.equal(sdkError(await importer.call("import_apply", {
      ...mixed, confirmed: true, files: [file, { ...file, path: "Other.md" }],
    })).code, "FORBIDDEN");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM vault_import_receipts")).rows[0].n, 0);

    const [success, replay] = await Promise.all([
      importer.call("import_apply", first), importer.call("import_apply", first),
    ]);
    assert.equal(success.isError, undefined);
    assert.deepEqual(replay.structuredContent, success.structuredContent);
    const imported = DocumentRevision.parse((await service("document_read", {
      projectId: visible.id, key: importKey,
    })).structuredContent);
    assert.equal(imported.markdown, file.source);
    assert.deepEqual(imported.sources, [{ type: "vault", path: file.path }]);
    assert.deepEqual(DocumentRevision.parse(await api(importDoc, "GET", 200)), imported);
    assert.equal((await pool.query(`
      SELECT count(*)::int AS n FROM document_revisions
      WHERE vault_import_id = $1 AND recorded_by_service_grant_id = $2
    `, [first.manifest.id, publish.grant.id])).rows[0].n, 2);
    if (codex) await checkCodex(codex, directory, url, apply.token, [["import_apply", first, success.structuredContent]]);

    const stale = await request({ ...item, source: "# Proposed against an old base" });
    const advanced = DocumentRevision.parse((await api(importDoc, "PUT", 201, {
      ...write, expectedRevisionId: imported.id, markdown: "# New exact head",
    })).revision);
    const staleResult = (await importer.call("import_apply", stale)).structuredContent as { items: { revisionId: string }[] };
    const staleId = RevisionId.parse(staleResult?.items[0]?.revisionId);
    assert.deepEqual(staleResult, { items: [{ path: file.path, key: importKey, outcome: "proposed",
      revisionId: staleId, conflict: true }] });
    assert.equal(DocumentRevision.parse(await api(importDoc, "GET", 200)).id, advanced.id);
    await api(`${grantPath}/${publish.grant.id}`, "DELETE", 204);
    assert.equal(sdkError(await importer.call("import_apply", first)).code, "FORBIDDEN");
    await pool.query("UPDATE mcp_service_grants SET issued_at = now() - interval '2 seconds', expires_at = now() - interval '1 second' WHERE id = $1",
      [apply.grant.id]);
    await assert.rejects(importer.call("import_apply", first), /401|Unauthorized/);
    await api(`${grantPath}/${preview.grant.id}`, "DELETE", 204);
    await assert.rejects(viewer.call("import_preview", input), /401|Unauthorized/);

    const vault = join(directory, "vault");
    await mkdir(vault);
    await writeFile(join(vault, "Requirements.md"), "# Requirements\n\n[[Roadmap#Key Steps|Plan]]\n\n`[[Private]]`\n");
    await writeFile(join(vault, "Roadmap.md"), "# Key Steps\n");
    await writeFile(join(vault, "Private.md"), "PRIVATE-LOCAL-CONTENT");
    const selection = join(directory, "selection.json");
    const reviewPath = join(directory, "review.json");
    await writeFile(selection, JSON.stringify({ projectId: visible.id, items: [
      { path: "Requirements.md", key: "docs/requirements", kind: "requirements", disposition: "publish" },
      { path: "Roadmap.md", key: "plan/roadmap", kind: "roadmap" },
    ] }));
    async function cli(...args: string[]) {
      const executable = fileURLToPath(new URL("../../../packages/cli/src/obsidian/import-cli.ts", import.meta.url));
      const child = spawn(process.execPath, [executable, ...args], { windowsHide: true, env: {
        ...process.env, NODE_EXTRA_CA_CERTS: join(directory, "ca.pem"),
        PROJECT_MEMORY_OIDC_COOKIE: visible.cookie, PROJECT_MEMORY_MCP_URL: url.href,
      } });
      let output = "";
      let errors = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
      const [code] = await once(child, "close");
      assert.equal(code, 0, errors);
      return JSON.parse(output);
    }
    const reviewed = await cli("preview", vault, selection, reviewPath);
    assert.deepEqual(reviewed.excluded, ["Private.md"]);
    assert.deepEqual(reviewed.changes, [{ path: "Requirements.md", from: "[[Roadmap#Key Steps|Plan]]",
      to: "[Plan](../plan/roadmap.md#key-steps)" }]);
    assert.doesNotMatch(JSON.stringify(reviewed), /PRIVATE-LOCAL-CONTENT/);
    const applied = await cli("apply", vault, reviewPath, "--confirm");
    assert.deepEqual(applied.items.map(({ outcome }: { outcome: string }) => outcome), ["published", "proposed"]);
    const requirement = DocumentRevision.parse(await api(`${base}/documents/${encodeURIComponent("docs/requirements")}`, "GET", 200));
    assert.match(requirement.markdown, /\[Plan\]\(\.\.\/plan\/roadmap\.md#key-steps\)/);
    assert.match(requirement.markdown, /`\[\[Private\]\]`/);
    assert.equal(requirement.state.role, "decision");
    const publishedRoadmap = await human("document_publish", {
      projectId: visible.id, key: "plan/roadmap", expectedRevisionId: null, proposalRevisionId: applied.items[1].revisionId,
    });
    assert.equal(publishedRoadmap.isError, undefined);
    assert.deepEqual(await cli("apply", vault, reviewPath, "--confirm"), applied);
    assert.equal((await service("document_read", { projectId: visible.id, key: "private" })).isError, true);

    if (playwright) {
      const certificate = new X509Certificate(tls.server.cert);
      const pin = createHash("sha256").update(certificate.publicKey.export({ type: "spki", format: "der" })).digest("base64");
      const { chromium } = await import(pathToFileURL(playwright).href);
      const browser = await chromium.launch({ channel: "msedge", args: [`--ignore-certificate-errors-spki-list=${pin}`] });
      try {
        const context = await browser.newContext();
        await context.addCookies([{
          name: "__Host-project_memory_session", value: readerSession.cookie.split("=")[1], url: origin.href,
          httpOnly: true, secure: true,
        }]);
        const page = await context.newPage();
        await page.goto(new URL(`/projects/${visible.id}?doc=docs%2Frequirements`, origin).href);
        await page.getByRole("heading", { name: "Requirements", exact: true }).waitFor({ timeout: 10_000 });
        await page.getByRole("link", { name: "Plan", exact: true }).click({ timeout: 10_000 });
        await page.getByRole("heading", { name: "Key Steps", exact: true }).waitFor({ timeout: 10_000 });
        assert.equal(new URL(page.url()).hash, "#key-steps");
      } finally {
        await browser.close();
      }
    }
  });

  const both = await fetch(url, { method: "POST", headers: { ...serviceHeaders, Cookie: visible.cookie, Origin: origin.origin } });
  assert.equal(both.status, 401);
  await both.body?.cancel();
  await api(`${base}/service-grants/${grant.id}`, "DELETE", 204);
  await assert.rejects(service("project_list"), /401|Unauthorized/);
  await api("/auth/logout", "POST", 204);
  await assert.rejects(human("project_list"), /401|Unauthorized/);
});

async function checkCodex(
  executable: string, directory: string, url: URL, bearer: string,
  tools: Array<[tool: string, args: Record<string, unknown>, expected: unknown]>,
) {
  const serverName = "project_memory_r41_test";
  const child = spawn(executable, ["app-server", "--stdio",
    "-c", `mcp_servers.${serverName}.url=${JSON.stringify(url.href)}`,
    "-c", `mcp_servers.${serverName}.bearer_token_env_var="PROJECT_MEMORY_R41_TEST_BEARER"`,
    "-c", "analytics.enabled=false",
    "-c", 'model_provider="r41_loopback"',
    "-c", `model_providers.r41_loopback={name="R4.1 loopback",base_url="${url.origin}/offline-model"}`,
  ], {
    cwd: directory, windowsHide: true,
    env: { ...process.env, CODEX_CA_CERTIFICATE: join(directory, "ca.pem"), PROJECT_MEMORY_R41_TEST_BEARER: bearer },
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stderr.resume();
  let id = 0;

  async function rpc(method: string, params: object) {
    const requestId = ++id;
    const timeout = setTimeout(() => child.kill(), 15_000);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
    try {
      for (let line = await lines.next(); !line.done; line = await lines.next()) {
        const reply = JSON.parse(line.value);
        if (reply.id !== requestId) continue;
        assert.equal(reply.error, undefined, method);
        return reply.result;
      }
      throw new Error(`Codex App Server stopped during ${method}`);
    } finally { clearTimeout(timeout); }
  }

  try {
    await once(child, "spawn");
    await rpc("initialize", { clientInfo: { name: "r41-test", title: null, version: "0.0.0" },
      capabilities: { experimentalApi: true, requestAttestation: false } });
    child.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n');
    const { thread } = await rpc("thread/start", { ephemeral: true, cwd: directory, model: "r41-local-only" });
    const { data } = await rpc("mcpServerStatus/list", { threadId: thread.id, serverName });
    const configured = data.find((item: { name: string }) => item.name === serverName);
    assert.ok(configured);
    assert.equal(configured.toolsError, null);
    assert.deepEqual(Object.keys(configured.tools).sort(), tools.map(([tool]) => tool).sort());
    for (const [tool, args, expected] of tools) {
      const result = await rpc("mcpServer/tool/call", { threadId: thread.id, server: serverName, tool, arguments: args });
      const value = JSON.parse(result.result?.content?.[0]?.text ?? result.content?.[0]?.text);
      if (typeof expected === "function") expected(value);
      else assert.deepEqual(value, expected);
    }
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
  }
}
