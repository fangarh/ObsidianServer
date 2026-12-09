import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Agent, request } from "node:http";
import { createServer } from "node:https";
import { extname, join } from "node:path";

const origin = new URL(process.env.APP_ORIGIN);
const webDist = process.env.R1_WEB_DIST;
const webIndex = webDist && readFileSync(join(webDist, "index.html"));
const checkProjectPageAccess = process.env.R2_CHECK_PROJECT_PAGE_ACCESS === "true";
const enableLocalMcp = process.env.R41_LOCAL_MCP === "true";
const upstreamAgent = new Agent({ keepAlive: true });
const upstreamOriginHeaders = {
  host: origin.host,
  "x-forwarded-host": origin.host,
  "x-forwarded-proto": "https",
};
const upstreamPath = /^\/(?:api|auth|health)(?:\/|$)/;
const projectPage = /^\/projects\/[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/;
const assetTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".json", "application/json"],
  [".webmanifest", "application/manifest+json"],
  [".svg", "image/svg+xml"],
  [".ico", "image/x-icon"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".txt", "text/plain; charset=utf-8"],
]);
const connectionHeaders = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
];

function endToEndHeaders(headers) {
  const result = { ...headers };
  const extra = (headers.connection ?? "").toLowerCase().split(",").map((name) => name.trim());
  for (const name of [...connectionHeaders, ...extra]) delete result[name];
  return result;
}

function badGateway(outgoing) {
  if (outgoing.destroyed) return;
  if (outgoing.headersSent) outgoing.destroy();
  else outgoing.writeHead(502, { "cache-control": "no-store" }).end();
}

function requestUpstream(outgoing, { path, method, headers }, onResponse) {
  const upstream = request({
    hostname: "server", port: 3000, path, method, headers,
    agent: upstreamAgent, timeout: 10_000,
  }, onResponse);
  upstream.on("timeout", () => upstream.destroy());
  upstream.on("error", () => badGateway(outgoing));
  outgoing.on("close", () => {
    if (!outgoing.writableFinished) upstream.destroy();
  });
  return upstream;
}

function proxyUpstream(incoming, outgoing, mcp = false) {
  const headers = endToEndHeaders(incoming.headers);
  if (mcp) {
    // These are end-to-end inputs to the MCP policy even if a client names them in Connection.
    for (const name of ["origin", "accept", "mcp-protocol-version", "authorization", "cookie"]) {
      const values = incoming.headersDistinct[name];
      if (values) headers[name] = values;
    }
  }
  delete headers.forwarded;
  for (const name of Object.keys(headers)) {
    if (name.startsWith("x-forwarded-")) delete headers[name];
  }
  Object.assign(headers, upstreamOriginHeaders);

  const upstream = requestUpstream(outgoing, { path: incoming.url, method: incoming.method, headers }, (response) => {
    outgoing.writeHead(response.statusCode, endToEndHeaders(response.headers));
    response.on("error", (error) => outgoing.destroy(error));
    response.pipe(outgoing);
  });
  incoming.pipe(upstream);
}

function assetPath(pathname) {
  if (!pathname.startsWith("/")) return;
  try {
    const segments = pathname.slice(1).split("/").map(decodeURIComponent);
    if (segments.some((part) => !part || part.startsWith(".") || /[\/\\\x00]/.test(part))) return;
    return segments.join("/");
  } catch {
    return;
  }
}

function sendFile(outgoing, body, contentType, cacheControl, status = 200) {
  outgoing.writeHead(status, {
    "content-type": contentType,
    "content-length": body.length,
    "cache-control": cacheControl,
    "x-content-type-options": "nosniff",
  }).end(body);
}

function sendWebIndex(outgoing, status = 200) {
  sendFile(outgoing, webIndex, "text/html; charset=utf-8", "no-store", status);
}

function serveProjectPage(incoming, outgoing, pathname) {
  const headers = { ...upstreamOriginHeaders };
  if (incoming.headers.cookie) headers.cookie = incoming.headers.cookie;

  const lookup = requestUpstream(outgoing, { path: `/api/v1${pathname}`, method: "HEAD", headers }, (response) => {
    response.on("error", () => badGateway(outgoing));
    response.on("end", () => {
      if (outgoing.destroyed) return;
      const { statusCode } = response;
      // The signed-out shell offers login and preserves the current browser URL.
      if (statusCode === 200 || statusCode === 401) sendWebIndex(outgoing);
      else if (statusCode === 404) sendWebIndex(outgoing, 404);
      else badGateway(outgoing);
    });
    response.resume();
  });
  lookup.end();
}

async function serveWeb(incoming, outgoing, pathname) {
  if (incoming.method !== "GET" && incoming.method !== "HEAD") {
    outgoing.writeHead(405, { allow: "GET, HEAD" }).end();
    return;
  }
  if (pathname === "/") {
    sendWebIndex(outgoing);
    return;
  }
  if (projectPage.test(pathname)) {
    if (checkProjectPageAccess) serveProjectPage(incoming, outgoing, pathname);
    else sendWebIndex(outgoing);
    return;
  }

  const asset = assetPath(pathname);
  const contentType = asset && assetTypes.get(extname(asset).toLowerCase());
  if (contentType) {
    try {
      const body = await readFile(join(webDist, asset));
      sendFile(outgoing, body, contentType, "no-cache");
      return;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) throw error;
    }
  }
  outgoing.writeHead(404, { "cache-control": "no-store" }).end();
}

const gateway = createServer({
  cert: readFileSync("/r1-tls/server.pem"),
  key: readFileSync("/r1-tls/server.key"),
}, (incoming, outgoing) => {
  const pathname = incoming.url.split("?", 1)[0];
  if (enableLocalMcp && pathname === "/mcp") {
    const hosts = incoming.headersDistinct.host;
    if (hosts?.length !== 1 || hosts[0] !== origin.host) {
      outgoing.writeHead(403, { "cache-control": "no-store", "content-type": "application/json" })
        .end(JSON.stringify({ error: "Forbidden" }));
      return;
    }
    proxyUpstream(incoming, outgoing, true);
    return;
  }
  if (!webDist || upstreamPath.test(pathname)) {
    proxyUpstream(incoming, outgoing);
    return;
  }
  serveWeb(incoming, outgoing, pathname).catch((error) => {
    console.error("R1 gateway could not serve the web bundle", error);
    if (outgoing.headersSent) outgoing.destroy();
    else outgoing.writeHead(500).end();
  });
});

const clients = new Set();
gateway.on("connection", (socket) => {
  clients.add(socket);
  socket.once("close", () => clients.delete(socket));
});

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;

  // Bound the drain time for both HTTP requests and unfinished TLS handshakes.
  const deadline = setTimeout(() => {
    for (const socket of clients) socket.destroy();
  }, 5000).unref();
  gateway.close((error) => {
    clearTimeout(deadline);
    upstreamAgent.destroy();
    if (error) {
      console.error("R1 gateway shutdown failed", error);
      process.exitCode = 1;
    }
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
gateway.listen(8443, "0.0.0.0");
