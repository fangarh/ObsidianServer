import { useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent, MouseEventHandler } from "react";
import type { Project, Resource } from "../api";
import type { CommentList, CommentSection } from "../comments/api";
import { CommentComposer } from "../comments/CommentComposer";
import type { ComposerContext } from "../comments/CommentComposer";
import { CommentPanel } from "../comments/CommentPanel";
import { selectedQuote } from "../comments/selection";
import { documentTitle } from "../documents/api";
import type { ProjectSearch } from "../documents/api";
import { DocumentationRuns } from "../documents/DocumentationRuns";
import { CompactOutline, DocumentNavigation } from "../documents/DocumentNavigation";
import { DocumentLoadError, DocumentReader } from "../documents/DocumentReader";
import { MarkdownEditor } from "../documents/MarkdownEditor";
import { documentHref } from "../documents/navigation";
import { ProjectSearchForm, ProjectSearchResults } from "../documents/ProjectSearch";
import type { ProjectDocuments } from "../documents/useProjectDocuments";
import { Icon } from "../Icon";
import { catalogHref } from "../navigation";
import { ProjectMonogram, ProjectStatus } from "./ProjectList";
import { SectionSettings } from "./SectionSettings";

type ProjectPageProps = {
  project: Project;
  documents: ProjectDocuments;
  comments: Resource<CommentList>;
  userId: string;
  fragment: string;
  query: string;
  search: Resource<ProjectSearch>;
  onSearch: (q: string) => boolean;
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
  onRetry: () => void;
  revision: number;
  onCommentsChanged: () => void;
};

export function ProjectPage({
  project, documents, comments, userId, fragment, query, search, onSearch, onNavigate, onRetry, onCommentsChanged, revision,
}: ProjectPageProps) {
  const { list, sections, activeSections, overview, selected, documentKey, content, revisionId, publication, history, navigation, requested } = documents;
  const items = list.state === "ready" ? list.data : [];
  const byKey = new Map(items.map((item) => [item.key, item]));
  const canManageSections = sections.state === "ready" && sections.data.canManage;
  const openedDocument = content ?? selected;
  const heading = useRef<HTMLHeadingElement>(null);
  const article = useRef<HTMLElement>(null);
  const commentsHeading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const captured = useRef<{ revisionId: string; section: CommentSection } | null>(null);
  const [composer, setComposer] = useState<ComposerContext | null>(null);
  const [createdFor, setCreatedFor] = useState<string>();
  const canCreate = publication === "published" && comments.state === "ready" && comments.data.permissions.canCreate;
  const displayedRevisionId = content?.id;
  const sectionHeadings = navigation.state === "ready" ? navigation.data.headings : [];

  useEffect(() => {
    if (document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    setComposer((active) => {
      if (!active || active.key !== documentKey || publication === "proposed") return null;
      if (!active.headings.length && active.revisionId === displayedRevisionId && navigation.state === "ready" &&
        navigation.data.headings.length) return { ...active, headings: navigation.data.headings };
      return active;
    });
  }, [displayedRevisionId, documentKey, navigation, publication]);

  const navigate = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    const hasFragment = Boolean(event.currentTarget.hash);
    onNavigate(event);
    if (event.defaultPrevented && !hasFragment) heading.current?.focus();
  }, [onNavigate]);

  function submitSearch(value: string) {
    if (onSearch(value)) heading.current?.focus();
  }

  function captureQuote() {
    const section = selectedQuote(article.current, sectionHeadings);
    captured.current = content && section ? { revisionId: content.id, section } : null;
  }

  function openComposer(event: MouseEvent<HTMLButtonElement>) {
    if (!content || !canCreate) return;
    const saved = event.detail && captured.current?.revisionId === content.id ? captured.current.section : undefined;
    const section = saved ?? selectedQuote(article.current, sectionHeadings) ?? undefined;
    captured.current = null;
    opener.current = event.currentTarget;
    setCreatedFor(undefined);
    setComposer({ projectId: project.id, key: content.key, revisionId: content.id, title: documentTitle(content), section,
      headings: sectionHeadings, sectionId: sectionHeadings.some(({ id }) => id === fragment) ? fragment : "" });
  }

  function closeComposer() {
    setComposer(null);
    if (opener.current?.isConnected) opener.current.focus();
    else commentsHeading.current?.focus();
  }

  function commentCreated() {
    setCreatedFor(composer?.key);
    onCommentsChanged();
  }

  return (
    <div className="doc-shell">
      <aside className={`tree${activeSections.length ? " has-documents" : ""}`} aria-label="Проект">
        <div className="tree-project"><ProjectMonogram name={project.name} /><span>{project.name}</span></div>
        {activeSections.length ? (
          <nav className="project-sections" aria-label="Документы проекта">
            {activeSections.map((section) => (
              <div className="project-section" key={section.key}>
                <h2>{section.title}</h2>
                {section.documentKeys.length ? (
                  <ul className="document-list">
                    {section.documentKeys.map((key) => {
                      const item = byKey.get(key);
                      return item ? (
                        <li key={key}>
                          <a href={documentHref(project.id, item === overview ? null : key)} onClick={navigate}
                            aria-current={item === selected ? "page" : undefined}>{documentTitle(item)}</a>
                        </li>
                      ) : null;
                    })}
                  </ul>
                ) : null}
              </div>
            ))}
          </nav>
        ) : null}
      </aside>
      <main className="document" id="main-content" tabIndex={-1}>
        <nav className="breadcrumbs" aria-label="Хлебные крошки">
          <a href={catalogHref}>Проекты</a><span aria-hidden="true">/</span><span>{project.name}</span>
        </nav>
        <h1 ref={heading} tabIndex={-1}>{query ? "Поиск по проекту" : openedDocument ? documentTitle(openedDocument) : project.name}</h1>
        <ProjectSearchForm query={query} onSearch={submitSearch} />
        {sections.state === "error" ? <DocumentLoadError onRetry={onRetry}>Не удалось загрузить разделы проекта.</DocumentLoadError> : null}
        {canManageSections ? <SectionSettings projectId={project.id} documents={documents} onRefresh={onRetry} onNavigate={navigate}
          revision={revision} /> : null}
        {canManageSections ? <DocumentationRuns projectId={project.id} revision={revision} onNavigate={navigate} /> : null}
        {query ? (
          <ProjectSearchResults projectId={project.id} query={query} search={search} onNavigate={navigate} onRetry={onRetry} />
        ) : documentKey ? (
          <>
            <CompactOutline projectId={project.id} fragment={fragment} documents={documents} onNavigate={navigate} />
            {content && publication === "published" ? (
              <div className="comment-shortcuts">
                <button className="open-catalog" type="button" onClick={() => commentsHeading.current?.focus()}>К замечаниям</button>
                {canCreate ? <button className="open-catalog" type="button" onPointerDown={captureQuote}
                  onClick={openComposer}>Оставить замечание</button> : null}
              </div>
            ) : null}
            {canManageSections && !revisionId && content && publication === "published" ? (
              <MarkdownEditor key={content.key} projectId={project.id} current={content} userId={userId} onNavigate={navigate} onRefresh={onRetry} />
            ) : null}
            <DocumentReader projectId={project.id} documentKey={documentKey} fragment={fragment} documents={documents}
              article={article} onNavigate={navigate} onRetry={onRetry} canPublish={canManageSections} />
          </>
        ) : (
          <>
            <p className="doc-lede">{project.description}</p>
            <ProjectStatus status={project.status} />
            <div className="document-state">
              {list.state === "loading" || sections.state === "loading" ? <p role="status">Загрузка документов…</p> : null}
              {list.state === "error" ? (
                <DocumentLoadError onRetry={onRetry}>
                  {list.status === 404 ? "Документы проекта недоступны." : "Не удалось загрузить список документов."}
                </DocumentLoadError>
              ) : null}
              {list.state === "ready" && sections.state === "ready" && (requested ? (
                <div className="document-feedback">
                  <p role="alert">Документ или редакция не найдены.</p>
                  <a href={documentHref(project.id)} onClick={navigate}>К обзору проекта</a>
                </div>
              ) : (
                <p>{activeSections.some(({ documentKeys }) => documentKeys.length) ? "Выберите документ в разделах проекта." :
                  "В текущих разделах нет опубликованных документов."}</p>
              ))}
            </div>
          </>
        )}
      </main>
      <aside className="inspector" aria-label="Навигация и репозиторий">
        <DocumentNavigation projectId={project.id} fragment={fragment} documents={documents} onNavigate={navigate} onRetry={onRetry} />
        {content ? (
          <CommentPanel key={content.key} heading={commentsHeading} comments={comments} publication={publication}
            waitingForHistory={history.state === "loading"} userId={userId} revisions={history.state === "ready" ? history.data : []}
            created={createdFor === content.key} onOpen={openComposer} onCapture={captureQuote} onNavigate={navigate}
            onChanged={onCommentsChanged} onRetry={onRetry} />
        ) : null}
        <section>
          <h2>Репозиторий</h2>
          <a className="source-link" href={project.repository.url} target="_blank" rel="noopener noreferrer">
            <code>{project.repository.name}</code><Icon name="external" size={16} />
            <span className="visually-hidden"> (откроется в новой вкладке)</span>
          </a>
        </section>
      </aside>
      {composer && composer.key === documentKey && publication !== "proposed" ? (
        <CommentComposer context={composer} canCreate={canCreate} isDisplayedRevision={displayedRevisionId === composer.revisionId}
          onClose={closeComposer} onCreated={commentCreated} onAccessChanged={onRetry} />
      ) : null}
    </div>
  );
}
