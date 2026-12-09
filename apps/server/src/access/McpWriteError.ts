import type { DocumentRevision } from "@project-memory/contracts/knowledge";
import { ProjectError } from "./ProjectAccessPolicy.ts";

type RevisionId = DocumentRevision["id"];

export class McpWriteError extends ProjectError {
  readonly code: "INVALID_ARGUMENT" | "REVISION_CONFLICT" | "SECTION_SCOPE_UNSUPPORTED";
  declare readonly currentRevisionId?: RevisionId | null;

  constructor(code: "INVALID_ARGUMENT" | "SECTION_SCOPE_UNSUPPORTED");
  constructor(code: "REVISION_CONFLICT", currentRevisionId: RevisionId | null);
  constructor(code: McpWriteError["code"], currentRevisionId?: RevisionId | null) {
    const definitions = {
      INVALID_ARGUMENT: { status: 400, message: "Invalid arguments" },
      REVISION_CONFLICT: { status: 409, message: "Revision conflict" },
      SECTION_SCOPE_UNSUPPORTED: { status: 422, message: "Section scope is unsupported" },
    } as const;
    super(definitions[code].status, definitions[code].message);
    this.code = code;
    if (code === "REVISION_CONFLICT") this.currentRevisionId = currentRevisionId ?? null;
  }
}
