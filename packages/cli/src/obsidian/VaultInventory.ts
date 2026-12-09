import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { DocumentKey } from "@project-memory/contracts/knowledge";
import type { VaultImportPreview } from "@project-memory/contracts/vault-import";

type Kind = VaultImportPreview["items"][number]["kind"];
const noteKinds: ReadonlyArray<[Kind, RegExp]> = [
  ["decision", /(?:^|[\s/_-])(?:adr\d*|decisions?|решени[еяй])(?=$|[\s/_-])/iu],
  ["requirements", /(?:^|[\s/_-])(?:requirements?|specification|spec|тз|требовани[еяй])(?=$|[\s/_-])/iu],
  ["architecture", /(?:^|[\s/_-])(?:architecture|архитектур[аы])(?=$|[\s/_-])/iu],
  ["roadmap", /(?:^|[\s/_-])(?:roadmap|роадмап|дорожная[ -]карта)(?=$|[\s/_-])/iu],
  ["overview", /(?:^|[\s/_-])(?:overview|обзор)(?=$|[\s/_-])/iu],
];

export class VaultInventory {
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
  }

  async scan() {
    const root = await realpath(this.#root);
    async function* walk(directory: string, prefix: string): AsyncGenerator<string> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const path = prefix + entry.name;
        if (entry.isDirectory()) yield* walk(join(directory, entry.name), path + "/");
        else if (entry.isFile() && path.endsWith(".md")) yield path;
      }
    }

    const notes = [];
    for await (const path of walk(root, "")) {
      const location = path.slice(0, -3);
      const suggestedKind = noteKinds.find(([, pattern]) => pattern.test(location))?.[0] ?? null;
      const asciiKey = location.toLowerCase().replace(/[^a-z0-9/]+/g, "-")
        .split("/").map((part) => part.replace(/^-|-$/g, "")).join("/");
      const parsed = DocumentKey.safeParse(asciiKey);
      const suggestedKey = parsed.success && /^[\x00-\x7f]+$/.test(location) ? parsed.data :
        DocumentKey.parse(`vault/note-${createHash("sha256").update(path).digest("hex").slice(0, 16)}`);
      notes.push({ path, suggestedKind, suggestedKey });
    }
    return notes.sort((a, b) => a.path < b.path ? -1 : 1);
  }

  async read(path: string): Promise<string> {
    const root = await realpath(this.#root);
    const parts = path.split("/");
    if (parts.some((part) => !part || part.startsWith(".") || /[:\\]/.test(part)) || !path.endsWith(".md")) {
      throw new Error(`Invalid vault note path: ${path}`);
    }
    let file = root;
    for (const part of parts) {
      file = join(file, part);
      if ((await lstat(file)).isSymbolicLink()) throw new Error(`Vault links are unsupported: ${path}`);
    }
    const resolved = await realpath(file);
    const fromVault = relative(root, resolved);
    if (!fromVault || fromVault === ".." || fromVault.startsWith(".." + sep) || isAbsolute(fromVault)) {
      throw new Error(`Note is outside the vault: ${path}`);
    }
    const handle = await open(resolved, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 768 * 1024) throw new Error(`Unsupported vault note size or type: ${path}`);
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await handle.readFile());
    } finally {
      await handle.close();
    }
  }
}
