import type { MouseEventHandler } from "react";
import type { DocumentHeading } from "./api";
import { documentTitle } from "./api";
import { DocumentLoadError } from "./DocumentReader";
import { documentHref } from "./navigation";
import type { ProjectDocuments } from "./useProjectDocuments";

type NavigationProps = {
  projectId: string;
  fragment: string;
  documents: ProjectDocuments;
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
};

function Outline({ projectId, documentKey, revisionId, fragment, headings, onNavigate }: {
  projectId: string;
  documentKey: string;
  revisionId: string;
  fragment: string;
  headings: DocumentHeading[];
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
}) {
  const topLevel = headings.reduce((minimum, { level }) => Math.min(minimum, level), 6);

  return (
    <nav aria-label="Оглавление">
      <ul className="document-outline">
        {headings.map(({ id, text, level }) => (
          <li key={id} style={{ paddingInlineStart: `${(level - topLevel) * 0.6}em` }}>
            <a href={documentHref(projectId, documentKey, revisionId, id)} onClick={onNavigate}
              aria-current={fragment === id ? "location" : undefined}>{text || id}</a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function CompactOutline({ projectId, fragment, documents, onNavigate }: NavigationProps) {
  const { content, navigation } = documents;
  if (!content || navigation.state !== "ready" || !navigation.data.headings.length) return null;

  return (
    <details className="compact-outline revision-history" key={content.id}>
      <summary>Оглавление</summary>
      <Outline projectId={projectId} documentKey={content.key} revisionId={content.id} fragment={fragment}
        headings={navigation.data.headings} onNavigate={onNavigate} />
    </details>
  );
}

export function DocumentNavigation({ projectId, fragment, documents, onNavigate, onRetry }: NavigationProps & {
  onRetry: () => void;
}) {
  const { content, navigation } = documents;
  if (!content) return null;

  if (navigation.state === "loading") return <p role="status">Загрузка навигации по документу…</p>;
  if (navigation.state === "error") {
    return <DocumentLoadError onRetry={onRetry}>Не удалось загрузить оглавление и обратные ссылки.</DocumentLoadError>;
  }

  const { headings, backlinks } = navigation.data;
  return (
    <>
      <section className="wide-outline">
        <h2>В этом документе</h2>
        {headings.length ? <Outline projectId={projectId} documentKey={content.key} revisionId={content.id}
          fragment={fragment} headings={headings} onNavigate={onNavigate} /> : <p>В редакции нет заголовков.</p>}
      </section>
      <section>
        <h2>Обратные ссылки</h2>
        {backlinks.length ? (
          <ul className="backlinks">
            {backlinks.map((item) => (
              <li key={`${item.key}:${item.revisionId}`}>
                <a href={documentHref(projectId, item.key, item.revisionId)} onClick={onNavigate}>
                  {item.title || documentTitle(item)}
                </a>
              </li>
            ))}
          </ul>
        ) : <p>Нет обратных ссылок.</p>}
      </section>
    </>
  );
}
