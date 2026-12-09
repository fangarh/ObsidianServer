import { ProtocolError, ProtocolErrorCode, Server } from "@modelcontextprotocol/server";
import type { CallToolResult, Tool } from "@modelcontextprotocol/server";
import { ProjectId } from "@project-memory/contracts/ids";
import { DocumentKey, RevisionId } from "@project-memory/contracts/knowledge";
import type { DocumentRevision } from "@project-memory/contracts/knowledge";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { McpReadContext } from "../access/McpReadAccess.ts";
import { McpWriteError } from "../access/McpWriteError.ts";
import { ProjectError } from "../access/ProjectAccessPolicy.ts";
import { MAX_SEARCH_QUERY_LENGTH } from "../documents/ProjectSearch.ts";
import { registerWriteTools } from "./McpWriteTools.ts";

const MAX_PROJECT_QUERY_LENGTH = 512;

// Keep maxLength in the advertised schemas and enforce UTF-16 length before trimming.
const ProjectQuery = z.strictObject({
  q: z.string().max(MAX_PROJECT_QUERY_LENGTH).refine((value) => value.length <= MAX_PROJECT_QUERY_LENGTH)
    .regex(/^[^\0]*$/).trim().optional(),
});
const DocumentSearch = z.strictObject({
  projectId: ProjectId,
  q: z.string().max(MAX_SEARCH_QUERY_LENGTH)
    .refine((value) => value.length <= MAX_SEARCH_QUERY_LENGTH && !value.includes("\0") && value.trim().length > 0)
    .transform((value) => value.trim()),
});
const DocumentAddress = z.strictObject({ projectId: ProjectId, key: DocumentKey, revisionId: RevisionId.optional() });
const DocumentRead = DocumentAddress.extend({ headOnly: z.literal(true).optional() })
  .refine(({ headOnly, revisionId }) => !headOnly || revisionId === undefined);
const ToolInputSchema = z.looseObject({
  type: z.literal("object"), properties: z.record(z.string(), z.json()).optional(), required: z.array(z.string()).optional(),
});

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function toolError(code: string, status: number, message: string, currentRevisionId?: DocumentRevision["id"] | null): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code, status, message, currentRevisionId } }) }] };
}

function domainError(error: ProjectError): CallToolResult | undefined {
  if (error instanceof McpWriteError && error.code === "SECTION_SCOPE_UNSUPPORTED") {
    return toolError(error.code, 422, error.message);
  }
  switch (error.statusCode) {
    case 400: return toolError("INVALID_ARGUMENT", 400, "Invalid arguments");
    case 401: return toolError("UNAUTHENTICATED", 401, "Unauthorized");
    case 403: return toolError("FORBIDDEN", 403, "Forbidden");
    case 404:
      return error.message === "Document not found"
        ? toolError("DOCUMENT_NOT_FOUND", 404, "Document not found")
        : toolError("PROJECT_NOT_FOUND", 404, "Project not found");
    case 409:
      if (error instanceof McpWriteError && error.code === "REVISION_CONFLICT") {
        return toolError("REVISION_CONFLICT", 409, "Revision conflict", error.currentRevisionId ?? null);
      }
      return undefined;
    case 422: return toolError("DOCUMENT_RULE_VIOLATION", 422, "Document rule violation");
    case 503: return undefined;
  }
}

export type RegisterMcpTool = <Input extends object>(
  name: string, description: string, schema: z.ZodType<Input>, operation: (input: Input) => Promise<Record<string, unknown>>,
  annotations?: Tool["annotations"],
) => void;

export function createMemoryMcpServer(access: McpReadContext, log: FastifyBaseLogger) {
  const server = new Server({ name: "project-memory", version: "0.0.0" }, { capabilities: { tools: {} } });
  const tools = new Map<string, { definition: Tool; call: (input: unknown) => Promise<CallToolResult> }>();

  const register: RegisterMcpTool = (name, description, schema, operation, annotations = readOnly) => {
    const inputSchema = ToolInputSchema.parse(z.toJSONSchema(schema, { io: "input" }));
    const definition = { name, description, inputSchema, annotations };
    tools.set(name, { definition, async call(input) {
      const parsed = schema.safeParse(input);
      if (!parsed.success) return toolError("INVALID_ARGUMENT", 400, "Invalid arguments");
      try {
        const result = await operation(parsed.data);
        return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        if (error instanceof ProjectError) {
          const result = domainError(error);
          if (result) return result;
        }
        log.error({ tool: name, errorType: error instanceof Error ? error.name : typeof error }, "MCP tool failed");
        return toolError("UNAVAILABLE", 503, "Service unavailable");
      }
    } });
  };

  register("project_list", "List visible projects, optionally filtering by project name",
    ProjectQuery, (input) => access.projectList(input));
  register("document_search", "Search accessible current documents in a project",
    DocumentSearch, (input) => access.documentSearch(input));
  register("document_read", "Read the current document, an exact revision, or the published state with headOnly: true",
    DocumentRead, (input) => input.headOnly ? access.documentHead(input) : access.documentRead(input));
  register("comment_list", "List comment threads and their history, optionally for an exact anchor revision",
    DocumentAddress, (input) => access.commentList(input));

  const readDefinitions = Array.from(tools.values(), ({ definition }) => definition);
  registerWriteTools(register, access);

  server.setRequestHandler("tools/list", async () => {
    try {
      const { principal } = access;
      const listed = principal.kind === "user" || principal.action === "read" ? [...readDefinitions] : [];
      for (const name of await access.listWriteTools()) {
        const tool = tools.get(name);
        if (tool) listed.push(tool.definition);
      }
      return { tools: listed };
    } catch (error) {
      log.error({ errorType: error instanceof Error ? error.name : typeof error }, "MCP tool listing failed");
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Service unavailable");
    }
  });
  server.setRequestHandler("tools/call", async ({ params }) => {
    const tool = tools.get(params.name);
    if (!tool) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown tool");
    return server.projectCallToolResult(await tool.call(params.arguments ?? {}), undefined);
  });

  return server;
}
