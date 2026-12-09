import { useEffect, useMemo, useRef, useState } from "react";
import { prepareDiagram } from "./diagramSource";
import type { RenderedMermaid } from "./renderMermaid";

type DiagramNode = { id: string; title: string };

export type MermaidDiagramProps = {
  source: string;
  nodes?: readonly DiagramNode[];
  activeNodeId?: string;
  onSelectNode?: (id: string) => void;
  fallbackMessage?: string;
};

const minZoom = 50;
const maxZoom = 200;
const initialZoom = 100;
const zoomStep = 25;
const panStep = 40;
const arrowOffsets = new Map([
  ["ArrowLeft", { left: -panStep }],
  ["ArrowRight", { left: panStep }],
  ["ArrowUp", { top: -panStep }],
  ["ArrowDown", { top: panStep }],
]);

export function MermaidDiagram({ source, nodes = [], activeNodeId, onSelectNode, fallbackMessage }: MermaidDiagramProps) {
  const parsed = useMemo(() => prepareDiagram(source), [source]);
  const [result, setResult] = useState<{ source: string; image: RenderedMermaid | null }>();
  const [zoom, setZoom] = useState(initialZoom);
  const viewport = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (fallbackMessage || "error" in parsed) return;
    let active = true;
    void import("./renderMermaid").then(({ renderMermaid }) => {
      if (active) return renderMermaid(parsed.source, parsed.type);
    }).then((image) => {
      if (active) setResult({ source, image: image ?? null });
    }).catch(() => {
      if (active) setResult({ source, image: null });
    });
    return () => { active = false; };
  }, [source, parsed, fallbackMessage]);

  const current = result?.source === source ? result.image : undefined;
  const svgUrl = useMemo(() => current && `data:image/svg+xml;charset=utf-8,${encodeURIComponent(current.svg)}`, [current]);
  const unavailable = fallbackMessage ?? ("error" in parsed ? parsed.error : current === null ? "Не удалось построить схему Mermaid." : undefined);
  if (unavailable) {
    return <div className="mermaid-preview">
      <p role="status">{unavailable}</p>
      <pre tabIndex={0}><code>{source}</code></pre>
    </div>;
  }
  if (!current || !svgUrl) return <p className="mermaid-loading" role="status">Загрузка схемы…</p>;

  const title = current.title || ("type" in parsed && parsed.type === "sequenceDiagram" ? "Диаграмма последовательности" : "Блок-схема");
  const nodesById = new Map(nodes.map((node) => [node.id, node]));

  function changeZoom(delta: number) {
    setZoom((level) => Math.min(maxZoom, Math.max(minZoom, level + delta)));
  }

  function resetZoom() {
    setZoom(initialZoom);
    viewport.current?.scrollTo({ left: 0, top: 0, behavior: "instant" });
  }

  return (
    <figure className="mermaid-preview">
      <div className="mermaid-toolbar" role="group" aria-label="Масштаб схемы">
        <button type="button" className="open-catalog" aria-label="Уменьшить масштаб" disabled={zoom <= minZoom}
          onClick={() => changeZoom(-zoomStep)}>−</button>
        <output aria-label="Масштаб">{zoom}%</output>
        <button type="button" className="open-catalog" aria-label="Увеличить масштаб" disabled={zoom >= maxZoom}
          onClick={() => changeZoom(zoomStep)}>+</button>
        <button type="button" className="open-catalog" onClick={resetZoom}>Сбросить масштаб</button>
      </div>
      <div className="mermaid-viewport" ref={viewport} tabIndex={0} role="region" aria-label={title} onKeyDown={(event) => {
        if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey) return;
        const offset = arrowOffsets.get(event.key);
        // A native arrow animation can overwrite the position after a reset.
        if (offset) event.currentTarget.scrollBy({ ...offset, behavior: "instant" });
        else if (event.key === "+" || event.key === "=") changeZoom(zoomStep);
        else if (event.key === "-") changeZoom(-zoomStep);
        else if (event.key === "0") resetZoom();
        else return;
        event.preventDefault();
      }}>
        <div className="mermaid-canvas" style={{ width: current.width * zoom / 100, height: current.height * zoom / 100 }}>
          <img src={svgUrl} alt={title} draggable={false} onError={() => setResult({ source, image: null })} />
          {onSelectNode ? current.markers.map(({ id, x, y, width, height }, index) => {
            const node = nodesById.get(id);
            return node && [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0 ? (
              <button type="button" key={`${id}:${index}`} className="mermaid-node" aria-label={`Компонент схемы «${node.title}»`}
                aria-pressed={id === activeNodeId} style={{ left: `${x * 100}%`, top: `${y * 100}%`,
                  width: `${width * 100}%`, height: `${height * 100}%` }} onClick={() => onSelectNode(id)} />
            ) : null;
          }) : null}
        </div>
      </div>
      <details className="mermaid-source">
        <summary>Исходный текст Mermaid</summary>
        <pre tabIndex={0}><code>{source}</code></pre>
      </details>
    </figure>
  );
}
