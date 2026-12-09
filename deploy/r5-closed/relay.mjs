import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";

const route = process.argv[2];
const options = {
  worker: { host: "server", port: 3000,
    path: /^\/internal\/ci\/(?:claim|runs\/[0-9a-f-]{36}\/result|pr-reviews\/(?:claim|[0-9a-f-]{36}\/result))$/u,
    timeout: 125_000 },
  hermes: { host: "127.0.0.1", port: 8642, path: /^\/v1\/chat\/completions$/u, timeout: 485_000 },
}[route];
if (!options) throw new Error("Unknown relay route");

createServer({ key: readFileSync("/tls/server.key"), cert: readFileSync("/tls/server.pem") }, (incoming, outgoing) => {
  if (incoming.method !== "POST" || !options.path.test(incoming.url)) {
    outgoing.writeHead(404).end();
    return;
  }
  const headers = { ...incoming.headers };
  delete headers.cookie;
  delete headers.host;
  delete headers.connection;
  const upstream = request({
    hostname: options.host, port: options.port, path: incoming.url,
    method: "POST", headers, timeout: options.timeout,
  }, (response) => {
    outgoing.writeHead(response.statusCode, response.headers);
    response.on("error", () => outgoing.destroy());
    response.pipe(outgoing);
  });
  upstream.on("timeout", () => upstream.destroy());
  upstream.on("error", () => {
    if (!outgoing.headersSent) outgoing.writeHead(502).end();
    else outgoing.destroy();
  });
  outgoing.once("close", () => { if (!outgoing.writableFinished) upstream.destroy(); });
  incoming.pipe(upstream);
}).listen(8643, "0.0.0.0");
