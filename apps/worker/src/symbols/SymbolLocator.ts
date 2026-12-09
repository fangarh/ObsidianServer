import { readVerifiedBlob } from "./GitSnapshot.ts";
import type { GitSnapshot, UnverifiedFileReason } from "./GitSnapshot.ts";
import { KotlinSymbolExtractor, kotlinSignatureKey } from "./KotlinSymbolExtractor.ts";
import { TypeScriptSymbolExtractor } from "./TypeScriptSymbolExtractor.ts";

export type { GitSnapshot, UnverifiedFileReason } from "./GitSnapshot.ts";

export type SymbolLanguage = "kotlin" | "typescript";

export interface SymbolRequest {
  readonly snapshot: GitSnapshot;
  /** Repository-relative, slash-separated Git path with exact casing. */
  readonly path: string;
  readonly language: SymbolLanguage;
  /** Kotlin package and containing declarations, or TypeScript namespaces, separated by dots. */
  readonly symbol: string;
  /** Optional declaration signature. For Kotlin functions use f(Type,Type) or Receiver.f(Type). */
  readonly signature?: string;
}

export interface Declaration {
  readonly signature: string;
  /** The inclusive range uses 1-based lines. Leading documentation comments are trivia. */
  readonly lineStart: number;
  readonly lineEnd: number;
}

type ExtractionFailure = "unsupported_source" | "parse_error";

export interface SymbolExtractor {
  extract(input: {
    readonly path: string;
    readonly text: string;
    readonly symbol: string;
  }): Promise<{ declarations: readonly Declaration[] } | { reason: ExtractionFailure }>;
}

interface VerifiedFile {
  readonly path: string;
  readonly commitSha: string;
  readonly blobOid: string;
}

export interface ResolvedSymbol extends VerifiedFile, Declaration {
  readonly status: "resolved";
  readonly language: SymbolLanguage;
  readonly symbol: string;
}

export type SymbolLocation =
  | ResolvedSymbol
  | (VerifiedFile & {
      readonly status: "file_only";
      readonly reason: ExtractionFailure | "symbol_not_found" | "ambiguous_symbol" | "invalid_source";
    })
  | { readonly status: "unverified"; readonly reason: UnverifiedFileReason };

const extractors: Record<SymbolLanguage, SymbolExtractor> = {
  kotlin: new KotlinSymbolExtractor(),
  typescript: new TypeScriptSymbolExtractor(),
};

export class SymbolLocator {
  async locate({ snapshot, path, language, symbol, signature }: SymbolRequest): Promise<SymbolLocation> {
    const blob = await readVerifiedBlob(snapshot, path);
    if ("reason" in blob) return { status: "unverified", reason: blob.reason };

    const file = { path: blob.path, commitSha: blob.commitSha, blobOid: blob.blobOid };
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(blob.bytes);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return { status: "file_only", reason: "invalid_source", ...file };
    }
    if (text.includes("\0")) return { status: "file_only", reason: "invalid_source", ...file };

    const extracted = await extractors[language].extract({ path: file.path, text, symbol });
    if ("reason" in extracted) return { status: "file_only", reason: extracted.reason, ...file };

    const signatureKey = language === "kotlin" ? kotlinSignatureKey : (value: string) => value.trim();
    const wanted = signature === undefined ? undefined : signatureKey(signature);
    const matches = extracted.declarations.filter(declaration =>
      wanted === undefined || signatureKey(declaration.signature) === wanted
    );
    const [match, second] = matches;
    if (!match) return { status: "file_only", reason: "symbol_not_found", ...file };
    if (second) return { status: "file_only", reason: "ambiguous_symbol", ...file };
    return { status: "resolved", language, symbol, ...file, ...match };
  }

  /** Recheck a persisted declaration, including its original file, commit and exact line range. */
  async verify(request: SymbolRequest, expected: ResolvedSymbol): Promise<boolean> {
    const actual = await this.locate(request);
    return actual.status === "resolved" && actual.path === expected.path &&
      actual.commitSha === expected.commitSha && actual.blobOid === expected.blobOid &&
      actual.language === expected.language && actual.symbol === expected.symbol &&
      actual.signature === expected.signature && actual.lineStart === expected.lineStart &&
      actual.lineEnd === expected.lineEnd;
  }
}
