import { createContext, useContext, useMemo } from "react";
import type { MouseEventHandler, ReactNode } from "react";
import type { Resource } from "../api";
import { documentHref } from "../documents/navigation";
import type { CodeLink, CodeLinks } from "./api";

type CodeLinksContext = {
  projectId: string;
  documentKey: string;
  bySymbol?: ReadonlyMap<string, CodeLink>;
  state?: Resource<CodeLinks>["state"];
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
};

const context = createContext<CodeLinksContext | null>(null);

export function DocumentCodeLinks({ projectId, documentKey, resource, onNavigate, children }: {
  projectId: string;
  documentKey: string;
  resource: Resource<CodeLinks> | null;
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
  children: ReactNode;
}) {
  const value = useMemo(() => ({
    projectId, documentKey, onNavigate, state: resource?.state,
    bySymbol: resource?.state === "ready" ? new Map(resource.data.links.map((link) => [link.symbol, link])) : undefined,
  }), [documentKey, onNavigate, projectId, resource]);
  return <context.Provider value={value}>{children}</context.Provider>;
}

export function CodeSymbolLink({ symbol, children, showSymbol, title }: {
  symbol: string;
  children: ReactNode;
  showSymbol?: boolean;
  title?: string;
}) {
  const current = useContext(context);
  const link = current?.bySymbol?.get(symbol);
  const canOpen = link?.status === "declaration" || link?.status === "file";
  let note: ReactNode;
  if (link?.status === "file") {
    note = link.reason === "ambiguous" ? "Файл подтверждён. Найдено несколько объявлений." :
      "Файл подтверждён. Объявление не найдено.";
  } else if (link?.status === "stale" && current) {
    note = <>Проверка устарела. <a href={documentHref(current.projectId, current.documentKey, link.previous.revisionId)}
      onClick={current.onNavigate}>Открыть прежнюю редакцию</a></>;
  } else if (link?.status === "unverified") {
    note = "Источник не проверен";
  } else if (current?.state === "loading") {
    note = "Загрузка сведений об источнике…";
  } else if (current?.state === "error") {
    note = "Не удалось загрузить сведения об источнике.";
  }

  return <>
    {canOpen ? (
      <a href={link.openPath} title={title} target="_blank" rel="noopener noreferrer">
        {children}<span className="visually-hidden"> (откроется в новой вкладке)</span>
      </a>
    ) : children}
    {showSymbol ? <> <code>{symbol}</code></> : null}
    {note ? <small className="code-link-note" data-code-link-note="">{note}</small> : null}
  </>;
}
