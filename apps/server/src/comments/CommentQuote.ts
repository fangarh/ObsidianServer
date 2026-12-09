import type { CommentAnchor, DocumentRevision } from "@project-memory/contracts/knowledge";
import type { PhrasingContent, Root, RootContent } from "mdast";
import { remark } from "remark";
import remarkGfm from "remark-gfm";
import { MarkdownParser } from "../documents/MarkdownParser.ts";

const markdown = remark().use(remarkGfm).freeze();
const parser = new MarkdownParser();
type Point = { line: number; column: number };

function normalizedText(text: string): string {
  return text.replace(/[\u0000\s]+/gu, " ").trim().normalize("NFC");
}

function positionOrder(a: Point, b: Point): number {
  return a.line - b.line || a.column - b.column;
}

function inlineText(children: PhrasingContent[]): string {
  return children.map((child) => {
    if (child.type === "text" || child.type === "inlineCode") return child.value;
    if (child.type === "image" || child.type === "imageReference") return child.alt ?? "";
    if (child.type === "break") return " ";
    return "children" in child ? inlineText(child.children) : "";
  }).join("");
}

function* textInRange(parent: Root | RootContent, start: Point, end: Point | undefined): Generator<string> {
  if (!("children" in parent)) return;
  for (const node of parent.children) {
    if (!node.position) continue;
    if (end && positionOrder(node.position.start, end) >= 0) break;
    if (positionOrder(node.position.end, start) <= 0) continue;

    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
      yield inlineText(node.children);
    } else if (node.type === "code") {
      yield node.value;
    } else {
      yield* textInRange(node, start, end);
    }
  }
}

export function quoteBelongsToSection(revision: DocumentRevision, section: NonNullable<CommentAnchor["section"]>): boolean {
  const quote = normalizedText(section.quote);
  if (!quote) return false;
  const { headings } = parser.parse(revision.key, revision.markdown);
  const index = headings.findIndex(({ id }) => id === section.id);
  if (index < 0) return false;
  const heading = headings[index];
  const end = headings.slice(index + 1).find(({ level }) => level <= heading.level);
  const text = normalizedText([...textInRange(markdown.parse(revision.markdown), heading, end)].join(" "));
  return text.includes(quote);
}
