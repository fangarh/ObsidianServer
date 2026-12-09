import { useEffect } from "react";
import type { MouseEventHandler, RefObject } from "react";
import { GenerationReview } from "../generation/GenerationReview";
import { DocumentMarkdown } from "./DocumentMarkdown";
import { documentHref } from "./navigation";
import type { ProjectDocuments } from "./useProjectDocuments";

const revisionDate = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "short" });

export function DocumentLoadError({ children, onRetry }: { children: string; onRetry: () => void }) {
  return (
    <div className="document-feedback">
      <p role="alert">{children}</p>
      <button className="open-catalog" type="button" onClick={onRetry}>Повторить</button>
    </div>
  );
}

type ReaderProps = {
  projectId: string;
  documentKey: string;
  fragment: string;
  documents: ProjectDocuments;
  article: RefObject<HTMLElement | null>;
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
  onRetry: () => void;
  canPublish: boolean;
};

export function DocumentReader({ projectId, documentKey, fragment, documents, article, onNavigate, onRetry, canPublish }: ReaderProps) {
  const { revision, revisionId, history, navigation, architecture, codeLinks, overview, selected, content } = documents;
  const navigationData = navigation.state === "ready" ? navigation.data : null;
  const exactId = content?.id;
  const hasHeading = Boolean(fragment && navigationData?.headings.some(({ id }) => id === fragment));

  useEffect(() => {
    if (!exactId || !hasHeading) return;
    const target = article.current?.querySelector<HTMLElement>(`[id="${CSS.escape(fragment)}"]`);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView();
  }, [article, fragment, exactId, hasHeading]);

  const currentId = !revisionId && content ? content.id.toLowerCase() : selected?.currentRevisionId.toLowerCase();
  const activeId = revisionId ?? currentId;
  const currentHref = documentHref(projectId, selected && selected !== overview ? selected.key : null);
  const proposed = history.state === "ready" && history.data.some(({ id, status }) =>
    id.toLowerCase() === revisionId && status === "proposed");
  const historicalLabel = proposed ? "Предложение" : revisionId === currentId ? "Текущая редакция" : "Прошлая редакция";

  return (
    <>
      {content || revisionId ? (
        <div className="revision-context">
          {content ? (
            <a href={documentHref(projectId, documentKey, content.id, hasHeading ? fragment : undefined)} onClick={onNavigate}>
              {revisionId ? historicalLabel : "Текущая редакция"} · <code>{content.id.slice(0, 8)}</code>
            </a>
          ) : null}
          {revisionId ? <a href={currentHref} onClick={onNavigate}>{selected ? "К текущей редакции" : "К обзору проекта"}</a> : null}
        </div>
      ) : null}
      <details className="revision-history" key={documentKey}>
        <summary>История редакций</summary>
        {history.state === "loading" ? <p role="status">Загрузка истории…</p> : null}
        {history.state === "error" ? (
          <DocumentLoadError onRetry={onRetry}>
            {history.status === 404 ? "История редакций недоступна." : "Не удалось загрузить историю редакций."}
          </DocumentLoadError>
        ) : null}
        {history.state === "ready" && history.data.length === 0 ? <p>История редакций пуста.</p> : null}
        {history.state === "ready" && history.data.length > 0 ? (
          <ul>
            {history.data.map(({ id, status, createdAt }) => {
              const label = id.toLowerCase() === currentId ? "Текущая редакция" : status === "proposed" ? "Предложение" : "Редакция";
              return (
                <li key={id}>
                  <a href={documentHref(projectId, documentKey, id)} onClick={onNavigate}
                    aria-current={id.toLowerCase() === activeId ? "true" : undefined} title={id}>
                    {label} · <code>{id.slice(0, 8)}</code>
                  </a>
                  {createdAt && <time dateTime={createdAt}>{revisionDate.format(new Date(createdAt))}</time>}
                </li>
              );
            })}
          </ul>
        ) : null}
      </details>
      {revision.state === "loading" ? <p role="status">Загрузка документа…</p> : null}
      {revision.state === "error" && revision.status === 404 ? <p role="alert">Документ или редакция не найдены.</p> : null}
      {(revision.state === "error" && revision.status !== 404) || (revision.state === "ready" && !content) ? (
        <DocumentLoadError onRetry={onRetry}>Не удалось загрузить документ.</DocumentLoadError>
      ) : null}
      {content ? <GenerationReview key={content.id} projectId={projectId} revision={content} proposed={proposed} canPublish={canPublish} /> : null}
      {content && (content.markdown.trim() ? (
        <article className="markdown" ref={article}>
          <DocumentMarkdown projectId={projectId} documentKey={content.key} revisionId={content.id} markdown={content.markdown}
            navigation={navigationData} architecture={architecture} codeLinks={codeLinks} onNavigate={onNavigate} />
        </article>
      ) : <p>Редакция пока пуста.</p>)}
    </>
  );
}
