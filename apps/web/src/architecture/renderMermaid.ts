import mermaidUrl from "mermaid/dist/mermaid.min.js?url";
import { maxDiagramLength } from "./diagramSource";
import type { DiagramType } from "./diagramSource";

export type Marker = { id: string; x: number; y: number; width: number; height: number };
export type RenderedMermaid = { svg: string; width: number; height: number; markers: Marker[]; title: string };

// Serialized into the isolated frame. This function only uses browser globals and its argument.
function renderInFrame(maxTextSize: number) {
  const mermaid = (window as Window & { mermaid?: {
    initialize: (config: Record<string, string | boolean | number>) => void;
    render: (id: string, source: string) => Promise<{ svg: string }>;
  } }).mermaid!;
  mermaid.initialize({
    startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, logLevel: "fatal",
    htmlLabels: false, maxTextSize, maxEdges: 500, theme: "dark",
    fontFamily: '"Segoe UI", Arial, sans-serif',
  });
  let serial = 0;

  window.addEventListener("message", async (event: MessageEvent<{ source: string; type: DiagramType }>) => {
    const port = event.ports[0];
    if (event.source !== window.parent || !port) return;
    const temporary = document.createElement("div");
    const id = `diagram-${++serial}`;
    try {
      const { svg } = await mermaid.render(id, event.data.source);
      temporary.innerHTML = svg;
      document.body.append(temporary);
      const element = temporary.querySelector("svg");
      if (!element) throw new Error("Missing SVG");
      const { width, height } = element.viewBox.baseVal;
      if (!(width > 0) || !(height > 0) || width > 50_000 || height > 50_000) throw new Error("Invalid SVG size");
      element.setAttribute("width", String(width));
      element.setAttribute("height", String(height));
      element.style.maxWidth = "none";
      const canvas = element.getBoundingClientRect();
      const flowchart = event.data.type === "flowchart";
      const selector = flowchart ? "g.node[id]" : '[data-et="participant"][data-id]';
      const flowchartPrefix = `${id}-flowchart-`;
      const markers = Array.from(element.querySelectorAll(selector), (node) => {
        const bounds = node.getBoundingClientRect();
        // Mermaid 12.4.1 adds a render prefix and an occurrence suffix to flowchart node IDs.
        const nodeId = flowchart && node.id.startsWith(flowchartPrefix)
          ? node.id.slice(flowchartPrefix.length).replace(/-\d+$/, "") : node.getAttribute("data-id") ?? "";
        return { id: nodeId, x: (bounds.left - canvas.left) / canvas.width,
          y: (bounds.top - canvas.top) / canvas.height, width: bounds.width / canvas.width, height: bounds.height / canvas.height };
      });
      port.postMessage({ svg: new XMLSerializer().serializeToString(element), width, height, markers,
        title: element.querySelector("title")?.textContent ?? "" } satisfies RenderedMermaid);
    } catch {
      port.postMessage(null);
    } finally {
      temporary.remove();
      document.getElementById(`d${id}`)?.remove();
      port.close();
    }
  });
}

let renderer: Promise<HTMLIFrameElement> | undefined;

function loadRenderer() {
  renderer ??= (async () => {
    const response = await fetch(mermaidUrl, { mode: "same-origin", credentials: "same-origin" });
    if (!response.ok) throw new Error("Mermaid did not load");
    const code = (await response.text()).replace(/<\/script/gi, "<\\/script");
    const nonce = crypto.randomUUID();
    const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;
    const frame = document.createElement("iframe");
    frame.className = "mermaid-renderer";
    frame.title = "Mermaid";
    frame.tabIndex = -1;
    frame.setAttribute("aria-hidden", "true");
    frame.sandbox.add("allow-scripts");
    frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">` +
      `<body><script nonce="${nonce}">${code}\n;(${renderInFrame.toString()})(${maxDiagramLength})</script>`;
    const loaded = new Promise<HTMLIFrameElement>((resolve, reject) => {
      const timeout = window.setTimeout(() => { frame.remove(); reject(new Error("Mermaid did not initialize")); }, 12_000);
      frame.addEventListener("load", () => { window.clearTimeout(timeout); resolve(frame); }, { once: true });
    });
    document.body.append(frame);
    return loaded;
  })().catch((error: unknown) => {
    renderer = undefined;
    throw error;
  });
  return renderer;
}

export async function renderMermaid(source: string, type: DiagramType): Promise<RenderedMermaid | null> {
  const frame = await loadRenderer();
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const timeout = window.setTimeout(() => { port1.close(); resolve(null); }, 12_000);
    port1.onmessage = ({ data }: MessageEvent<RenderedMermaid | null>) => {
      window.clearTimeout(timeout);
      port1.close();
      resolve(data);
    };
    frame.contentWindow?.postMessage({ source, type }, "*", [port2]);
  });
}
