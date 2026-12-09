import { DocumentKey, markdownHeadingId } from "@project-memory/contracts/knowledge";
import type { PhrasingContent, Root, RootContent } from "mdast";
import { remark } from "remark";
import remarkGfm from "remark-gfm";

export type MarkdownHeading = { id: string; text: string; level: number; line: number; column: number };
export type MarkdownLink = { href: string; key: DocumentKey; fragment?: string };
export type MarkdownCodeFence = { index: number; language: string; source: string; line: number; column: number };
type CodeBlock = { value: string; language: string | null; mermaid: boolean };
type TextPart = { value: string; code?: true };

const markdown = remark().use(remarkGfm).freeze();

function* descendants(parent: Root | RootContent): Generator<RootContent> {
  if (!("children" in parent)) return;
  for (const child of parent.children) {
    yield child;
    yield* descendants(child);
  }
}

function* inlineParts(children: PhrasingContent[]): Generator<TextPart> {
  for (const child of children) {
    if (child.type === "text") yield { value: child.value };
    else if (child.type === "inlineCode") yield { value: child.value, code: true };
    else if (child.type === "image" || child.type === "imageReference") yield { value: child.alt ?? "" };
    else if (child.type === "break") yield { value: " " };
    else if ("children" in child) yield* inlineParts(child.children);
  }
}

function inlineText(children: PhrasingContent[], includeCode = true): string {
  return Array.from(inlineParts(children), ({ value, code }) => code && !includeCode ? " " : value).join("");
}

function isProseBlock(node: RootContent) {
  return node.type === "paragraph" || node.type === "heading" || node.type === "tableCell";
}

function plain(value: string): string {
  return value.replace(/[\u0000\s]+/gu, " ").trim().toWellFormed();
}

function resolveLink(source: DocumentKey, href: string): MarkdownLink | undefined {
  if (/^[a-z][a-z\d+.-]*:|^\/|[\\?\x00-\x1f\x7f]/iu.test(href)) return;
  const hash = href.indexOf("#");
  const path = hash === -1 ? href : href.slice(0, hash);
  let fragment: string | undefined;
  try {
    fragment = hash === -1 ? undefined : decodeURIComponent(href.slice(hash + 1)).normalize("NFC");
    if (fragment !== undefined && (!fragment || /[\x00-\x1f\x7f]/u.test(fragment))) return;
    if (!path) return fragment ? { href, key: source, fragment } : undefined;

    const segments = path.split("/");
    if (segments.at(-1) === "." || segments.at(-1) === "..") return;
    const parts = source.split("/").slice(0, -1);
    for (const segment of segments) {
      if (segment === ".") continue;
      if (segment === "..") {
        if (!parts.pop()) return;
        continue;
      }
      const decoded = decodeURIComponent(segment);
      if (!/^[a-z0-9]+(?:[.\-][a-z0-9]+)*$/u.test(decoded)) return;
      parts.push(decoded);
    }
    const key = DocumentKey.safeParse(parts.join("/").replace(/\.md$/u, ""));
    if (key.success) return fragment ? { href, key: key.data, fragment } : { href, key: key.data };
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
  }
}

function* headingsIn(root: Root) {
  const usedIds = new Set<string>();
  const nextSuffix = new Map<string, number>();
  for (const node of descendants(root)) {
    if (node.type !== "heading" || !node.position) continue;
    const text = plain(inlineText(node.children));
    const base = markdownHeadingId(text);
    let id = base;
    let suffix = nextSuffix.get(base) ?? 2;
    while (usedIds.has(id)) id = `${base}-${suffix++}`;
    usedIds.add(id);
    nextSuffix.set(base, suffix);
    yield { node, id, text, level: node.depth, ...node.position.start };
  }
}

function sectionIn(value: string, root: Root, id: string) {
  const headings = [...headingsIn(root)];
  const heading = headings.find((item) => item.id === id);
  if (!heading?.node.position || !root.children.includes(heading.node)) return;
  const { offset } = heading.node.position.end;
  if (offset === undefined) return;
  const breakAfterHeading = /^[ \t]*(\r\n|\n|\r)/.exec(value.slice(offset));
  const newline = breakAfterHeading?.[1] ?? "\n";
  const start = offset + (breakAfterHeading?.[0].length ?? 0);
  const next = headings.find((item) => item.line > heading.line && item.level <= heading.level && root.children.includes(item.node));
  const end = next?.offset ?? value.length;
  return { start, end, newline, heading, headings, prefixSeparator: breakAfterHeading ? "" : newline };
}

function outsideSection(root: Root, section: NonNullable<ReturnType<typeof sectionIn>>) {
  const outside = (offset: number | undefined) => offset !== undefined && (offset < section.start || offset >= section.end);
  return JSON.stringify({
    blocks: root.children.filter((node) => outside(node.position?.start.offset)),
    headings: section.headings.filter(({ offset }) => outside(offset)).map(({ id }) => id),
  }, (key, value: unknown) => key === "position" ? undefined : value);
}

export class MarkdownParser {
  topLevelHeadings(value: string) {
    const root = markdown.parse(value);
    return [...headingsIn(root)].filter(({ node, id }) => root.children.includes(node) && id.length <= 500)
      .map(({ id, text, level }) => ({ id, text, level }));
  }

  sectionBody(value: string, headingId: string) {
    const section = sectionIn(value, markdown.parse(value), headingId);
    return section && value.slice(section.start, section.end);
  }

  replaceSectionBody(value: string, headingId: string, body: string) {
    const base = markdown.parse(value);
    const section = sectionIn(value, base, headingId);
    if (!section) return;
    for (const node of descendants(markdown.parse(body))) {
      if (node.type === "html" || node.type === "definition" || node.type === "footnoteDefinition" ||
          (node.type === "heading" && node.depth <= section.heading.level)) return;
    }

    const { start, end, newline } = section;
    const updated = value.slice(0, start) + section.prefixSeparator + newline + body.trimEnd() +
      newline + newline + value.slice(end);
    const parsed = markdown.parse(updated);
    const target = sectionIn(updated, parsed, headingId);
    if (!target || target.heading.offset !== section.heading.offset ||
        outsideSection(base, section) !== outsideSection(parsed, target)) return;
    const replacedHeadings = new Set(section.headings.filter(({ offset, id }) =>
      id === headingId || (offset !== undefined && offset >= start && offset < end)).map(({ id }) => id));
    return { markdown: updated, replacedHeadings };
  }

  *topLevelCodeFences(value: string): Generator<MarkdownCodeFence> {
    for (const [index, node] of markdown.parse(value).children.entries()) {
      if (node.type !== "code" || !node.lang || !node.position) continue;
      const { line, column } = node.position.start;
      yield { index, language: node.lang.toLowerCase(), source: node.value, line, column };
    }
  }

  *excerptParts(value: string): Generator<TextPart> {
    for (const node of descendants(markdown.parse(value))) {
      if (isProseBlock(node)) {
        yield* inlineParts(node.children);
        yield { value: " " };
      }
    }
  }

  parse(source: DocumentKey, value: string) {
    const root = markdown.parse(value);
    const headings: MarkdownHeading[] = Array.from(headingsIn(root), ({ id, text, level, line, column }) =>
      ({ id, text, level, line, column }));
    const codeBlocks: CodeBlock[] = [];
    const codeSpans: string[] = [];
    const prose: string[] = [];
    const display: string[] = [];
    const linkDestinations: ({ href: string } | { identifier: string })[] = [];
    const definitions = new Map<string, string>();
    const usedIds = new Set(headings.map(({ id }) => id));

    for (const node of descendants(root)) {
      if (isProseBlock(node)) {
        display.push(inlineText(node.children));
        prose.push(inlineText(node.children, false));
      }
      if (node.type === "code") {
        const language = node.lang ?? null;
        codeBlocks.push({ value: node.value, language, mermaid: language?.toLowerCase() === "mermaid" });
        display.push(node.value);
      } else if (node.type === "inlineCode") {
        codeSpans.push(node.value);
      } else if (node.type === "link") {
        linkDestinations.push({ href: node.url });
      } else if (node.type === "linkReference") {
        linkDestinations.push({ identifier: node.identifier });
      } else if (node.type === "definition" && !definitions.has(node.identifier)) {
        definitions.set(node.identifier, node.url);
      }
    }

    const links: MarkdownLink[] = [];
    for (const destination of linkDestinations) {
      const href = "href" in destination ? destination.href : definitions.get(destination.identifier);
      const link = href === undefined ? undefined : resolveLink(source, href);
      if (link && (!link.href.startsWith("#") || (link.fragment && usedIds.has(link.fragment)))) links.push(link);
    }

    return { headings, links, codeBlocks, codeSpans, prose: plain(prose.join(" ")), display: plain(display.join(" ")) };
  }
}
