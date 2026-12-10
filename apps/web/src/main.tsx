import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { PlatformAccessSettings, ProjectAccessSettings } from "./access/AccessSettingsPage";
import { permissionsEndpoint } from "./access/api";
import { logout, projectEndpoint, projectListEndpoint, sessionEndpoint, useApiResource } from "./api";
import { commentsEndpoint } from "./comments/api";
import { projectSearchEndpoint } from "./documents/api";
import { documentHref, projectSearchHref, useDocumentLocation } from "./documents/navigation";
import { useProjectDocuments } from "./documents/useProjectDocuments";
import { Icon } from "./Icon";
import { catalogHref, platformAccessHref, platformPromptsHref, projectAccessHref, projectHref, projectPromptsHref, projectSkillsHref, readCatalogQuery, readProjectId, updateCatalogUrl } from "./navigation";
import { ProjectCatalogPage } from "./projects/ProjectCatalogPage";
import { ProjectPage } from "./projects/ProjectPage";
import { promptPath, promptPermissions } from "./prompts/api";
import { PromptSettingsPage } from "./prompts/PromptSettingsPage";
import "./styles.css";

const SkillCatalogPage = lazy(async () => ({ default: (await import("./skills/SkillCatalogPage")).SkillCatalogPage }));

const onCatalog = location.pathname === "/";
const routeProject = readProjectId(location.pathname);
const address = location.pathname + location.search;
const platformAccess = address === platformAccessHref;
const projectAccess = routeProject !== null && location.search === "?access=project";
const platformPrompts = address === platformPromptsHref;
const projectPrompts = routeProject !== null && location.search === "?prompts=project";
const projectSkills = routeProject !== null && location.search === "?skills=project";

function PageState({ title, children, pending = false }: { title: string; children: ReactNode; pending?: boolean }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!pending && document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, [pending, title]);

  return (
    <main className="catalog-main start-page state-page" id="main-content" tabIndex={-1}>
      <h1 tabIndex={-1} ref={heading}>{title}</h1>
      {children}
    </main>
  );
}

function App() {
  const [query, setQuery] = useState(readCatalogQuery);
  const [revision, setRevision] = useState(0);
  const [commentRevision, setCommentRevision] = useState(0);
  const [logoutState, setLogoutState] = useState<"idle" | "pending" | "error">("idle");
  const validRoute = onCatalog || routeProject !== null;
  const session = useApiResource(validRoute ? sessionEndpoint : null, revision);
  const project = useApiResource(routeProject ? projectEndpoint(routeProject) : null, revision);
  const projects = useApiResource(onCatalog && !platformAccess && !platformPrompts ? projectListEndpoint(query) : null, revision, query.trim() ? 180 : 0);
  const { selection, fragment, query: documentQuery, navigate, search } = useDocumentLocation(routeProject);
  const projectId = session.state === "ready" && project.state === "ready" ? project.data.id : null;
  const permissions = useApiResource(projectId && !projectAccess ? permissionsEndpoint(projectId) : null, revision);
  const promptScope = onCatalog ? promptPath() : projectId ? promptPath(projectId) : null;
  // Keep the open editor mounted while rechecking access after focus or history restoration.
  const canFetchPromptAccess = onCatalog || (session.checkedRevision === revision && project.checkedRevision === revision);
  const promptAccess = useApiResource(promptScope ? promptPermissions(promptScope) : null, revision, 0, canFetchPromptAccess);
  const accessibleProjectId = projectAccess || projectPrompts || projectSkills ? null : projectId;
  const documents = useProjectDocuments(accessibleProjectId, documentQuery ? null : selection, revision);
  const commentAddress = accessibleProjectId && documents.content && documents.publication === "published"
    ? { projectId: accessibleProjectId, key: documents.content.key }
    : null;
  const comments = useApiResource(commentAddress ? commentsEndpoint(commentAddress) : null, revision + commentRevision);
  const searchResults = useApiResource(accessibleProjectId && documentQuery ? projectSearchEndpoint(accessibleProjectId, documentQuery) : null,
    revision);
  const current = onCatalog ? projects : project;
  const signedOut = (session.state === "error" && session.status === 401) ||
    (current.state === "error" && current.status === 401) || documents.unauthorized ||
    (searchResults.state === "error" && searchResults.status === 401) || (comments.state === "error" && comments.status === 401) ||
    ((platformPrompts || projectPrompts) && promptAccess.state === "error" && promptAccess.status === 401);
  const signedIn = !signedOut && session.state === "ready";
  const projectName = signedIn && project.state === "ready" ? project.data.name : null;

  useEffect(() => {
    let frame = 0;
    function revalidate() {
      if (frame || document.visibilityState === "hidden") return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setRevision((value) => value + 1);
      });
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) revalidate();
    }

    window.addEventListener("focus", revalidate);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", revalidate);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("focus", revalidate);
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", revalidate);
    };
  }, []);

  useEffect(() => {
    const title = platformPrompts ? "Промпты платформы" : projectPrompts ? "Промпты проекта" :
      projectSkills ? "Скиллы проекта" : platformAccess || projectAccess ? "Права доступа" : projectName ?? "Проекты";
    document.title = `${title} — Память проектов`;
  }, [projectName]);

  useEffect(() => {
    if (!onCatalog) return;
    const restoreQuery = () => setQuery(readCatalogQuery());
    window.addEventListener("popstate", restoreQuery);
    return () => window.removeEventListener("popstate", restoreQuery);
  }, []);

  function changeQuery(value: string) {
    setQuery(value);
    updateCatalogUrl(value);
  }

  async function signOut() {
    setLogoutState("pending");
    try {
      await logout();
      location.replace(catalogHref);
    } catch {
      setLogoutState("error");
    }
  }

  const retry = () => setRevision((value) => value + 1);
  const backToCatalog = <a href={catalogHref}>К списку проектов</a>;
  const retryButton = <button type="button" className="open-catalog" onClick={retry}>Повторить</button>;
  let page: ReactNode;

  if (!validRoute || (signedIn && project.state === "error" && project.status === 404)) {
    page = <PageState title="Страница не найдена">{backToCatalog}</PageState>;
  } else if (signedOut) {
    let returnTo = catalogHref;
    if (platformAccess || projectAccess || platformPrompts || projectPrompts || projectSkills) returnTo = address;
    else if (routeProject) {
      if (documentQuery && !documentQuery.includes("\0")) returnTo = projectSearchHref(routeProject, documentQuery);
      else if (selection?.key) returnTo = documentHref(routeProject, selection.key, selection.revisionId, fragment);
      else returnTo = projectHref(routeProject);
    }
    const loginHref = `/auth/login?${new URLSearchParams({ returnTo })}`;
    page = <PageState title="Вход в Память проектов">
      <p>Войдите, чтобы открыть доступные вам проекты.</p>
      <a className="button primary" href={loginHref}>Войти</a>
    </PageState>;
  } else if (session.state === "loading") {
    page = <PageState title="Проекты" pending><p role="status">Проверяем вход…</p></PageState>;
  } else if (session.state === "error") {
    page = <PageState title="Проекты"><p role="alert">Не удалось проверить вход.</p>{retryButton}</PageState>;
  } else if (platformAccess) {
    page = session.data.platformAdmin ? <PlatformAccessSettings revision={revision} onRefresh={retry} /> :
      <PageState title="Права доступа"><p role="alert">У вас нет права управлять назначениями платформы.</p>{backToCatalog}</PageState>;
  } else if (platformPrompts) {
    page = <PromptSettingsPage permissions={promptAccess} revision={revision} onRefresh={retry} />;
  } else if (onCatalog) {
    page = <ProjectCatalogPage projects={projects} query={query} onQueryChange={changeQuery} onRetry={retry} />;
  } else if (project.state === "loading") {
    page = <PageState title="Проект" pending><p role="status">Загрузка проекта…</p></PageState>;
  } else if (project.state === "error") {
    page = <PageState title="Проект"><p role="alert">Не удалось загрузить проект.</p>{retryButton}{backToCatalog}</PageState>;
  } else if (projectAccess) {
    page = <ProjectAccessSettings id={project.data.id} name={project.data.name} revision={revision} onRefresh={retry} />;
  } else if (projectPrompts) {
    page = <PromptSettingsPage project={project.data} permissions={promptAccess} revision={revision} onRefresh={retry} />;
  } else if (projectSkills) {
    page = <Suspense fallback={<PageState title="Скиллы проекта" pending><p role="status">Загружаем каталог…</p></PageState>}>
      <SkillCatalogPage id={project.data.id} name={project.data.name} revision={revision} onRefresh={retry} />
    </Suspense>;
  } else {
    page = <ProjectPage project={project.data} documents={documents} fragment={fragment}
      comments={comments} userId={session.data.userId} onCommentsChanged={() => setCommentRevision((value) => value + 1)}
      query={documentQuery} search={searchResults} onSearch={search} onNavigate={navigate} onRetry={retry} revision={revision} />;
  }

  return (
    <>
      <a className="skip" href="#main-content">К содержимому</a>
      <header className="masthead">
        <a className="brand" href={catalogHref}><Icon name="layers" size={34} /><span>Память проектов</span></a>
        {signedIn ? (
          <nav className="masthead-links" aria-label="Разделы интерфейса">
            {routeProject && projectName ? (
              <a className="open-catalog" href={catalogHref}>Проекты</a>
            ) : null}
            {onCatalog && !platformAccess && session.data.platformAdmin ? (
              <a className="open-catalog" href={platformAccessHref}>Права доступа</a>
            ) : null}
            {projectId && permissions.state === "ready" && permissions.data.canManageMembers ? (
              <a className="open-catalog" href={projectAccessHref(projectId)}>Права доступа</a>
            ) : null}
            {projectId && !projectSkills ? <a className="open-catalog" href={projectSkillsHref(projectId)}>Скиллы</a> : null}
            {!(platformPrompts || projectPrompts) && promptAccess.state === "ready" && promptAccess.data.canPrepare && (onCatalog || projectId) ? (
              <a className="open-catalog" href={projectId ? projectPromptsHref(projectId) : platformPromptsHref}>
                {projectId ? "Промпты проекта" : "Промпты платформы"}
              </a>
            ) : null}
            <details className="account-id">
              <summary>Аккаунт</summary>
              <div>ID пользователя <code>{session.data.userId}</code></div>
            </details>
            <button type="button" className="logout" onClick={signOut} disabled={logoutState === "pending"}>
              {logoutState === "pending" ? "Выходим…" : "Выйти"}
            </button>
          </nav>
        ) : null}
      </header>
      {logoutState === "error" ? <p className="logout-error" role="alert">Не удалось выйти. Попробуйте ещё раз.</p> : null}
      {page}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
