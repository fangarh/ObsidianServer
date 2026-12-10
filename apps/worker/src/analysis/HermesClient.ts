import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";

export const hermesRepositoryProfile = "hermes-repository.v1";
export { hermesRepositoryResearchProfile } from "@project-memory/contracts/repository-analysis";
export const hermesSectionProfile = "hermes-section.v1";
export const hermesTimeoutMs = 480_000;

export class HermesError extends Error {
  readonly reason: "analysis_failed" | "invalid_analysis_output" | "analysis_timeout";
  readonly completionId?: string;

  constructor(reason: HermesError["reason"], completionId?: string) {
    super(reason);
    this.reason = reason;
    this.completionId = completionId;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

async function responseJson(response: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    length += chunk.byteLength;
    if (length > 128_000) {
      throw new HermesError("invalid_analysis_output");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length)));
  } catch {
    throw new HermesError("invalid_analysis_output");
  }
}

export class HermesClient {
  readonly #endpoint: URL;
  readonly #key: string;
  readonly #model: string;

  constructor(endpoint: URL, key: string, model: string) {
    this.#endpoint = endpoint;
    this.#key = key;
    this.#model = model;
  }

  async complete(callId: string, system: string, user: string) {
    const body = JSON.stringify({
      model: this.#model,
      stream: false,
      model_options: { reasoning_effort: "none" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    });
    const bodyLength = Buffer.byteLength(body);
    if (bodyLength > 96_000) throw new HermesError("invalid_analysis_output");

    const signal = AbortSignal.timeout(hermesTimeoutMs);
    try {
      // Fetch's separate header deadline can expire while Hermes is still preparing its non-streaming response.
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const outgoing = request(this.#endpoint, {
          method: "POST", agent: false, rejectUnauthorized: true, signal,
          headers: {
            authorization: `Bearer ${this.#key}`, "content-type": "application/json", "content-length": bodyLength,
            accept: "application/json", "accept-encoding": "identity",
            "idempotency-key": callId, "x-hermes-session-id": callId,
          },
        }, resolve);
        outgoing.once("error", reject);
        outgoing.once("close", () => reject(new HermesError(signal.aborted ? "analysis_timeout" : "analysis_failed")));
        outgoing.end(body);
      });
      if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode >= 300) {
        response.destroy();
        throw new HermesError("analysis_failed");
      }

      const envelope = record(await responseJson(response));
      const completionId = typeof envelope?.id === "string" && /^chatcmpl-[a-zA-Z0-9_-]{1,80}$/u.test(envelope.id)
        ? envelope.id : undefined;
      const choices = envelope?.choices;
      const choice = Array.isArray(choices) && choices.length === 1 ? record(choices[0]) : undefined;
      const message = record(choice?.message);
      if (choice?.finish_reason === "error" || response.headers["x-hermes-completed"] === "false") {
        throw new HermesError("analysis_failed", completionId);
      }
      if (!completionId || envelope?.object !== "chat.completion" || envelope.model !== this.#model ||
          response.headers["x-hermes-session-id"] !== callId || choice?.finish_reason !== "stop" ||
          message?.role !== "assistant" || typeof message.content !== "string" || message.tool_calls !== undefined) {
        throw new HermesError("invalid_analysis_output", completionId);
      }
      return { completionId, text: message.content };
    } catch (error) {
      if (error instanceof HermesError) throw error;
      throw new HermesError(signal.aborted ? "analysis_timeout" : "analysis_failed");
    }
  }
}

export function readHermesConfig(env: NodeJS.ProcessEnv) {
  const { R5_HERMES_URL: url, R5_HERMES_TOKEN_FILE: keyFile, R5_HERMES_MODEL: model } = env;
  if (url === undefined && keyFile === undefined && model === undefined) return;
  if (!url || !keyFile || !model || !/^[a-zA-Z0-9._-]{1,120}$/u.test(model)) {
    throw new Error("Set R5_HERMES_URL, R5_HERMES_TOKEN_FILE and R5_HERMES_MODEL together");
  }
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" || endpoint.pathname !== "/v1/chat/completions" ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("R5_HERMES_URL must be an HTTPS chat completions endpoint");
  }
  return { endpoint, keyFile, model };
}

export async function connectHermes({ endpoint, keyFile, model }: NonNullable<ReturnType<typeof readHermesConfig>>) {
  const key = (await readFile(keyFile, "utf8")).trim();
  if (!/^[\x21-\x7e]+$/u.test(key)) throw new Error("Invalid Hermes bearer key");
  return new HermesClient(endpoint, key, model);
}
