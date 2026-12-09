import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { McpMemoryClient } from "../../../../packages/cli/src/memory/McpMemoryClient.ts";
import { connectHermes, readHermesConfig } from "../analysis/HermesClient.ts";
import { CodeReviewSkill, hermesReviewClient } from "./CodeReviewSkill.ts";
import { ReviewContextBuilder } from "./ReviewContextBuilder.ts";
import { ReviewWorker } from "./ReviewWorker.ts";

const { R5_PLATFORM_URL, R6_WORKER_TOKEN_FILE, R6_MCP_URL, R6_MCP_READ_TOKEN_FILE } = process.env;
const hermes = readHermesConfig(process.env);
if (!R5_PLATFORM_URL || !R6_WORKER_TOKEN_FILE || !R6_MCP_URL || !R6_MCP_READ_TOKEN_FILE || !hermes) {
  throw new Error("Set R5_PLATFORM_URL, R6_WORKER_TOKEN_FILE, R6_MCP_URL, R6_MCP_READ_TOKEN_FILE and the Hermes connection");
}
const platform = new URL(R5_PLATFORM_URL);
if (platform.protocol !== "https:" && !(platform.protocol === "http:" && process.env.R5_DISPOSABLE_HTTP === "1")) {
  throw new Error("HTTPS required");
}
const memory = new McpMemoryClient({ PROJECT_MEMORY_MCP_URL: R6_MCP_URL,
  PROJECT_MEMORY_READ_TOKEN: (await readFile(R6_MCP_READ_TOKEN_FILE, "utf8")).trim() });
const skill = new CodeReviewSkill(new ReviewContextBuilder(memory), hermesReviewClient(await connectHermes(hermes)));
const worker = new ReviewWorker(platform, (await readFile(R6_WORKER_TOKEN_FILE, "utf8")).trim(), skill);
const once = process.argv.includes("--once");
const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stop.abort());
do {
  let processed = false;
  try {
    const result = await worker.runNext();
    if (result) {
      processed = true;
      console.log(JSON.stringify({ id: result.id, status: result.status }));
    }
  } catch (error) {
    if (once) throw error;
    if (!stop.signal.aborted) console.error(error instanceof Error ? error.message : "PR review worker failed");
  }
  if (!processed && !once && !stop.signal.aborted) {
    await setTimeout(2000, undefined, { signal: stop.signal }).catch(() => undefined);
  }
} while (!once && !stop.signal.aborted);
