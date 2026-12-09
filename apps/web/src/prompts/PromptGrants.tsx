import type { FormEvent } from "react";
import { assignmentsEndpoint } from "../access/api";
import { useApiResource } from "../api";
import { preparerList, versionAssignments } from "./api";
import { PromptLoadError, usePromptChange } from "./PromptFeedback";

export const promptDate = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "short" });

type PanelProps = { path: string; revision: number; onRefresh: () => void };

export function PromptPreparers({ path, revision, onRefresh }: PanelProps) {
  const preparers = useApiResource(preparerList(path), revision);
  const { pending, submit, feedback } = usePromptChange(onRefresh);
  const url = (userId: string) => `${path}/preparers/${encodeURIComponent(userId)}`;

  async function grant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const userId = String(new FormData(form).get("userId"));
    if (await submit({ url: url(userId), method: "PUT" }, "Право на подготовку выдано.")) form.reset();
  }

  return (
    <section className="panel access-panel" aria-labelledby="preparers-title">
      <h2 id="preparers-title">Подготовка пользовательских промптов</h2>
      <form className="access-form" onSubmit={grant}>
        <label>ID пользователя
          <input name="userId" required autoComplete="off" spellCheck={false} maxLength={36}
            pattern="[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}" />
        </label>
        <button type="submit" className="open-catalog" disabled={pending}>Выдать право</button>
      </form>
      {feedback}
      {preparers.state === "loading" ? <p role="status">Загрузка прав…</p> : null}
      {preparers.state === "error" ? <PromptLoadError status={preparers.status} onRefresh={onRefresh} /> : null}
      {preparers.state === "ready" && preparers.data.length ? (
        <ul className="access-list">
          {preparers.data.map(({ userId }) => (
            <li key={userId} className="prompt-grant-row">
              <code>{userId}</code>
              <button type="button" className="open-catalog" disabled={pending} aria-label={`Отозвать право у ${userId}`}
                onClick={() => void submit({ url: url(userId), method: "DELETE" }, "Право на подготовку отозвано.")}>Отозвать</button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function VersionAssignments({ path, promptId, versionId, revision, onRefresh }: PanelProps & { promptId: string; versionId: string }) {
  const endpoint = versionAssignments(path, promptId, versionId);
  const assignments = useApiResource(endpoint, revision);
  const projects = useApiResource(assignmentsEndpoint, revision);
  const { pending, submit, feedback } = usePromptChange(onRefresh);
  const history = assignments.state === "ready" ? assignments.data : [];
  const active = new Set(history.filter(({ revokedAt }) => revokedAt === null).map(({ projectId }) => projectId));
  const candidates = projects.state === "ready" ? projects.data.filter(({ projectId }) => !active.has(projectId)) : [];

  async function grant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const projectId = String(new FormData(form).get("projectId") ?? "");
    if (projectId && await submit({ url: `${endpoint.url}/${projectId}`, method: "PUT" }, "Эта версия назначена проекту.")) form.reset();
  }

  return (
    <section className="prompt-nested" aria-labelledby="assignment-title">
      <h3 id="assignment-title">Доступ проектов к этой версии</h3>
      {assignments.state === "loading" || projects.state === "loading" ? <p role="status">Загрузка назначений…</p> : null}
      {assignments.state === "error" ? <PromptLoadError status={assignments.status} onRefresh={onRefresh} /> : null}
      {projects.state === "error" ? <PromptLoadError status={projects.status} onRefresh={onRefresh} /> : null}
      {assignments.state === "ready" && candidates.length ? (
        <form className="access-form" onSubmit={grant}>
          <div className="access-control">
            <label htmlFor="prompt-assignment-project">Проект</label>
            <select id="prompt-assignment-project" name="projectId" required defaultValue="">
              <option value="" disabled>Выберите проект</option>
              {candidates.map(({ projectId, projectName }) => <option value={projectId} key={projectId}>{projectName}</option>)}
            </select>
          </div>
          <button type="submit" className="open-catalog" disabled={pending}>Назначить версию</button>
        </form>
      ) : null}
      {feedback}
      {history.length ? (
        <ul className="access-list">
          {history.map(({ id, projectId, projectName, grantedAt, revokedAt }) => (
            <li key={id} className="prompt-grant-row">
              <div><strong>{projectName}</strong>
                <time dateTime={revokedAt ?? grantedAt}>{revokedAt ? "Отозвана" : "Назначена"} {promptDate.format(new Date(revokedAt ?? grantedAt))}</time>
              </div>
              {revokedAt === null ? (
                <button type="button" className="open-catalog" disabled={pending} aria-label={`Отозвать назначение для ${projectName}`}
                  onClick={() => void submit({ url: `${endpoint.url}/${projectId}`, method: "DELETE" }, "Назначение версии отозвано.")}>Отозвать</button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
