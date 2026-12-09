import { createReadStream } from "node:fs";
import type { ServerOptions } from "node:https";
import Fastify from "fastify";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { PoolConfig } from "pg";
import { z } from "zod";
import { ProjectId } from "@project-memory/contracts/ids";
import {
  CommentAnchor, DocumentKey, DocumentWrite, RevisionId,
} from "@project-memory/contracts/knowledge";
import { browserUser, editorService, readService } from "./demo.ts";
import { openKotlinFixture } from "./kotlin-fixture.ts";
import { openStore } from "./store.ts";

const demoBearer = "Bearer r0-demo-read";
const DocumentPath = z.strictObject({ projectId: ProjectId, key: DocumentKey });
const DocumentAddress = DocumentPath.extend({ revisionId: RevisionId.optional() });
const NewComment = z.strictObject({ anchor: CommentAnchor, body: z.string().trim().min(1) });
const notFound = { error: "Not found" };

type DemoOptions = { postgres?: PoolConfig; https?: ServerOptions; host?: string; allowedHosts?: readonly string[] };

export async function startDemo(port = 0, onMcp?: (event: object) => void, options: DemoOptions = {}) {
  const kotlin = await openKotlinFixture();
  const app = Fastify({ bodyLimit: 256_000, ...(options.https && { https: options.https }) });
  app.addHook("onClose", () => kotlin.close());
  const store = await openStore(kotlin.href, options.postgres).catch(async (error: unknown) => {
    await app.close();
    throw error;
  });
  app.addHook("onClose", () => store.close());
  app.addHook("onRequest", (request, reply, done) => {
    const host = request.headers.host;
    const origin = request.headers.origin;
    const allowed = host && (/^127\.0\.0\.1(?::\d+)?$/.test(host) ||
      options.allowedHosts?.includes(host.replace(/:\d+$/, "")));
    if (!allowed ||
        (origin !== undefined && origin !== `${request.protocol}://${host}`)) {
      void reply.code(403).send({ error: "Demo requires an allowed host and same-origin requests" });
      return;
    }
    done();
  });

  const staticFiles = [
    ["/", new URL("browser/index.html", import.meta.url), "text/html; charset=utf-8"],
    ["/map.js", new URL("browser/map.js", import.meta.url), "text/javascript; charset=utf-8"],
    ["/map.css", new URL("browser/map.css", import.meta.url), "text/css; charset=utf-8"],
    ["/mermaid.js", import.meta.resolve("mermaid/dist/mermaid.min.js"), "text/javascript; charset=utf-8"],
  ] as const;
  for (const [path, file, contentType] of staticFiles) {
    app.get(path, async (_request, reply) => reply.type(contentType).send(createReadStream(new URL(file))));
  }
  app.get(kotlin.path, async (_request, reply) => reply.type("text/html; charset=utf-8").send(kotlin.html()));

  app.get("/projects", () => store.list(browserUser));
  app.get("/projects/:projectId/documents/:key", async (request, reply) => {
    const path = DocumentPath.safeParse(request.params);
    const query = z.strictObject({ revisionId: RevisionId.optional() }).safeParse(request.query);
    if (!path.success || !query.success) return reply.code(400).send({ error: "Invalid document address" });
    const { projectId, key } = path.data;
    const { revisionId } = query.data;
    return await store.read(browserUser, projectId, key, revisionId) ?? reply.code(404).send(notFound);
  });
  app.get("/projects/:projectId/documents/:key/comments", async (request, reply) => {
    const input = DocumentPath.safeParse(request.params);
    if (!input.success) return reply.code(400).send({ error: "Invalid document address" });
    const { projectId, key } = input.data;
    return await store.comments(browserUser, projectId, key) ?? reply.code(404).send(notFound);
  });
  app.post("/comments", async (request, reply) => {
    const input = NewComment.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Invalid comment" });
    const comment = await store.addComment(browserUser, input.data.anchor, input.data.body);
    if (comment === undefined) return reply.code(404).send(notFound);
    if (comment === null) return reply.code(422).send({ error: "Quote is absent from the selected section of that revision" });
    return reply.code(201).send(comment);
  });
  app.post("/demo/revisions", async (request, reply) => {
    if (request.headers.authorization !== "Bearer r0-demo-edit") return reply.code(401).send();
    const input = DocumentWrite.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Invalid revision" });
    const result = await store.publish(editorService, input.data);
    if (!result) return reply.code(404).send(notFound);
    return reply.code({ accepted: 201, unchanged: 200, conflict: 409 }[result.status]).send(result);
  });

  const mcp = createMcpHandler(() => {
    const server = new McpServer({ name: "project-memory-r0", version: "0.0.0" });
    server.registerTool("project_list", { description: "List visible demo projects" },
      async () => ({ content: [{ type: "text", text: JSON.stringify(await store.list(readService)) }] }));
    server.registerTool("document_read", {
      description: "Read a demo document and its revision",
      inputSchema: DocumentAddress,
    }, async ({ projectId, key, revisionId }) => {
      const document = await store.read(readService, projectId, key, revisionId);
      return document
        ? { content: [{ type: "text", text: JSON.stringify(document) }] }
        : { isError: true, content: [{ type: "text", text: notFound.error }] };
    });
    return server;
  }, { legacy: "stateless" });
  app.route({
    method: ["GET", "POST", "DELETE"],
    url: "/mcp",
    async handler(request, reply) {
      if (request.headers.authorization !== demoBearer) {
        return reply.code(401).header("WWW-Authenticate", "Bearer").send();
      }
      const requestHeaders = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value !== undefined) requestHeaders.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const webRequest = new Request(`${request.protocol}://${request.headers.host}/mcp`, {
        method: request.method, headers: requestHeaders,
      });
      const response = await mcp.fetch(webRequest, { parsedBody: request.body });
      const body = request.body as { method?: string; params?: { protocolVersion?: string } } | undefined;
      onMcp?.({
        http: request.method, method: body?.method,
        version: requestHeaders.get("mcp-protocol-version") ?? body?.params?.protocolVersion ?? null,
        status: response.status, session: response.headers.has("mcp-session-id"),
      });
      return reply.send(response);
    },
  });
  try {
    const version = await store.version();
    const base = await app.listen({ host: options.host ?? "127.0.0.1", port });
    return { base, version, close: () => app.close() };
  } catch (error) {
    await app.close();
    throw error;
  }
}
