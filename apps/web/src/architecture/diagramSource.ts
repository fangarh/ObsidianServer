export const maxDiagramLength = 16_000;
export const maxDiagramsPerRevision = 12;

export type DiagramType = "flowchart" | "sequenceDiagram";

export function prepareDiagram(source: string): { source: string; type: DiagramType } | { error: string } {
  if (source.length > maxDiagramLength) return { error: "Схема слишком большая для просмотра." };

  const content = source.trimStart();
  if (/^---(?:\s|$)/.test(content) || /%%\s*\{/.test(source)) {
    return { error: "Настройки Mermaid из документа не поддерживаются." };
  }
  const text = source.replace(/^[\t ]*%%[^\r\n]*/gm, "").trim();
  const header = /^(flowchart|sequenceDiagram)(?=\s|;|$)/.exec(text)?.[1];
  if (header !== "flowchart" && header !== "sequenceDiagram") {
    return { error: "Поддерживаются схемы flowchart и sequenceDiagram." };
  }

  // Node actions, resource declarations and HTML are outside the diagram syntax served by the reader.
  if (/(?:^|[;\n])\s*(?:click|links?|linkProperty|properties)\s|@\s*\{|\burl\s*\(|<\/?[a-z][^<>]*>/iu
    .test(text.replace(/<br\s*\/?\s*>/giu, ""))) {
    return { error: "Ссылки, действия, внешние ресурсы и HTML в Mermaid не поддерживаются." };
  }
  return { source: text, type: header };
}
