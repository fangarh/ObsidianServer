import type { ComponentProps } from "react";
import { Icon } from "../Icon";
import { maxQueryLength } from "../navigation";
import { ProjectList } from "./ProjectList";

type CatalogProps = Omit<ComponentProps<typeof ProjectList>, "searched"> & {
  query: string;
  onQueryChange: (value: string) => void;
};

export function ProjectCatalogPage({ query, onQueryChange, ...listProps }: CatalogProps) {
  return (
    <main className="catalog-main start-page" id="main-content" tabIndex={-1}>
      <header className="start-heading">
        <h1>Проекты</h1>
        <label className="catalog-search">
          <Icon name="search" size={23} />
          <input id="project-search" type="search" aria-label="Найти проект по названию"
            placeholder="Найти проект по названию" autoComplete="off" maxLength={maxQueryLength}
            value={query} onChange={(event) => onQueryChange(event.target.value)} />
        </label>
      </header>
      <ProjectList {...listProps} searched={Boolean(query.trim())} />
    </main>
  );
}
