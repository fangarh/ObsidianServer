import { createHash } from "node:crypto";
import { Client, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { DocumentRevision } from "@project-memory/contracts/knowledge";
import type { DocumentKey } from "@project-memory/contracts/knowledge";
import { McpDocumentHead, McpToolErrorDetails, McpWriteReceipt } from "@project-memory/contracts/memory-mcp";
import type { McpDocumentPublication, McpDocumentProposal } from "@project-memory/contracts/memory-mcp";
import { VaultImportReview } from "@project-memory/contracts/vault-import";
import type { VaultImportApply, VaultImportPreview } from "@project-memory/contracts/vault-import";
import type { ProjectId } from "@project-memory/contracts/ids";
import { z } from "zod";

const credentials = {
  document_read: "PROJECT_MEMORY_READ_TOKEN",
  document_propose: "PROJECT_MEMORY_PROPOSE_TOKEN",
  document_publish: "PROJECT_MEMORY_PUBLISH_TOKEN",
  import_preview: "PROJECT_MEMORY_IMPORT_PREVIEW_TOKEN",
  import_apply: "PROJECT_MEMORY_IMPORT_APPLY_TOKEN",
} as const;
type Tool = keyof typeof credentials;
const ErrorResult = z.strictObject({ error: McpToolErrorDetails });

export class McpToolError extends Error {
  readonly details: McpToolErrorDetails;

  constructor(details: McpToolErrorDetails) {
    super(`${details.code} (${details.status})`);
    this.details = details;
  }
}

export class McpTransportError extends Error {
  readonly status?: number;

  constructor(tool: Tool, status?: number) {
    super(`MCP ${tool} request failed${status === undefined ? "" : ` (HTTP ${status})`}`);
    this.status = status;
  }
}

function parseText(text: string | undefined) {
  if (text === undefined) return undefined;
  try { return JSON.parse(text) as unknown; }
  catch { return undefined; }
}

export class McpMemoryClient {
  readonly #url: URL;
  readonly #env: NodeJS.ProcessEnv;

  constructor(env = process.env) {
    const value = env.PROJECT_MEMORY_MCP_URL;
    const url = value && URL.parse(value);
    if (!url || url.protocol !== "https:" || url.pathname !== "/mcp" || url.username || url.password || url.search || url.hash) {
      throw new Error("PROJECT_MEMORY_MCP_URL must be an HTTPS /mcp URL");
    }
    this.#url = url;
    this.#env = env;
  }

  get endpoint() { return this.#url.href; }

  async readDocument(projectId: ProjectId, key: DocumentKey) {
    try {
      const revision = DocumentRevision.parse(await this.#call("document_read", { projectId, key }));
      if (revision.projectId !== projectId || revision.key !== key) throw new Error("MCP returned a different document");
      return revision;
    } catch (error) {
      if (error instanceof McpToolError && error.details.code === "DOCUMENT_NOT_FOUND" && error.details.status === 404) return null;
      throw error;
    }
  }

  async readDocumentHead(projectId: ProjectId, key: DocumentKey) {
    return McpDocumentHead.parse(await this.#call("document_read", { projectId, key, headOnly: true }));
  }

  async proposeDocument(input: McpDocumentProposal, editId: string, beforeRequest: (binding: string) => Promise<void>) {
    const receipt = McpWriteReceipt.parse(await this.#call("document_propose", input, (credential) => {
      // The server deduplicates proposals by authenticated subject. Keep retries on the same credential.
      const binding = createHash("sha256").update(JSON.stringify([editId, ...credential])).digest("hex");
      return beforeRequest(binding);
    }));
    if (receipt.revisionStatus !== "proposed") throw new Error("MCP returned an invalid proposal receipt");
    return receipt;
  }

  async publishDocument(input: McpDocumentPublication, beforeRequest: () => Promise<void>) {
    const receipt = McpWriteReceipt.parse(await this.#call("document_publish", input, beforeRequest));
    if (receipt.revisionStatus !== "published") throw new Error("MCP returned an invalid publication receipt");
    return receipt.revisionId;
  }

  async previewImport(input: VaultImportPreview) {
    return VaultImportReview.parse(await this.#call("import_preview", input));
  }

  applyImport(input: VaultImportApply) {
    return this.#call("import_apply", input);
  }

  async #call(tool: Tool, input: Record<string, unknown>, beforeRequest?: (credential: [string, string]) => Promise<void>) {
    const cookie = this.#env.PROJECT_MEMORY_OIDC_COOKIE;
    const token = this.#env[credentials[tool]];
    if (Boolean(cookie) === Boolean(token)) {
      throw new Error(`Provide exactly one of PROJECT_MEMORY_OIDC_COOKIE or ${credentials[tool]}`);
    }
    const credential: [string, string] = cookie ? ["Cookie", cookie] : ["Authorization", `Bearer ${token}`];
    const headers = new Headers([credential]);
    if (cookie) headers.set("Origin", this.#url.origin);
    const deadline = AbortSignal.timeout(tool.startsWith("import_") ? 60_000 : 10_000);
    const client = new Client({ name: "obsidian-project-memory", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(this.#url, {
      requestInit: { headers, redirect: "error" },
      fetch: (url, init) => fetch(url, {
        ...init, signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
      }),
    });
    try {
      await this.#transportCall(tool, () => client.connect(transport));
      await beforeRequest?.(credential);
      const result = await this.#transportCall(tool, () => client.callTool({ name: tool, arguments: input }));
      const block = result.content.length === 1 ? result.content[0] : undefined;
      const payload = result.structuredContent ?? parseText(block?.type === "text" ? block.text : undefined);
      if (result.isError) {
        const parsed = ErrorResult.safeParse(payload);
        if (parsed.success) throw new McpToolError(parsed.data.error);
        throw new Error(`MCP rejected ${tool}`);
      }
      return payload;
    } finally { await client.close(); }
  }

  async #transportCall<Result>(tool: Tool, operation: () => Promise<Result>) {
    try { return await operation(); }
    catch (error) {
      const status = error instanceof UnauthorizedError ? 401 : error instanceof SdkHttpError ? error.status : undefined;
      throw new McpTransportError(tool, status);
    }
  }
}
