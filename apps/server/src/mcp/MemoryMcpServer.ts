import { TLSSocket } from "node:tls";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { McpReadAccess, McpReadContext } from "../access/McpReadAccess.ts";
import { createMemoryMcpServer } from "./McpTools.ts";

type Endpoint = { appOrigin: string; trustedProxyAddress?: string };

export function registerMemoryMcp(app: FastifyInstance, access: McpReadAccess, endpoint: Endpoint) {
  const origin = new URL(endpoint.appOrigin);
  if (origin.protocol !== "https:" || endpoint.appOrigin !== origin.origin) {
    throw new Error("MCP requires an HTTPS origin");
  }
  const url = new URL("/mcp", origin);
  const contexts = new WeakMap<FastifyRequest, McpReadContext>();

  app.all(url.pathname, {
    exposeHeadRoute: false,
    async onRequest(request, reply) {
      reply.header("Cache-Control", "no-store");
      const { socket, headersDistinct: headers } = request.raw;
      if (!headers) return reply.code(403).send({ error: "Forbidden" });
      const tls = socket instanceof TLSSocket && socket.encrypted;
      const trustedTlsProxy = endpoint.trustedProxyAddress !== undefined &&
        socket.remoteAddress === endpoint.trustedProxyAddress &&
        headers["x-forwarded-proto"]?.length === 1 && headers["x-forwarded-proto"][0] === "https" &&
        headers["x-forwarded-host"]?.length === 1 && headers["x-forwarded-host"][0] === origin.host;
      if ((!tls && !trustedTlsProxy) || headers.host?.length !== 1 || headers.host[0] !== origin.host ||
          (headers.origin && (headers.origin.length !== 1 || headers.origin[0] !== origin.origin))) {
        return reply.code(403).send({ error: "Forbidden" });
      }
      if (request.method !== "POST") return reply.header("Allow", "POST").code(405).send();
      const context = await access.authenticate(request);
      if (!context) return reply.header("WWW-Authenticate", "Bearer").code(401).send({ error: "Unauthorized" });
      contexts.set(request, context);
    },
    errorHandler(error, _request, reply) {
      if (error.code === "FST_ERR_CTP_INVALID_JSON_BODY" || error.code === "FST_ERR_CTP_EMPTY_JSON_BODY") {
        return reply.code(400).send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      throw error;
    },
  }, async (request, reply) => {
    const context = contexts.get(request);
    if (!context) return reply.header("WWW-Authenticate", "Bearer").code(401).send({ error: "Unauthorized" });
    contexts.delete(request);
    if (Array.isArray(request.body)) {
      return reply.code(400).send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
    }

    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (value !== undefined && name !== "authorization" && name !== "cookie") {
        headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
    }
    const mcp = createMcpHandler(() => createMemoryMcpServer(context, request.log), {
      legacy: "stateless",
      maxSubscriptions: 0,
    });
    // The incoming message closes when its body finishes. Only an early response close ends the exchange.
    const exchange = new AbortController();
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) exchange.abort();
    });
    if (reply.raw.destroyed) exchange.abort();
    const webRequest = new Request(url, { method: request.method, headers, signal: exchange.signal });
    const response = await mcp.fetch(webRequest, { parsedBody: request.body });
    response.headers.set("Cache-Control", "no-store");
    return reply.send(response);
  });
}
