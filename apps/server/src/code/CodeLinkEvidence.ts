import { readFile, stat } from "node:fs/promises";
import { EvidenceManifest } from "@project-memory/contracts/code-links";
import type { EvidenceRecord } from "@project-memory/contracts/code-links";
import type { CodeSymbolRef, DocumentRevision } from "@project-memory/contracts/knowledge";
import type { FastifyBaseLogger } from "fastify";

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
type DocumentAddress = Pick<DocumentRevision, "projectId" | "key">;
type RevisionAddress = DocumentAddress & { revisionId: DocumentRevision["id"] };

function documentKey({ projectId, key }: DocumentAddress): string {
  return JSON.stringify([projectId.toLowerCase(), key]);
}

function recordKey(address: RevisionAddress, symbol: string, { repository, commitSha, path }: CodeSymbolRef["source"] | EvidenceRecord) {
  return JSON.stringify([documentKey(address), address.revisionId.toLowerCase(), symbol,
    repository.provider, repository.repositoryId, commitSha, path]);
}

export class CodeLinkEvidence {
  readonly #byRecord = new Map<string, EvidenceRecord>();
  readonly #byDocument = new Map<string, EvidenceRecord[]>();

  constructor(records: EvidenceRecord[] = []) {
    for (const record of records) {
      const key = recordKey(record, record.symbol, record);
      if (this.#byRecord.has(key)) throw new Error("duplicate evidence key");
      this.#byRecord.set(key, record);
      const document = documentKey(record);
      const entries = this.#byDocument.get(document);
      if (entries) entries.push(record);
      else this.#byDocument.set(document, [record]);
    }
  }

  find(address: RevisionAddress, reference: CodeSymbolRef): EvidenceRecord | undefined {
    return this.#byRecord.get(recordKey(address, reference.symbol, reference.source));
  }

  forDocument(address: DocumentAddress): readonly EvidenceRecord[] {
    return this.#byDocument.get(documentKey(address)) ?? [];
  }
}

export async function loadCodeLinkEvidence(path: string | undefined, log: Pick<FastifyBaseLogger, "info" | "warn">): Promise<CodeLinkEvidence> {
  if (!path) {
    log.info("Code links disabled: R32_SOURCE_EVIDENCE_FILE is not set");
    return new CodeLinkEvidence();
  }

  let operation = "reading the artifact";
  try {
    const metadata = await stat(path);
    if (!metadata.isFile() || metadata.size > MAX_MANIFEST_BYTES) {
      operation = "checking file type and size";
      throw new Error("invalid manifest file");
    }
    const bytes = await readFile(path);
    if (bytes.length > MAX_MANIFEST_BYTES) {
      operation = "checking file size";
      throw new Error("invalid manifest size");
    }
    operation = "parsing UTF-8 JSON";
    const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    operation = "validating the manifest schema";
    const parsed = EvidenceManifest.parse(data);
    operation = "checking duplicate evidence keys";
    const evidence = new CodeLinkEvidence(parsed.records);
    log.info({ records: parsed.records.length }, "Loaded operator code link evidence");
    return evidence;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    log.warn({ operation, code }, "Code links disabled: invalid R32_SOURCE_EVIDENCE_FILE");
    return new CodeLinkEvidence();
  }
}
