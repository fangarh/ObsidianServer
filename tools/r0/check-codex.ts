import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { DocumentRevision } from "@project-memory/contracts/knowledge";
import { architectureKey, bookId, hiddenId } from "./demo.ts";
import { startDemo } from "./server.ts";

const serverName = "r0_demo";
function installedCodex() {
  if (process.platform !== "win32") return "codex";
  const npmEntry = join(process.env.APPDATA ?? "", "npm/node_modules/@openai/codex/bin/codex.js");
  const resolve = createRequire(npmEntry).resolve;
  const pkg = resolve(`@openai/codex-win32-${process.arch}/package.json`);
  const cpu = process.arch === "arm64" ? "aarch64" : "x86_64";
  return join(dirname(pkg), "vendor", `${cpu}-pc-windows-msvc`, "bin", "codex.exe");
}
const executable = process.argv[2] ?? installedCodex();
const temp = await realpath(tmpdir());
const configHome = await mkdtemp(join(temp, "project-memory-r0-codex-"));
const trace: object[] = [];
const server = await startDemo(0, (event) => trace.push(event));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|comspec|temp|tmp|pathext)$/i.test(key)),
);
const codex = spawn(executable, ["app-server",
  "-c", `mcp_servers.${serverName}.url="${server.base}/mcp"`,
  "-c", `mcp_servers.${serverName}.http_headers={ Authorization = "Bearer r0-demo-read" }`,
  "-c", "analytics.enabled=false",
  "-c", 'cli_auth_credentials_store="file"',
  "-c", 'mcp_oauth_credentials_store="file"',
  "-c", 'model_provider="r0_loopback"',
  "-c", `model_providers.r0_loopback={name="R0 loopback",base_url="${server.base}/offline-model"}`,
], { env: { ...env, CODEX_HOME: configHome }, windowsHide: true });

type Reply = { id?: number; result?: unknown; error?: unknown };
const pending = new Map<number, (message: Reply) => void>();
let id = 0;
let stderr = "";
let processError: Error | undefined;
codex.on("error", (error) => { processError = error; });
codex.stdin.on("error", (error) => { processError = error; });
codex.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
createInterface({ input: codex.stdout }).on("line", (line) => {
  const message: Reply = JSON.parse(line);
  if (message.id !== undefined) pending.get(message.id)?.(message);
});

async function rpc(method: string, params: object | undefined) {
  const requestId = ++id;
  const { promise, resolve, reject } = Promise.withResolvers<Reply>();
  const timer = setTimeout(() => reject(processError ?? new Error(`Timed out: ${method}`)), 15_000);
  pending.set(requestId, resolve);
  try {
    codex.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
    const reply = await promise;
    if (reply.error) throw new Error(`${method}: ${JSON.stringify(reply.error)}`);
    return reply.result;
  } finally {
    clearTimeout(timer);
    pending.delete(requestId);
  }
}

try {
  const init = await rpc("initialize", {
    clientInfo: { name: "project-memory-r0", title: null, version: "0.0.0" },
    capabilities: { experimentalApi: true, requestAttestation: false },
  }) as { userAgent: string };
  codex.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n');
  const { thread } = await rpc("thread/start", {
    ephemeral: true, cwd: configHome, model: "r0-local-only",
  }) as { thread: { id: string } };
  const { data } = await rpc("mcpServerStatus/list", {
    threadId: thread.id, serverName,
  }) as { data: Array<{ name: string; tools: object; toolsError: string | null }> };
  const configured = data.find(({ name }) => name === serverName);
  assert.ok(configured, "Codex did not discover the loopback MCP server");
  assert.equal(configured.toolsError, null);
  assert.deepEqual(Object.keys(configured.tools).sort(), ["document_read", "project_list"]);

  function read(projectId: string) {
    return rpc("mcpServer/tool/call", {
      threadId: thread.id, server: serverName, tool: "document_read",
      arguments: { projectId, key: architectureKey },
    }) as Promise<{ result?: { content?: Array<{ text?: string }> }; content?: Array<{ text?: string }>; error?: unknown }>;
  }
  const result = await read(bookId);
  const text = result.result?.content?.[0]?.text ?? result.content?.[0]?.text;
  assert.ok(text, JSON.stringify(result));
  const revision = DocumentRevision.parse(JSON.parse(text));
  const http = await fetch(`${server.base}/projects/${bookId}/documents/${architectureKey}`);
  assert.equal(http.status, 200);
  assert.deepEqual(revision, await http.json());
  const hidden = await read(hiddenId);
  assert.match(JSON.stringify(hidden), /Not found/);
  console.log(`Codex ${init.userAgent}: discovered both tools and read revision ${revision.id}; hidden project denied`);
} catch (error) {
  if (stderr) console.error(stderr);
  throw error;
} finally {
  console.log("Codex MCP wire:", JSON.stringify(trace));
  const closed = once(codex, "close").catch(() => undefined);
  codex.stdin.end();
  const kill = setTimeout(() => codex.kill(), 1_000);
  await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 2_500))]);
  clearTimeout(kill);
  await server.close();
  const generated = relative(temp, await realpath(configHome));
  assert.ok(generated.startsWith("project-memory-r0-codex-") && !generated.includes(sep) && !isAbsolute(generated));
  await rm(configHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
