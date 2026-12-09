import { decodeMarkdownSymbol } from "./api";

type MarkdownNode = {
  type: string;
  children?: MarkdownNode[];
  identifier?: string;
  url?: string;
  data?: { hProperties?: Record<string, unknown> };
};

function mark(node: MarkdownNode, url: string) {
  const symbol = decodeMarkdownSymbol(url);
  if (symbol === undefined) return;
  node.data ??= {};
  node.data.hProperties = { ...node.data.hProperties, dataCodeSymbol: symbol };
}

export function markCodeSymbolLinks() {
  // Read destinations before the Markdown renderer normalizes their percent encoding.
  return (tree: MarkdownNode) => {
    const definitions = new Map<string, string>();
    const references: { node: MarkdownNode; id: string }[] = [];

    function walk(node: MarkdownNode) {
      if (node.type === "link" && node.url) mark(node, node.url);
      if (node.identifier) {
        const id = node.identifier.toUpperCase();
        if (node.type === "definition" && node.url !== undefined && !definitions.has(id)) definitions.set(id, node.url);
        if (node.type === "linkReference") references.push({ node, id });
      }
      node.children?.forEach(walk);
    }

    walk(tree);
    for (const { node, id } of references) {
      const url = definitions.get(id);
      if (url) mark(node, url);
    }
  };
}
