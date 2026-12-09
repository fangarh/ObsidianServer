import type { ProjectSummary, Resource } from "../api";
import { Icon } from "../Icon";
import { projectHref } from "../navigation";

export function ProjectMonogram({ name }: { name: string }) {
  const letter = Array.from(name.trim())[0]?.toLocaleUpperCase("ru") ?? "";
  const color = letter === "П" ? "blue" : letter === "Ш" ? "violet" : "";
  return <span className={`monogram ${color}`} aria-hidden="true">{letter}</span>;
}

export function ProjectStatus({ status }: { status: string }) {
  const active = status === "active" || status === "В работе";
  const label = active ? "В работе" : status === "example" ? "Пример" : status;
  return (
    <span className="project-status">
      <i className={`status-dot${active ? "" : " muted-dot"}`} aria-hidden="true" />
      {label}
    </span>
  );
}

type Props = {
  projects: Resource<ProjectSummary[]>;
  searched: boolean;
  onRetry: () => void;
};

export function ProjectList({ projects, searched, onRetry }: Props) {
  return (
    <section className="panel directory" aria-labelledby="directory-title">
      <h2 className="visually-hidden" id="directory-title">Доступные проекты</h2>
      <div className="directory-labels" aria-hidden="true"><span>Проект</span><span>Статус</span></div>
      <div className="visually-hidden" role="status">
        {projects.state === "ready" && projects.data.length > 0 ? `Проектов найдено — ${projects.data.length}` : ""}
      </div>
      {projects.state === "loading" ? (
        <p className="empty" role="status">Загрузка проектов…</p>
      ) : projects.state === "error" ? (
        <div className="empty">
          <p role="alert">Не удалось загрузить проекты.</p>
          <button type="button" className="open-catalog" onClick={onRetry}>Повторить</button>
        </div>
      ) : projects.data.length === 0 ? (
        <p className="empty" role="status">{searched ? "По этому названию ничего не найдено." : "Доступных проектов пока нет."}</p>
      ) : (
        <ul className="project-list" role="list">
          {projects.data.map((project) => (
            <li key={project.id}>
              <a className="project-row" href={projectHref(project.id)}>
                <span className="project-label">
                  <ProjectMonogram name={project.name} />
                  <span><strong>{project.name}</strong><small>{project.description}</small></span>
                </span>
                <ProjectStatus status={project.status} />
                <Icon name="chevron" />
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
