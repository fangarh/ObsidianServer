import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { createLoopbackTls } from "../../../tools/r0-identity/tls.ts";
import { HermesClient, HermesError, hermesTimeoutMs } from "../src/analysis/HermesClient.ts";

const callId = "1b866443-c4e7-4e84-9d0a-71d808ad6aad";
const model = "hermes-fixture";
const id = "chatcmpl-fixture";
const completion = (content: string, finishReason = "stop") => JSON.stringify({
  id, object: "chat.completion", model, choices: [{ finish_reason: finishReason, message: { role: "assistant", content } }],
});
const responseHeaders = { "content-type": "application/json", "x-hermes-completed": "true", "x-hermes-session-id": callId };

function hermesError(reason: HermesError["reason"], completionId?: string) {
  return (error: unknown) => error instanceof HermesError && error.reason === reason && error.completionId === completionId;
}

test("Hermes HTTPS transport", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "obsidian-hermes-client-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tls = createLoopbackTls(directory);
  const originalCAs = getCACertificates();
  const calls: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[] = [];
  let respond = (response: ServerResponse) => {
    response.writeHead(200, responseHeaders).end(completion("Готово ✓"));
  };
  const server = createServer(tls.server, (incoming, response) => {
    let body = "";
    incoming.setEncoding("utf8");
    incoming.on("data", (value: string) => { body += value; });
    incoming.on("end", () => {
      calls.push({ method: incoming.method, url: incoming.url, headers: incoming.headers, body });
      respond(response);
    });
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    setDefaultCACertificates(originalCAs);
    await new Promise<void>((complete) => {
      server.close(() => complete());
      server.closeAllConnections();
    });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = new URL(`https://127.0.0.1:${address.port}/v1/chat/completions`);
  const client = new HermesClient(endpoint, "fixture-key", model);
  const complete = () => client.complete(callId, "System prompt", "Hallo, мир");

  await t.test("verifies the certificate and keeps the completion request and receipt", async (t) => {
    t.mock.method(globalThis, "fetch", () => assert.fail("Hermes must use its own HTTPS deadline"));
    await assert.rejects(complete(), hermesError("analysis_failed"));
    assert.equal(calls.length, 0);
    setDefaultCACertificates([...originalCAs, tls.ca]);
    assert.deepEqual(await complete(), { completionId: id, text: "Готово ✓" });
    assert.equal(calls.length, 1);
    const [{ method, url, headers, body }] = calls;
    assert.equal(method, "POST");
    assert.equal(url, endpoint.pathname);
    assert.equal(headers.authorization, "Bearer fixture-key");
    assert.equal(headers["content-type"], "application/json");
    assert.equal(headers["content-length"], String(Buffer.byteLength(body)));
    assert.equal(headers["idempotency-key"], callId);
    assert.equal(headers["x-hermes-session-id"], callId);
    assert.deepEqual(JSON.parse(body), { model, stream: false, model_options: { reasoning_effort: "none" },
      messages: [{ role: "system", content: "System prompt" }, { role: "user", content: "Hallo, мир" }] });
  });

  await t.test("uses the same total deadline before headers and during an unfinished body", async (t) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const clock = t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
      assert.equal(milliseconds, hermesTimeoutMs);
      return timeout(250);
    });
    const before = calls.length;
    for (const sendHeaders of [false, true]) {
      const closed = Promise.withResolvers<void>();
      respond = (response) => {
        response.once("close", closed.resolve);
        if (sendHeaders) response.writeHead(200, responseHeaders).write("{");
      };
      await assert.rejects(complete(), hermesError("analysis_timeout"));
      await closed.promise;
    }
    assert.equal(calls.length - before, 2);
    assert.equal(clock.mock.callCount(), 2);
  });

  await t.test("rejects redirects and errors without following or retrying", async () => {
    const before = calls.length;
    for (const status of [307, 503]) {
      respond = (response) => { response.writeHead(status, { Location: "/unexpected" }).end(); };
      await assert.rejects(complete(), hermesError("analysis_failed"));
    }
    assert.deepEqual(calls.slice(before).map(({ url }) => url), [endpoint.pathname, endpoint.pathname]);
  });

  await t.test("checks UTF-8 bytes, response schema and completion errors", async () => {
    const before = calls.length;
    await assert.rejects(client.complete(callId, "", "é".repeat(48_000)), hermesError("invalid_analysis_output"));
    assert.equal(calls.length, before);
    for (const body of [completion("é".repeat(64_000)), Buffer.from([0xc3, 0x28]), "not JSON"]) {
      respond = (response) => { response.writeHead(200, responseHeaders).end(body); };
      await assert.rejects(complete(), hermesError("invalid_analysis_output"));
    }
    respond = (response) => {
      response.writeHead(200, { ...responseHeaders, "x-hermes-session-id": "foreign" }).end(completion("Text"));
    };
    await assert.rejects(complete(), hermesError("invalid_analysis_output", id));
    respond = (response) => { response.writeHead(200, responseHeaders).end(completion("Error", "error")); };
    await assert.rejects(complete(), hermesError("analysis_failed", id));
  });
});
