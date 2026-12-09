import { posix } from "node:path";
import type { Root, RootContent } from "mdast";
import { remark } from "remark";
import remarkGfm from "remark-gfm";
import { markdownHeadingId } from "@project-memory/contracts/knowledge";
import type { VaultImportFile, VaultImportPreview } from "@project-memory/contracts/vault-import";
import type { VaultInventory } from "./VaultInventory.ts";

type Target = Pick<VaultImportPreview["items"][number], "key" | "path">;
type LinkChange = { path: string; from: string; to: string | null };
const parser = remark().use(remarkGfm).freeze();

function* nodes(parent: Root | RootContent): Generator<RootContent> {
  if ("children" in parent && parent.type !== "link" && parent.type !== "linkReference") {
    for (const child of parent.children) {
      yield child;
      yield* nodes(child);
    }
  }
}

function targetPath(path: string, destination: string, wiki: boolean, known: string[]) {
  if (!destination || /^[a-z][a-z\d+.-]*:|^\/|[\\?]/iu.test(destination)) return;
  const name = destination.endsWith(".md") ? destination : destination + ".md";
  const local = posix.normalize(posix.join(posix.dirname(path), name));
  if (known.includes(local)) return local;
  if (!wiki) return;
  if (known.includes(name)) return name;
  const matches = known.filter((candidate) => posix.basename(candidate) === name);
  if (matches.length === 1) return matches[0];
}

export class ImportPlanner {
  readonly #vault: VaultInventory;

  constructor(vault: VaultInventory) {
    this.#vault = vault;
  }

  async plan(selection: Target[]) {
    const known = (await this.#vault.scan()).map(({ path }) => path);
    const selected = new Map(selection.map(({ path, key }) => [path, key]));
    const changes: LinkChange[] = [];
    const files: VaultImportFile[] = [];
    for (const { path, key } of selection) {
      if (!known.includes(path)) throw new Error(`Note is absent from the vault inventory: ${path}`);
      const source = await this.#vault.read(path);
      const bom = source.startsWith("\uFEFF") ? 1 : 0;
      const parsed = parser.parse(source.slice(bom));
      const replacements: { start: number; end: number; value: string }[] = [];
      function destination(from: string, href: string, wiki: boolean) {
        if (/^[a-z][a-z\d+.-]*:|^\//iu.test(href)) return;
        const [target, ...fragments] = href.split("#");
        const fragment = fragments.join("#");
        let decoded: string;
        let heading: string;
        try {
          decoded = decodeURIComponent(target);
          heading = wiki ? fragment : decodeURIComponent(fragment);
        } catch {
          changes.push({ path, from, to: null });
          return;
        }
        if (!decoded && !wiki) return;
        if (wiki && heading.startsWith("^")) {
          changes.push({ path, from, to: null });
          return;
        }
        const resolved = decoded ? targetPath(path, decoded, wiki, known) : path;
        const targetKey = resolved && selected.get(resolved);
        if (!targetKey) {
          if (wiki || decoded.endsWith(".md")) changes.push({ path, from, to: null });
          return;
        }
        const relative = posix.relative(posix.dirname(key), targetKey) || posix.basename(targetKey);
        const anchor = heading ? "#" + encodeURIComponent(wiki ? markdownHeadingId(heading) : heading) : "";
        return relative + ".md" + anchor;
      }

      for (const node of nodes(parsed)) {
        const { start, end } = node.position ?? {};
        if (start?.offset === undefined || end?.offset === undefined) continue;
        const from = start.offset + bom;
        const to = end.offset + bom;
        const raw = source.slice(from, to);
        if (node.type === "text") {
          for (const match of raw.matchAll(/(?<![\\!])\[\[([^\]\n]+)\]\]/g)) {
            const [href, label = href] = match[1].split("|", 2);
            const url = destination(match[0], href, true);
            if (!url) continue;
            const value = `[${label.replace(/[\\[\]]/g, "\\$&")}](${url})`;
            replacements.push({ start: from + match.index, end: from + match.index + match[0].length, value });
            changes.push({ path, from: match[0], to: value });
          }
        } else if (node.type === "link" || node.type === "definition") {
          const url = destination(node.url, node.url, false);
          if (!url || url === node.url) continue;
          const label = node.type === "definition" ? raw.slice(0, raw.indexOf("]:") + 2) :
            source.slice(from, (node.children.at(-1)?.position?.end.offset ?? start.offset + 1) + bom) + "]";
          const title = node.title ? ' "' + node.title.replace(/[\\"]/g, "\\$&") + '"' : "";
          const value = node.type === "definition" ? `${label} ${url}${title}` : `${label}(${url}${title})`;
          replacements.push({ start: from, end: to, value });
          changes.push({ path, from: node.url, to: url });
        }
      }

      let markdown = source;
      for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
        markdown = markdown.slice(0, replacement.start) + replacement.value + markdown.slice(replacement.end);
      }
      files.push({ path, source, ...(markdown !== source ? { markdown } : {}) });
    }
    return { files, changes, excluded: known.filter((path) => !selected.has(path)) };
  }
}
