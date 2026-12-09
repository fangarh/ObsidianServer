import ts from "typescript";
import type { Declaration, SymbolExtractor } from "./SymbolLocator.ts";

const parserOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.Latest,
  noResolve: true,
  noLib: true,
  types: [],
};

function hasSyntaxErrors(source: ts.SourceFile): boolean {
  // The compiler gets a single in-memory file and cannot resolve imports or read source-side config.
  const host: ts.CompilerHost = {
    getSourceFile: file => file === source.fileName ? source : undefined,
    getDefaultLibFileName: () => "",
    writeFile: () => {},
    getCurrentDirectory: () => "/",
    getCanonicalFileName: file => file,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: file => file === source.fileName,
    readFile: file => file === source.fileName ? source.text : undefined,
  };
  return ts.createProgram([source.fileName], parserOptions, host).getSyntacticDiagnostics(source).length > 0;
}

function classDeclaration(node: ts.ClassDeclaration, source: ts.SourceFile): Declaration | undefined {
  const brace = node.getChildren(source).find(child => child.kind === ts.SyntaxKind.OpenBraceToken);
  if (!brace) return undefined;
  const start = node.getStart(source);
  const end = node.getEnd();
  // Git lines are LF-delimited, including for CRLF files.
  const lineStart = source.text.slice(0, start).split("\n").length;
  return {
    signature: source.text.slice(start, brace.getStart(source)).trim(),
    lineStart,
    lineEnd: lineStart - 1 + source.text.slice(start, end).split("\n").length,
  };
}

export class TypeScriptSymbolExtractor implements SymbolExtractor {
  async extract({ path, text, symbol }: Parameters<SymbolExtractor["extract"]>[0]) {
    if (!/\.(?:ts|tsx|mts|cts)$/u.test(path)) return { reason: "unsupported_source" } as const;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    if (hasSyntaxErrors(source)) return { reason: "parse_error" } as const;

    const declarations: Declaration[] = [];
    const scopes: { node: ts.Node; prefix: string }[] = [{ node: source, prefix: "" }];
    for (const { node, prefix } of scopes) {
      let malformed = false;
      ts.forEachChild(node, child => {
        if (ts.isClassDeclaration(child) && child.name && `${prefix}${child.name.text}` === symbol) {
          const declaration = classDeclaration(child, source);
          if (declaration) declarations.push(declaration);
          else malformed = true;
        } else if (ts.isModuleDeclaration(child) && child.body) {
          const name = ts.isIdentifier(child.name) ? child.name.text : child.name.getText(source);
          const nestedPrefix = `${prefix}${name}.`;
          if (symbol.startsWith(nestedPrefix)) scopes.push({ node: child, prefix: nestedPrefix });
        } else if (ts.isModuleBlock(child)) {
          scopes.push({ node: child, prefix });
        }
      });
      if (malformed) return { reason: "parse_error" } as const;
    }
    return { declarations };
  }
}
