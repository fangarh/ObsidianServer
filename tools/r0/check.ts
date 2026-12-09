import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { DocumentComment, DocumentRevision, DocumentWriteResult } from "@project-memory/contracts/knowledge";
import { RunKey } from "@project-memory/contracts/runs";
import { architectureKey, bookCommit, bookId, demoDocuments, hiddenId, oldQuote } from "./demo.ts";
import { startDemo } from "./server.ts";

const external = process.argv[2] ? new URL(process.argv[2]) : undefined;
if (external && (external.protocol !== "http:" || external.hostname !== "127.0.0.1" ||
  external.username || external.password || external.pathname !== "/" || external.search || external.hash)) {
  throw new Error("Use a fresh loopback demo URL, e.g. http://127.0.0.1:38742/");
}
const trace: object[] = [];
const server = external ? undefined : await startDemo(0, (event) => trace.push(event));
const base = external?.origin ?? server!.base;
const path = `/projects/${bookId}/documents/${architectureKey}`;
const deniedPath = `/projects/${hiddenId}/documents/${architectureKey}`;
const expectedProjectList = [{ id: bookId, name: "BookReader" }];
const mcpUrl = new URL("/mcp", base);
const authorization = "Bearer r0-demo-read";

async function json(path: string, status = 200, init?: RequestInit) {
  const response = await fetch(new URL(path, base), { ...init, signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, status, `${init?.method ?? "GET"} ${path}`);
  return response.json();
}

function post(payload: unknown, authorization?: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization && { authorization }) },
    body: JSON.stringify(payload),
  };
}

async function verifyMcp(mode: "auto" | "legacy", current: DocumentRevision, previous: DocumentRevision) {
  const client = new Client({ name: "r0-protocol-check", version: "0.0.0" }, { versionNegotiation: { mode } });
  const traffic: Array<{ method: string | null; version: string | null; session: boolean }> = [];
  const transport = new StreamableHTTPClientTransport(mcpUrl, {
    requestInit: { headers: { authorization } },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const method = request.method === "POST" ? (await request.clone().json()).method : null;
      const response = await fetch(request);
      traffic.push({
        method,
        version: request.headers.get("mcp-protocol-version"),
        session: response.headers.has("mcp-session-id"),
      });
      return response;
    },
  });
  async function tool(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(Array.isArray(result.content));
    const item = result.content[0];
    assert.equal(item?.type, "text");
    return { error: result.isError === true, text: item.text as string };
  }
  try {
    await client.connect(transport, { timeout: 10_000 });
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name }) => name).sort(), ["document_read", "project_list"]);
    assert.deepEqual(JSON.parse((await tool("project_list")).text), expectedProjectList);
    for (const [expected, revisionId] of [[current, undefined], [previous, previous.id]] as const) {
      const result = await tool("document_read", { projectId: bookId, key: architectureKey, revisionId });
      assert.equal(result.error, false);
      assert.deepEqual(JSON.parse(result.text), expected);
    }
    const hidden = await tool("document_read", { projectId: hiddenId, key: architectureKey });
    assert.deepEqual(hidden, { error: true, text: "Not found" });
    const version = mode === "auto" ? "2026-07-28" : "2025-11-25";
    assert.ok(traffic.some((entry) => entry.method === (mode === "auto" ? "server/discover" : "initialize")));
    assert.deepEqual(traffic.filter((entry) => entry.method === "tools/call").map((entry) => entry.version),
      Array(4).fill(version));
    assert.ok(traffic.every((entry) => !entry.session));
    console.log(`MCP ${version}: tools/list, current and previous document, hidden project denied, no session`);
  } finally {
    await client.close();
  }
}

try {
  assert.deepEqual(await json("/projects"), expectedProjectList);
  const original = DocumentRevision.parse(await json(path));
  assert.ok(original.markdown.includes(oldQuote), "Use a fresh server before running checks");
  const fixture = original.markdown.match(/\[Демообъявление Kotlin\]\((\/demo\/kotlin\/([a-f0-9]{40})\/ReaderActivity\.kt)#L(\d+)\)/);
  assert.ok(fixture, "Architecture must link to the committed Kotlin fixture");
  const source = await fetch(new URL(fixture[1], base));
  assert.equal(source.status, 200);
  const sourceHtml = await source.text();
  assert.ok(sourceHtml.includes(`id="commit">${fixture[2]}`));
  assert.ok(sourceHtml.includes(`id="L${fixture[3]}"`) && sourceHtml.includes("<code>class ReaderActivity {</code>"));
  assert.equal((await fetch(new URL(fixture[1].replace(fixture[2], "0".repeat(40)), base))).status, 404);
  assert.deepEqual(await json(deniedPath, 404), { error: "Not found" });
  assert.deepEqual(await json(deniedPath + "/comments", 404), { error: "Not found" });
  assert.deepEqual(await json(path + `?projectId=${hiddenId}`, 400), { error: "Invalid document address" });
  for (const note of (await demoDocuments()).filter(({ origin }) => origin === "vault-import")) {
    const imported = DocumentRevision.parse(await json(`/projects/${bookId}/documents/${note.key}`));
    assert.equal(imported.markdown, note.markdown);
    assert.deepEqual(imported.sources, note.sources);
  }
  console.log("HTTP: 2 vault notes byte-equivalent as UTF-8 text, hidden project absent/404");

  const { id, previousRevisionId: _, ...originalContent } = original;
  const write = {
    ...originalContent,
    expectedRevisionId: id,
    markdown: original.markdown.replace(oldQuote, "Позиция читается после восстановления сеанса."),
  };
  const editor = "Bearer r0-demo-edit";
  await json("/demo/revisions", 404, post({ ...write, origin: "vault-import" }, editor));
  await json("/demo/revisions", 404, post({ ...write, kind: "overview" }, editor));
  await json("/demo/revisions", 404, post({ ...write, key: "index" }, editor));
  await json("/demo/revisions", 404, post({ ...write, projectId: hiddenId }, editor));
  const next = DocumentWriteResult.parse(await json("/demo/revisions", 201, post(write, editor)));
  assert.equal(next.status, "accepted");
  assert.equal(next.revision.previousRevisionId, id);
  assert.deepEqual(
    await json("/demo/revisions", 200, post(write, editor)),
    { status: "unchanged", revision: next.revision },
  );
  assert.deepEqual(
    await json("/demo/revisions", 409, post({ ...write, markdown: "Конкурирующий текст" }, editor)),
    { status: "conflict", currentRevisionId: next.revision.id },
  );

  const body = "Уточнить поведение после перезапуска.";
  const anchor = { projectId: bookId, key: architectureKey, revisionId: id, section: { id: "flow", quote: oldQuote } };
  await json("/comments", 422, post({ anchor: { ...anchor, revisionId: next.revision.id }, body }));
  await json("/comments", 404, post({ anchor: { ...anchor, projectId: hiddenId }, body }));
  const comment = DocumentComment.parse(await json("/comments", 201, post({ anchor, body })));
  assert.deepEqual(comment.anchor, anchor);
  assert.deepEqual(await json(path + "/comments"), [comment]);
  assert.deepEqual(await json(path + `?revisionId=${id}`), original);
  assert.deepEqual(await json(path), next.revision);
  console.log(`HTTP: accepted, unchanged, conflict; comment ${comment.id} on ${id}; current ${next.revision.id}`);

  assert.equal((await fetch(mcpUrl)).status, 401);
  assert.equal((await fetch(mcpUrl, { headers: { authorization, origin: "http://example.test" } })).status, 403);
  await verifyMcp("auto", next.revision, original);
  await verifyMcp("legacy", next.revision, original);
  const run = { projectId: bookId, profileVersion: "1", mode: "pr-review", snapshot: {
    pullRequestId: "7", baseSha: bookCommit, headSha: "a".repeat(40),
  } };
  assert.deepEqual(RunKey.parse(run), RunKey.parse(JSON.parse(JSON.stringify(run))));
  assert.notDeepEqual(RunKey.parse(run), RunKey.parse({ ...run, snapshot: { ...run.snapshot, baseSha: "b".repeat(40) } }));
  assert.equal(RunKey.safeParse({ ...run, snapshot: { pullRequestId: "7", headSha: bookCommit } }).success, false);
  console.log("RunKey: retry preserves identity; changing PR base changes identity; base SHA required");
  if (server) {
    console.log(server.version);
    console.log("MCP wire:", JSON.stringify(trace));
  }
} finally {
  await server?.close();
}
