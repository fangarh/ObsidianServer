import { createServer, request } from 'node:http';

const routes = new Set(['GET /health', 'GET /v1/models', 'POST /v1/chat/completions']);
const requestHeaderNames = ['authorization', 'accept', 'content-type', 'content-length'];
const responseHeaderNames = ['content-type', 'cache-control'];

const selectHeaders = (headers, names) => Object.fromEntries(
  names.filter((name) => headers[name] !== undefined).map((name) => [name, headers[name]]),
);

const relay = createServer({ headersTimeout: 10_000, requestTimeout: 60_000 }, (incoming, outgoing) => {
  if (!routes.has(`${incoming.method} ${incoming.url}`)) {
    outgoing.writeHead(404, { 'content-type': 'application/json' });
    outgoing.end('{"error":"Route unavailable"}');
    return;
  }

  const upstream = request({
    socketPath: '/run/qwen/api.sock',
    method: incoming.method,
    path: incoming.url,
    headers: selectHeaders(incoming.headers, requestHeaderNames),
    agent: false,
  }, (reply) => {
    outgoing.writeHead(reply.statusCode, selectHeaders(reply.headers, responseHeaderNames));
    reply.once('error', () => outgoing.destroy());
    reply.pipe(outgoing);
  });

  upstream.setTimeout(890_000, () => upstream.destroy());
  upstream.once('error', () => {
    if (outgoing.headersSent) {
      outgoing.destroy();
      return;
    }
    outgoing.writeHead(502, { 'content-type': 'application/json' });
    outgoing.end('{"error":"Local Qwen API unavailable"}');
  });
  outgoing.once('close', () => {
    if (!outgoing.writableFinished) upstream.destroy();
  });
  incoming.once('error', () => upstream.destroy());
  incoming.pipe(upstream);
});

relay.listen(18086, '0.0.0.0');
