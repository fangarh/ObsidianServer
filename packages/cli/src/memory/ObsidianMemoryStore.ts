import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { ensureDirectory, inspectPath, installText, readText } from "./files.ts";

function noteParts(path: string) {
  const parts = path.split("/");
  if (!path.toLowerCase().endsWith(".md") || parts.some((part) =>
    !part || part.startsWith(".") || /[<>:"\\|?*\x00-\x1f]|[. ]$/u.test(part) ||
    /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(part))) {
    throw new Error("Use a vault-relative Markdown path with '/' separators");
  }
  return parts;
}

export class ObsidianMemoryStore {
  readonly root: string;

  private constructor(root: string) { this.root = root; }

  static async open(path: string) {
    const root = await realpath(path);
    if (!(await inspectPath(root))?.isDirectory()) throw new Error("Vault must be an existing directory");
    return new ObsidianMemoryStore(root);
  }

  async read(path: string) {
    return readText((await this.#locate(path, false)).file);
  }

  async write(path: string, markdown: string) {
    const { file, mode } = await this.#locate(path, true);
    await installText(file, markdown, mode, true);
  }

  async #locate(path: string, create: boolean) {
    const parts = noteParts(path);
    const name = parts.pop()!;
    let parent = this.root;
    for (const part of parts) {
      parent = join(parent, part);
      if (create) await ensureDirectory(parent, 0o777);
      else if (!(await inspectPath(parent))?.isDirectory()) throw new Error(`Not an ordinary directory: ${parent}`);
    }
    const file = join(parent, name);
    const existing = await inspectPath(file);
    if (existing && !existing.isFile()) throw new Error(`Not an ordinary file: ${file}`);
    return { file, mode: existing ? existing.mode & 0o777 : 0o666 };
  }
}
