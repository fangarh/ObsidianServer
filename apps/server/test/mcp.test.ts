import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ProjectId } from "@project-memory/contracts/ids";
import { DocumentRevision, RevisionId } from "@project-memory/contracts/knowledge";
import Fastify from "fastify";
import { createLoopbackTls } from "../../../tools/r0-identity/tls.ts";
import type { McpReadContext } from "../src/access/McpReadAccess.ts";
import { ProjectError, projectNotFound } from "../src/access/ProjectAccessPolicy.ts";
import { documentNotFound } from "../src/documents/DocumentService.ts";
import { registerMemoryMcp } from "../src/mcp/MemoryMcpServer.ts";

const projectId = ProjectId.parse("7bf44cab-6302-4c8f-a569-aa34892be005");
const hiddenId = ProjectId.parse("43436caf-e960-4f66-9ffd-da479ca0975d");
const missingId = ProjectId.parse("715f6afd-a3b6-49a0-b208-bddf17692c90");
const authorUserId = "efa6d4c6-f90a-4f61-8ea7-51c90d60ec2f";
const recordedByUserId = "cdcaf07e-dc83-4d33-b15c-514151118973";
const resolvedInRevisionId = RevisionId.parse("d7cdeb2b-31db-4c2b-bafa-9d004f2b77de");
const revision = DocumentRevision.parse({
  id: "315ff9e7-917b-43f4-853f-a1546abd1d48", previousRevisionId: null,
  projectId, key: "architecture/backend", kind: "architecture", origin: "manual",
  state: { role: "fact", verification: "unverified" }, authorUserId, recordedByUserId,
  markdown: "# Earlier revision\nPage", sources: [], codeSymbols: [],
});

test("R4.1 transport over HTTPS with modern and handshake MCP clients", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "project-memory-mcp-"));
  const ca = getCACertificates("default");
  t.after(() => {
    setDefaultCACertificates(ca);
    return rm(directory, { recursive: true, force: true });
  });
  const tls = createLoopbackTls(directory, ["elsewhere.invalid"]);
  setDefaultCACertificates([...ca, tls.ca]);

  const app = Fastify({ https: tls.server });
  t.after(() => app.close());
  const listener = new URL("https://127.0.0.1:3443");
  const url = new URL("/mcp", listener);
  const authorization = "Bearer synthetic-mcp-transport-test";
  const projects = [{ id: projectId, name: "Transport fixture", description: "", status: "active" }] as const;
  let credentialsValid = true;
  let authorizedCalls = 0;
  let toolReads = 0;
  const projectQueries: (string | undefined)[] = [];
  const documentQueries: string[] = [];

  function projectRead(id: ProjectId) {
    toolReads++;
    if (id !== projectId) throw projectNotFound();
  }

  const access: McpReadContext = {
    principal: { kind: "user", userId: authorUserId },
    async listWriteTools() { return []; },
    async propose() { throw new ProjectError(403, "Forbidden"); },
    async publish() { throw new ProjectError(403, "Forbidden"); },
    async previewImport() { throw new ProjectError(403, "Forbidden"); },
    async applyImport() { throw new ProjectError(403, "Forbidden"); },
    async projectList({ q }) {
      projectQueries.push(q);
      if (q === "unavailable") throw new Error("Synthetic database diagnostic");
      return { projects: q ? [] : [...projects] };
    },
    async documentSearch({ projectId, q }) {
      projectRead(projectId);
      documentQueries.push(q);
      if (q !== "page") return { total: 0, results: [] };
      return { total: 1, results: [{ title: "Earlier revision", key: revision.key, kind: revision.kind,
        match: "text", revisionId: revision.id, snippet: "Page" }] };
    },
    async documentRead({ projectId, key, revisionId }) {
      projectRead(projectId);
      if (key !== revision.key || (revisionId && revisionId !== revision.id)) throw documentNotFound();
      return revision;
    },
    async documentHead({ projectId, key }) {
      projectRead(projectId);
      if (key !== revision.key) return { state: "absent", currentRevisionId: null };
      return { state: "published", currentRevisionId: revision.id };
    },
    async commentList({ projectId, key, revisionId }) {
      projectRead(projectId);
      assert.equal(key, revision.key);
      assert.equal(revisionId, revision.id);
      return { comments: [{ id: "be602607-dc4e-4e8d-a5fe-7d82c83f7f23", status: "resolved", version: 1,
        anchor: { projectId, key, revisionId }, body: "Check the page", authorUserId,
        createdAt: "2026-01-01T10:00:00.000Z", resolvedInRevisionId,
        history: [{ action: "resolved", version: 1, actorUserId: recordedByUserId,
          createdAt: "2026-01-01T10:01:00.000Z", resolvedInRevisionId }] }] };
    },
  };
  registerMemoryMcp(app, { async authenticate(request) {
    authorizedCalls++;
    return credentialsValid && request.headers.authorization === authorization ? access : null;
  } }, { appOrigin: listener.origin });
  await app.listen({ host: listener.hostname, port: Number(listener.port) });

  const unauthenticated = await fetch(url, { method: "POST", body: "not even JSON", headers: { "content-type": "application/json" } });
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get("www-authenticate"), "Bearer");
  assert.equal(unauthenticated.headers.get("cache-control"), "no-store");
  await unauthenticated.body?.cancel();
  const foreignOrigin = await fetch(url, { method: "POST", headers: { authorization, origin: "https://elsewhere.invalid" } });
  assert.equal(foreignOrigin.status, 403);
  await foreignOrigin.body?.cancel();
  const foreignHost = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpsRequest(url, { method: "POST", headers: { authorization, host: "elsewhere.invalid" } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on("error", reject).end();
  });
  assert.equal(foreignHost, 403);
  assert.equal(authorizedCalls, 1);
  for (const method of ["GET", "HEAD", "DELETE", "OPTIONS"]) {
    const response = await fetch(url, { method, headers: { authorization, accept: "text/event-stream" } });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
    assert.equal(response.headers.get("cache-control"), "no-store");
    await response.body?.cancel();
  }
  for (const [body, code] of [["{", -32700], ["[]", -32600]] as const) {
    const response = await fetch(url, { method: "POST", body, headers: { authorization, "content-type": "application/json" } });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await response.json()).error.code, code);
  }
  const insecure = Fastify();
  t.after(() => insecure.close());
  registerMemoryMcp(insecure, { async authenticate() { assert.fail("Untrusted connection reached authentication"); } },
    { appOrigin: listener.origin, trustedProxyAddress: "192.0.2.1" });
  const plaintext = await insecure.listen({ host: "127.0.0.1", port: 0 });
  const spoofedProxy = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(new URL("/mcp", plaintext), {
      method: "POST", headers: { authorization, host: listener.host, "x-forwarded-host": listener.host, "x-forwarded-proto": "https" },
    }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on("error", reject).end();
  });
  assert.equal(spoofedProxy, 403);

  for (const mode of ["auto", "legacy"] as const) {
    const traffic: Array<{ method?: string; contentType: string | null; version: string | null; status: number }> = [];
    const client = new Client({ name: "project-memory-mcp-test", version: "0.0.0" }, { versionNegotiation: { mode } });
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization, origin: url.origin } },
      async fetch(input, init) {
        const request = new Request(input, init);
        const method = request.method === "POST" ? (await request.clone().json()).method : undefined;
        const response = await fetch(request);
        assert.equal(response.headers.get("mcp-session-id"), null);
        assert.equal(response.headers.get("cache-control"), "no-store");
        traffic.push({ method, version: request.headers.get("mcp-protocol-version"),
          contentType: response.headers.get("content-type"), status: response.status });
        return response;
      },
    });
    const tool = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
    const before: number = authorizedCalls;
    try {
      await client.connect(transport, { timeout: 10_000 });
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(({ name }) => name), ["project_list", "document_search", "document_read", "comment_list"]);
      assert.ok(tools.every(({ annotations, inputSchema }) => annotations?.readOnlyHint && inputSchema.additionalProperties === false));
      const catalog = await tool("project_list");
      assert.deepEqual(catalog.structuredContent, { projects });
      assert.deepEqual(catalog.content, [{ type: "text", text: JSON.stringify({ projects }) }]);
      assert.deepEqual((await tool("document_search", { projectId, q: " page " })).structuredContent,
        { total: 1, results: [{ title: "Earlier revision", key: revision.key, kind: revision.kind,
          match: "text", revisionId: revision.id, snippet: "Page" }] });
      assert.deepEqual((await tool("document_read", revisionAddress())).structuredContent, revision);
      assert.deepEqual((await tool("comment_list", revisionAddress())).structuredContent, await access.commentList(revisionAddress()));
      const hidden = await tool("document_read", { ...revisionAddress(), projectId: hiddenId });
      const absent = await tool("document_read", { ...revisionAddress(), projectId: missingId });
      const expected = { error: { code: "PROJECT_NOT_FOUND", status: 404, message: "Project not found" } };
      assert.equal(hidden.isError, true);
      assert.deepEqual(hidden.content, [{ type: "text", text: JSON.stringify(expected) }]);
      assert.deepEqual(hidden.content, absent.content);
      const reads = toolReads;
      const invalid = await tool("document_read", { ...revisionAddress(), url: "https://unused.invalid/" });
      assert.equal(invalid.isError, true);
      const invalidArguments = [{ type: "text", text: JSON.stringify({
        error: { code: "INVALID_ARGUMENT", status: 400, message: "Invalid arguments" },
      }) }];
      assert.deepEqual(invalid.content, invalidArguments);
      assert.equal(toolReads, reads);
      for (const [name, limit, args, calls] of [
        ["project_list", 512, {}, projectQueries],
        ["document_search", 200, { projectId }, documentQueries],
      ] as const) {
        await t.test(`${mode} ${name} measures q in UTF-16 before trimming`, async () => {
          const schema = tools.find((entry) => entry.name === name)?.inputSchema.properties?.q;
          assert.ok(schema && typeof schema === "object" && !Array.isArray(schema));
          assert.equal(schema.maxLength, limit);
          const cyrillic = "я".repeat(limit);
          const supplementary = "😀".repeat(limit / 2);
          for (const q of [cyrillic, supplementary, ` ${cyrillic.slice(2)} `]) {
            const before = calls.length;
            assert.equal(q.length, limit);
            assert.notEqual((await tool(name, { ...args, q })).isError, true);
            assert.deepEqual(calls.slice(before), [q.trim()]);
          }
          for (const [label, q] of [
            ["Cyrillic +1", `${cyrillic}я`], ["Cyrillic +2", `${cyrillic}яя`],
            ["supplementary +1", `${supplementary}я`], ["supplementary +2", `${supplementary}😀`],
            ["padding +1", ` ${supplementary}`], ["padding +2", ` ${supplementary} `], ["NUL", "я\0"],
          ]) {
            const before = calls.length;
            const result = await tool(name, { ...args, q });
            assert.equal(result.isError, true, label);
            assert.deepEqual(result.content, invalidArguments, label);
            assert.equal(calls.length, before, label);
          }
        });
      }
      const unavailable = await tool("project_list", { q: "unavailable" });
      assert.equal(unavailable.isError, true);
      assert.deepEqual(unavailable.content, [{ type: "text", text: JSON.stringify({
        error: { code: "UNAVAILABLE", status: 503, message: "Service unavailable" },
      }) }]);
      await assert.rejects(tool("unknown_import_tool"), /Unknown tool/);
      assert.ok(traffic.some(({ method }) => method === (mode === "auto" ? "server/discover" : "initialize")));
      assert.ok(traffic.filter(({ method }) => method === "tools/call").every(({ version, contentType }) =>
        mode === "auto" ? version === "2026-07-28" && contentType?.startsWith("application/json")
          : version === "2025-11-25" && contentType?.startsWith("text/event-stream")), JSON.stringify({ mode, traffic }));
      assert.equal(authorizedCalls - before, traffic.filter(({ method }) => method).length);
      credentialsValid = false;
      await assert.rejects(tool("project_list"), /401|Unauthorized/);
    } finally {
      credentialsValid = true;
      await client.close();
    }
  }
});

function revisionAddress() {
  return { projectId, key: revision.key, revisionId: revision.id };
}
