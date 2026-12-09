import { useId, useState } from "react";
import type { MouseEventHandler } from "react";
import { CodeSymbolLink } from "../codeLinks/CodeSymbolLink";
import { documentHref } from "../documents/navigation";
import type { ArchitectureDiagramModel } from "./api";
import { MermaidDiagram } from "./MermaidDiagram";

export function ArchitectureDiagram({ source, diagram, notice, error, projectId, onNavigate }: {
  source: string;
  diagram?: ArchitectureDiagramModel;
  notice?: string;
  error?: string;
  projectId: string;
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
}) {
  const [active, setActive] = useState<string>();
  const cardId = useId();
  const nodes = diagram?.mapStatus === "available" ? diagram.nodes : [];
  const selected = nodes.find(({ id }) => id === active);

  return (
    <div className="architecture-diagram" data-diagram-id={diagram?.id}>
      <MermaidDiagram source={source} nodes={nodes} activeNodeId={selected?.id} onSelectNode={setActive} fallbackMessage={error} />
      {notice ? <p className="architecture-notice" role="status">{notice}</p> : null}
      {nodes.length ? (
        <div className="architecture-components">
          <nav aria-label="Компоненты схемы">
            <ul>
              {nodes.map(({ id, title }) => <li key={id}>
                <button className="open-catalog" type="button" aria-pressed={id === selected?.id}
                  aria-controls={cardId} onClick={() => setActive(id)}>{title}</button>
              </li>)}
            </ul>
          </nav>
          <div className="architecture-card" id={cardId} aria-live="polite">
            {selected ? (
              <>
                <h3>{selected.title}</h3>
                {selected.description ? <p>{selected.description}</p> : null}
                {selected.links.length ? <ul>
                  {selected.links.map((link, index) => <li key={index}>
                    {link.kind === "document" ? (
                      <a href={documentHref(link.projectId, link.key, link.revisionId)}
                        onClick={link.projectId === projectId ? onNavigate : undefined}>{link.label}</a>
                    ) : (
                      <CodeSymbolLink symbol={link.symbol} showSymbol>{link.label}</CodeSymbolLink>
                    )}
                  </li>)}
                </ul> : <p>Нет доступных ссылок.</p>}
              </>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
