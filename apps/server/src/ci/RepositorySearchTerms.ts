const identifier = "[A-Za-z_$][\\w$]*";
const typeDeclaration = new RegExp(`\\b(?:class|interface|record(?:\\s+(?:class|struct))?|struct|enum|object|type)\\s+(${identifier})`, "u");
const functionDeclaration = new RegExp(`\\b(?:fun\\s+(?:[\\w$.]+\\.)?|function\\s+|export\\s+(?:const|let)\\s+)(${identifier})`, "u");
const typedMethod = /^\s*(?:(?:public|private|internal|protected|static|abstract|async|sealed|virtual|override|partial|new|readonly|extern)\s+)*[\w.]+(?:<[\w.,?<> [\]]+>)?(?:\[\])?\??\s+([A-Za-z_]\w*)\s*(?:<[\w, ]+>)?\(/u;
const classMethod = /^\s*(?:(?:public|private|protected|static|async|override)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::|\{)/u;
const member = new RegExp(`\\b${identifier}(?:\\.${identifier})+\\b`, "gu");
const wordOrCall = /[A-Za-z_$][\w$]*(?:\s*\(?)/gu;
const ignored = new Set(["await", "return", "throw", "new", "yield", "if", "else", "for", "while", "switch",
  "catch", "foreach", "using", "when", "lock", "nameof", "typeof", "constructor", "super", "this",
  "Task", "Promise", "String", "Object", "Value", "Exception", "CancellationToken", "Console", "Math", "DateTime",
  "Get", "Set", "Add", "Run", "Invoke", "List", "Select", "Where", "WriteLine", "test", "describe", "expect"]);

export type SourceLanguage = "csharp" | "kotlin" | "script" | "text";
export type BlobTerms = {
  declarations: Set<string>;
  references: Set<string>;
  relativeImports: Set<string>;
  words: Set<string>;
  incomplete: boolean;
  weight: number;
};

export function sourceLanguage(path: string): SourceLanguage {
  if (/\.cs$/iu.test(path)) return "csharp";
  if (/\.kts?$/iu.test(path)) return "kotlin";
  if (/\.[cm]?[jt]sx?$/iu.test(path)) return "script";
  return "text";
}

export function lexicalWords(value: string) {
  const divided = value.replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").normalize("NFKC").toLowerCase();
  return divided.matchAll(/[\p{L}\p{N}]{2,64}/gu);
}

function stripCode(text: string) {
  return text.replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"""[\s\S]*?(?:"""|$)|@"(?:[^"]|"")*"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/gu,
    (match) => match.replace(/[^\n]/g, " "));
}

export function extractBlobTerms(language: SourceLanguage, text: string): BlobTerms {
  const terms: BlobTerms = {
    declarations: new Set(), references: new Set(), relativeImports: new Set(), words: new Set(),
    incomplete: false, weight: 384,
  };
  function add(set: Set<string>, value: string, limit: number) {
    if (set.has(value)) return;
    if (set.size >= limit || value.length > 240) {
      terms.incomplete = true;
      return;
    }
    set.add(value);
    terms.weight += 64 + value.length * 2;
  }
  const code = language === "text" ? text : stripCode(text);
  for (const [word] of lexicalWords(code)) {
    if (!/^\d+$/u.test(word)) add(terms.words, word, 512);
  }
  if (language === "text") return terms;
  let namespace: string | undefined;
  const owners: { name: string; depth: number }[] = [];
  let pendingOwner: string | undefined;
  let depth = 0;
  let offset = 0;
  for (const line of code.split("\n")) {
    namespace = /^\s*(?:namespace|package)\s+([\w.]+)/u.exec(line)?.[1] ?? namespace;
    const type = typeDeclaration.exec(line)?.[1];
    const first = /^\s*(\w+)/u.exec(line)?.[1];
    const method = first && !ignored.has(first) &&
      (language === "csharp" ? typedMethod.exec(line)?.[1] : owners.length ? classMethod.exec(line)?.[1] : undefined);
    const declared = type || functionDeclaration.exec(line)?.[1] || method;
    if (declared) {
      const owner = owners.map(({ name }) => name).join(".");
      const qualified = owner ? `${owner}.${declared}` : declared;
      add(terms.declarations, declared, 256);
      add(terms.declarations, qualified, 256);
      if (namespace) add(terms.declarations, `${namespace}.${qualified}`, 256);
      if (type) pendingOwner = type;
    }
    // Drop trailing statements from namespace declarations. Keep qualified
    // references intact so their members cannot link to unrelated names.
    if (!/^\s*(?:namespace|package)\b/u.test(line)) {
      const qualified = line.matchAll(member);
      let next = qualified.next().value;
      for (const match of line.matchAll(wordOrCall)) {
        while (next && match.index >= next.index + next[0].length) next = qualified.next().value;
        if (next && match.index >= next.index) {
          if (match.index === next.index) add(terms.references, next[0], 512);
          continue;
        }
        const [token] = match;
        const name = /^[\w$]+/u.exec(token)![0];
        if (name.length >= 3 && !ignored.has(name) && (/^[A-Z]/u.test(name) || token.endsWith("("))) {
          add(terms.references, name, 512);
        }
      }
      if (language === "script" && /\b(?:import|from|require)\b/u.test(line)) {
        const original = text.slice(offset, offset + line.length);
        for (const match of original.matchAll(/\b(from\s+|import\s*\(?\s*|require\s*\(\s*)["'](\.{1,2}\/[^"'\r\n]+)["']/gu)) {
          if (line.startsWith(match[1], match.index)) add(terms.relativeImports, match[2], 128);
        }
      }
    }
    offset += line.length + 1;
    for (const [brace] of line.matchAll(/[{}]/gu)) {
      if (brace === "{") {
        depth++;
        if (pendingOwner) owners.push({ name: pendingOwner, depth });
        pendingOwner = undefined;
      } else {
        if (owners.at(-1)?.depth === depth) owners.pop();
        depth = Math.max(0, depth - 1);
      }
    }
    if (/;\s*$/u.test(line)) pendingOwner = undefined;
  }
  for (const symbol of terms.declarations) terms.references.delete(symbol);
  return terms;
}
