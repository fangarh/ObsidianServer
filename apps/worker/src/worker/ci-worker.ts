import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { HermesAnalysisAdapter } from "../analysis/HermesAnalysisAdapter.ts";
import { connectHermes, readHermesConfig } from "../analysis/HermesClient.ts";
import { readAnalysisFixtures } from "../analysis/StructuredAnalysisClient.ts";
import { RunWorker } from "./RunWorker.ts";

const { R5_PLATFORM_URL, R5_WORKER_TOKEN_FILE, R5_ANALYSIS_FIXTURES_FILE } = process.env;
const hermes = readHermesConfig(process.env);
if (!R5_PLATFORM_URL || !R5_WORKER_TOKEN_FILE || Boolean(hermes) === Boolean(R5_ANALYSIS_FIXTURES_FILE)) {
  throw new Error("Set R5_PLATFORM_URL, R5_WORKER_TOKEN_FILE and exactly one analysis configuration");
}
const platform = new URL(R5_PLATFORM_URL);
if (platform.protocol !== "https:" &&
    !(platform.protocol === "http:" && process.env.R5_DISPOSABLE_HTTP === "1")) throw new Error("HTTPS required");
const analysis = hermes ? new HermesAnalysisAdapter(await connectHermes(hermes))
  : await readAnalysisFixtures(R5_ANALYSIS_FIXTURES_FILE!);
const worker = new RunWorker(platform, (await readFile(R5_WORKER_TOKEN_FILE, "utf8")).trim(), analysis);
if (process.argv.includes("--once")) {
  const result = await worker.runNext();
  if (result) console.log(JSON.stringify({ id: result.id, status: result.status }));
} else {
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stop.abort());
  while (!stop.signal.aborted) {
    let result;
    try {
      result = await worker.runNext();
      if (result) console.log(JSON.stringify({ id: result.id, status: result.status }));
    } catch (error) {
      console.error("CI worker request failed", error instanceof Error ? error.message : "unknown error");
    }
    if (!result && !stop.signal.aborted) await setTimeout(2000, undefined, { signal: stop.signal }).catch(() => undefined);
  }
}
