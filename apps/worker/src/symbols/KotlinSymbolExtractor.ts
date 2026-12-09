import { readFile } from "node:fs/promises";
import { Language, Parser } from "@willbooster/web-tree-sitter";
import type { Node } from "@willbooster/web-tree-sitter";
import type { Declaration, SymbolExtractor } from "./SymbolLocator.ts";

let kotlinLanguage: Promise<Language> | undefined;

async function loadKotlin(): Promise<Language> {
  await Parser.init();
  const grammar = import.meta.resolve("@willbooster/tree-sitter-kotlin/tree-sitter-kotlin.wasm");
  return Language.load(await readFile(new URL(grammar)));
}

const classDeclarations = new Set(["class_declaration", "object_declaration", "companion_object"]);
const classBodies = new Set(["class_body", "enum_class_body"]);
const comments = ["line_comment", "block_comment"];

// Match spacing between tokens while retaining spaces in an escaped identifier or string literal.
export function kotlinSignatureKey(signature: string): string {
  return signature.match(/`[^`]*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\p{L}\p{M}\p{N}_]+|\S/gu)?.join("\0") ?? "";
}

function nodeText(node: Node): string {
  const text = node.text;
  let start = 0;
  const parts: string[] = [];
  for (const comment of node.descendantsOfType(comments)) {
    parts.push(text.slice(start, comment.startIndex - node.startIndex), " ");
    start = comment.endIndex - node.startIndex;
  }
  const withoutComments = parts.length === 0 ? text : [...parts, text.slice(start)].join("");
  return withoutComments.replace(/`[^`]*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\s+/gu,
    token => token.trim() ? token : " ").trim();
}

function functionSignature(node: Node, name: Node): string | undefined {
  const parameters = node.namedChildren.find(child => child.type === "function_value_parameters");
  if (!parameters) return undefined;
  const types: string[] = [];
  let vararg = false;
  for (const child of parameters.namedChildren) {
    if (child.type === "parameter_modifiers") {
      vararg = child.descendantsOfType("vararg").length > 0;
    } else if (child.type === "parameter") {
      const type = child.namedChildren.filter(part => !comments.includes(part.type)).at(1);
      if (!type) return undefined;
      types.push(`${vararg ? "vararg " : ""}${nodeText(type)}`);
      vararg = false;
    }
  }

  const parentChildren = node.children.filter(child => !comments.includes(child.type));
  const nameIndex = parentChildren.findIndex(child => child.id === name.id);
  const receiver = parentChildren[nameIndex - 1]?.type === "." ? parentChildren[nameIndex - 2] : undefined;
  const prefix = receiver ? `${nodeText(receiver)}.` : "";
  return `${prefix}${name.text}(${types.join(",")})`;
}

function addDeclaration(node: Node, signature: string, matches: Declaration[]): void {
  const end = node.endPosition;
  matches.push({
    signature,
    lineStart: node.startPosition.row + 1,
    lineEnd: end.row + (end.column > 0 ? 1 : 0),
  });
}

export class KotlinSymbolExtractor implements SymbolExtractor {
  async extract({ path, text, symbol }: Parameters<SymbolExtractor["extract"]>[0]) {
    if (!/\.kts?$/u.test(path)) return { reason: "unsupported_source" } as const;
    const language = await (kotlinLanguage ??= loadKotlin());
    const parser = new Parser();
    try {
      parser.setLanguage(language);
      const tree = parser.parse(text);
      if (!tree) return { reason: "parse_error" } as const;
      try {
        const root = tree.rootNode;
        if (root.hasError) return { reason: "parse_error" } as const;
        const packageNode = root.namedChildren.find(child => child.type === "package_header");
        const packageName = packageNode?.namedChildren.find(child => child.type === "qualified_identifier");
        const segments = packageName?.namedChildren.filter(child => child.type === "identifier") ?? [];
        const declarations: Declaration[] = [];
        const scopes = [{ node: root, prefix: segments.map(child => `${child.text}.`).join("") }];

        for (const { node, prefix } of scopes) {
          for (const child of node.namedChildren) {
            if (classDeclarations.has(child.type)) {
              const name = child.childForFieldName("name")?.text ??
                (child.type === "companion_object" ? "Companion" : undefined);
              if (name === undefined) return { reason: "parse_error" } as const;
              const qualified = `${prefix}${name}`;
              if (qualified === symbol) addDeclaration(child, name, declarations);
              if (!symbol.startsWith(`${qualified}.`)) continue;
              const body = child.namedChildren.find(part => classBodies.has(part.type));
              if (body) scopes.push({ node: body, prefix: `${qualified}.` });
            } else if (child.type === "function_declaration") {
              const name = child.childForFieldName("name");
              if (!name || `${prefix}${name.text}` !== symbol) continue;
              const signature = functionSignature(child, name);
              if (!signature) return { reason: "parse_error" } as const;
              addDeclaration(child, signature, declarations);
            }
          }
        }
        return { declarations };
      } finally {
        tree.delete();
      }
    } finally {
      parser.delete();
    }
  }
}
