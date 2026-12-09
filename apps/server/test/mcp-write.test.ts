import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ProjectId } from "@project-memory/contracts/ids";
import { RevisionId } from "@project-memory/contracts/knowledge";
import Fastify from "fastify";
import { createLoopbackTls } from "../../../tools/r0-identity/tls.ts";
import type { McpReadContext, McpReadPrincipal, ProposeInput, PublishInput, WriteReceipt } from "../src/access/McpReadAccess.ts";
import { McpWriteError } from "../src/access/McpWriteError.ts";
import { ProjectError } from "../src/access/ProjectAccessPolicy.ts";
import { registerMemoryMcp } from "../src/mcp/MemoryMcpServer.ts";

const projectId = ProjectId.parse("7bf44cab-6302-4c8f-a569-aa34892be005");
const baseRevisionId = RevisionId.parse("315ff9e7-917b-43f4-853f-a1546abd1d48");
const proposalRevisionId = RevisionId.parse("d7cdeb2b-31db-4c2b-bafa-9d004f2b77de");
const userId = "efa6d4c6-f90a-4f61-8ea7-51c90d60ec2f";
const grantId = "bfbbad95-c4b4-4304-b4b2-94d8c3012c98";
const readNames = ["project_list", "document_search", "document_read", "comment_list"];

test("R4.1 write tools advertise the current scope and validate every call over HTTPS", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "project-memory-mcp-write-"));
  const previousCa = getCACertificates("default");
  const tls = createLoopbackTls(directory);
  setDefaultCACertificates([...previousCa, tls.ca]);
  const app = Fastify({ https: tls.server });
  t.after(async () => {
    await app.close();
    setDefaultCACertificates(previousCa);
    await rm(directory, { recursive: true, force: true });
  });
  const origin = "https://127.0.0.1:3444";
  const proposalCalls: ProposeInput[] = [];
  const publicationCalls: PublishInput[] = [];
  let principal: McpReadPrincipal = { kind: "user", userId };
  let maintainer = true;
  let conflictRevisionId: WriteReceipt["revisionId"] | null | undefined;

  function assertAllowed(action: "document:propose" | "document:publish") {
    if (principal.kind === "user" ? !maintainer : principal.action !== action) throw new ProjectError(403, "Private diagnostic");
  }

  const access: McpReadContext = {
    get principal() { return principal; },
    async projectList() {
      if (principal.kind === "service" && principal.action !== "read") throw new ProjectError(403, "Forbidden");
      return { projects: [] };
    },
    async documentSearch() { assert.fail("Unexpected document search"); },
    async documentRead() { assert.fail("Unexpected document read"); },
    async documentHead() { assert.fail("Unexpected document head read"); },
    async commentList() { assert.fail("Unexpected comment list"); },
    async listWriteTools() {
      if (principal.kind === "user") return maintainer ? ["document_propose", "document_publish"] : [];
      switch (principal.action) {
        case "read": return [];
        case "document:propose": return ["document_propose"];
        case "document:publish": return ["document_publish"];
        default: return [];
      }
    },
    async propose(input) {
      proposalCalls.push(input);
      assertAllowed("document:propose");
      if (principal.kind === "service" && input.authorUserId !== undefined) throw new McpWriteError("INVALID_ARGUMENT");
      const result = { status: "accepted", revisionId: proposalRevisionId, revisionStatus: "proposed", markdown: input.markdown } as const;
      return result;
    },
    async publish(input) {
      publicationCalls.push(input);
      assertAllowed("document:publish");
      if (conflictRevisionId !== undefined) throw new McpWriteError("REVISION_CONFLICT", conflictRevisionId);
      return { status: "unchanged", revisionId: baseRevisionId, revisionStatus: "published" };
    },
    async previewImport() { assert.fail("Unexpected import preview"); },
    async applyImport() { assert.fail("Unexpected import application"); },
  };
  registerMemoryMcp(app, { async authenticate() { return access; } }, { appOrigin: origin });
  await app.listen({ host: "127.0.0.1", port: 3444 });

  const client = new Client({ name: "r41-write-contract", version: "0.0.0" });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin)), { timeout: 10_000 });
  const names = async () => (await client.listTools()).tools.map(({ name }) => name);
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });

  async function expectError(name: string, args: Record<string, unknown>, error: Record<string, unknown>) {
    const result = await call(name, args);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify({ error }) }]);
  }
  const invalid = { code: "INVALID_ARGUMENT", status: 400, message: "Invalid arguments" };
  const forbidden = { code: "FORBIDDEN", status: 403, message: "Forbidden" };
  const scope = { projectId: projectId.toUpperCase(), key: "architecture/backend", expectedRevisionId: baseRevisionId.toUpperCase() };
  const markdown = "  # Текст 😀\r\n\r\n  \n";
  const proposal = { ...scope, kind: "architecture", markdown, authorUserId: userId.toUpperCase() };
  const publication = { ...scope, proposalRevisionId: proposalRevisionId.toUpperCase() };

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name), [...readNames, "document_propose", "document_publish"]);
  for (const [tool, destructiveHint] of [[tools[4], false], [tools[5], true]] as const) {
    assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint, idempotentHint: true, openWorldHint: false });
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.inputSchema.required?.includes("expectedRevisionId"));
    assert.doesNotMatch(JSON.stringify(tool), new RegExp(projectId));
  }
  const accepted: WriteReceipt = { status: "accepted", revisionId: proposalRevisionId, revisionStatus: "proposed" };
  const proposed = await call("document_propose", proposal);
  assert.deepEqual(proposed.structuredContent, accepted);
  assert.deepEqual(proposed.content, [{ type: "text", text: JSON.stringify(accepted) }]);
  assert.deepEqual(proposalCalls[0], { ...proposal, projectId, expectedRevisionId: baseRevisionId, authorUserId: userId });
  assert.notEqual((await call("document_propose", { ...proposal, expectedRevisionId: null })).isError, true);
  assert.equal(proposalCalls[1].expectedRevisionId, null);
  assert.deepEqual((await call("document_publish", publication)).structuredContent,
    { status: "unchanged", revisionId: baseRevisionId, revisionStatus: "published" });
  assert.deepEqual(publicationCalls[0], { ...publication, projectId, expectedRevisionId: baseRevisionId, proposalRevisionId });

  const before = proposalCalls.length;
  for (const patch of [
    { expectedRevisionId: undefined }, { expectedRevisionId: "invalid" }, { projectId: "invalid" }, { authorUserId: "invalid" },
    { markdown: "left\0right" }, { markdown: "left\uD800right" }, { markdown: "left\uDC00right" },
    { origin: "manual" }, { sectionId: "part" }, { sources: [] }, { key: "architecture%2Fbackend" },
  ]) await expectError("document_propose", { ...proposal, ...patch }, invalid);
  assert.equal(proposalCalls.length, before);
  await expectError("document_publish", { ...publication, proposalRevisionId: null }, invalid);
  await expectError("document_publish", { ...publication, markdown }, invalid);
  assert.equal(publicationCalls.length, 1);

  for (const currentRevisionId of [baseRevisionId, null]) {
    conflictRevisionId = currentRevisionId;
    await expectError("document_publish", publication,
      { code: "REVISION_CONFLICT", status: 409, message: "Revision conflict", currentRevisionId });
  }
  maintainer = false;
  assert.deepEqual(await names(), readNames);
  await expectError("document_propose", proposal, forbidden);
  assert.equal(proposalCalls.length, before + 1);
  const service = { kind: "service", grantId, projectId } as const;
  principal = { ...service, action: "read" };
  assert.deepEqual(await names(), readNames);
  await expectError("document_publish", publication, forbidden);
  const { authorUserId: _author, ...serviceProposal } = proposal;
  principal = { ...service, action: "document:propose" };
  assert.deepEqual(await names(), ["document_propose"]);
  await expectError("document_propose", proposal, invalid);
  assert.deepEqual((await call("document_propose", serviceProposal)).structuredContent, accepted);
  await expectError("document_publish", publication, forbidden);
  principal = { ...service, action: "document:publish" };
  assert.deepEqual(await names(), ["document_publish"]);
  await expectError("project_list", {}, forbidden);
  await expectError("document_propose", serviceProposal, forbidden);
});
