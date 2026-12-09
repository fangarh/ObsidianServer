import { ArchitectureMap, MAX_ARCHITECTURE_BLOCK_LENGTH, MAX_ARCHITECTURE_DIAGRAMS, MAX_ARCHITECTURE_ISSUES } from "@project-memory/contracts/architecture";
import type { ArchitectureIssue, DiagramDocument } from "@project-memory/contracts/architecture";
import { MarkdownParser } from "../documents/MarkdownParser.ts";
import type { MarkdownCodeFence } from "../documents/MarkdownParser.ts";

const parser = new MarkdownParser();
type ParsedDiagram = Omit<DiagramDocument, "nodes"> & { nodes: ArchitectureMap["nodes"] };

function parseMap(value: string): ArchitectureMap | undefined {
  if (value.length > MAX_ARCHITECTURE_BLOCK_LENGTH) return;
  try {
    const parsed = ArchitectureMap.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

function diagramType(source: string): DiagramDocument["type"] | ArchitectureIssue["code"] {
  if (source.length > MAX_ARCHITECTURE_BLOCK_LENGTH) return "diagram-too-large";
  if (!source.isWellFormed() || source.includes("\0") || /%%\s*\{/u.test(source)) return "invalid-diagram";

  const command = source.split(/\r?\n/u).map((line) => line.trim()).find((line) => line && !line.startsWith("%%"));
  if (!command || command === "---") return "invalid-diagram";
  if (/^flowchart(?:[\t ;]|$)/u.test(command)) return "flowchart";
  if (/^sequenceDiagram(?:[\t ;]|$)/u.test(command)) return "sequenceDiagram";
  return "unsupported-diagram";
}

function follows(block: MarkdownCodeFence | undefined, previous: MarkdownCodeFence | undefined): boolean {
  return !!block && !!previous && block.index === previous.index + 1;
}

export function parseArchitectureMarkdown(markdown: string): { diagrams: ParsedDiagram[]; issues: ArchitectureIssue[] } {
  const blocks = [...parser.topLevelCodeFences(markdown)];
  const diagrams: ParsedDiagram[] = [];
  const issues: ArchitectureIssue[] = [];
  let number = 0;
  const report = (line: number, code: ArchitectureIssue["code"]) => {
    if (issues.length < MAX_ARCHITECTURE_ISSUES) issues.push({ line, code });
  };

  for (const [index, block] of blocks.entries()) {
    if (block.language === "architecture-map") {
      const previous = blocks[index - 1];
      if (previous?.language !== "mermaid" || !follows(block, previous)) report(block.line, "orphan-map");
    }
    if (block.language !== "mermaid") continue;

    number++;
    if (number > MAX_ARCHITECTURE_DIAGRAMS) {
      if (number === MAX_ARCHITECTURE_DIAGRAMS + 1) report(block.line, "diagram-limit");
      continue;
    }
    const { source, line, column } = block;
    const type = diagramType(source);
    if (type !== "flowchart" && type !== "sequenceDiagram") {
      report(line, type);
      continue;
    }

    const next = blocks[index + 1];
    const mapBlock = next?.language === "architecture-map" && follows(next, block) ? next : undefined;
    const map = mapBlock && parseMap(mapBlock.source);
    if (mapBlock && !map) report(mapBlock.line, "invalid-map");
    diagrams.push({ id: `diagram-${number}`, type, source, line, column, nodes: map?.nodes ?? [],
      mapStatus: map ? "available" : mapBlock ? "invalid" : "missing" });
  }
  return { diagrams, issues };
}
