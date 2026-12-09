import type { MouseEventHandler } from "react";
import type { Resource } from "../api";
import { Icon } from "../Icon";
import { documentTitle, maxDocumentQueryLength } from "./api";
import type { ProjectSearch } from "./api";
import { DocumentLoadError } from "./DocumentReader";
import { documentHref } from "./navigation";

export function ProjectSearchForm({ query, onSearch }: { query: string; onSearch: (q: string) => void }) {
  return (
    <form className="document-search" role="search" onSubmit={(event) => {
      event.preventDefault();
      const value = new FormData(event.currentTarget).get("q");
      if (typeof value === "string") onSearch(value);
    }}>
      <label className="catalog-search">
        <Icon name="search" size={20} />
        <input key={query} type="search" name="q" aria-label="Поиск по документам проекта"
          placeholder="Поиск по документам" autoComplete="off" defaultValue={query} maxLength={maxDocumentQueryLength} required />
      </label>
      <button className="open-catalog" type="submit">Найти</button>
    </form>
  );
}

export function ProjectSearchResults({ projectId, query, search, onNavigate, onRetry }: {
  projectId: string;
  query: string;
  search: Resource<ProjectSearch>;
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
  onRetry: () => void;
}) {
  return (
    <section className="search-results" aria-label="Результаты поиска" aria-busy={search.state === "loading"}>
      {search.state === "loading" ? <p role="status">Ищем по документам…</p> : null}
      {search.state === "error" ? (
        <DocumentLoadError onRetry={onRetry}>
          {search.status === 404 ? "Поиск по документам недоступен." : "Не удалось выполнить поиск."}
        </DocumentLoadError>
      ) : null}
      {search.state === "ready" ? (
        <>
          <p role="status">{search.data.total ? <>Найдено по запросу «{query}» — {search.data.total}</> :
            <>По запросу «{query}» ничего не найдено.</>}</p>
          {search.data.results.length ? (
            <ul>
              {search.data.results.map((item) => (
                <li key={`${item.key}:${item.revisionId}`}>
                  <a href={documentHref(projectId, item.key, item.revisionId)} onClick={onNavigate}>
                    {item.title || documentTitle(item)}
                  </a>
                  {item.match === "identifier" ? <small>Совпадение по идентификатору</small> : null}
                  <p>{item.snippet}</p>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
