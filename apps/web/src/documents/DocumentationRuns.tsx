import { useEffect, useState } from "react";
import type { MouseEventHandler } from "react";
import { useApiResource } from "../api";
import { documentationRunsEndpoint, resumeDocumentationRun, runStatusLabels } from "../projects/documentationRunsApi";
import { documentTitle } from "./api";
import { documentHref } from "./navigation";

export function DocumentationRuns({ projectId, revision, onNavigate }: {
  projectId: string;
  revision: number;
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
}) {
  const [open, setOpen] = useState(false);
  const [refreshes, setRefreshes] = useState(0);
  const [resumingId, setResumingId] = useState<string>();
  const [resumeErrorId, setResumeErrorId] = useState<string>();
  const requestRevision = revision + refreshes;
  const result = useApiResource(open ? documentationRunsEndpoint(projectId) : null, requestRevision);
  const runs = result.state === "ready" ? result.data.runs : [];
  const pending = result.checkedRevision !== requestRevision;
  const active = runs.some(({ status }) => status === "queued" || status === "running");

  useEffect(() => {
    if (!open || pending || !active) return;
    const timer = window.setTimeout(() => setRefreshes((value) => value + 1), 5_000);
    return () => window.clearTimeout(timer);
  }, [open, pending, active]);

  const unavailable = result.state === "error" && result.status === 404;
  const denied = result.state === "error" && (result.status === 401 || result.status === 403);

  async function resumeRun(id: string) {
    setResumingId(id);
    setResumeErrorId(undefined);
    try {
      await resumeDocumentationRun(projectId, id);
      setRefreshes((value) => value + 1);
    } catch {
      setResumeErrorId(id);
    } finally {
      setResumingId(undefined);
    }
  }

  return (
    <details className="revision-history" onToggle={(event) => {
      setOpen(event.currentTarget.open);
      if (event.currentTarget.open) setRefreshes((value) => value + 1);
    }}>
      <summary>Запуски документации</summary>
      {open && result.state === "loading" ? <p role="status">Загрузка запусков…</p> : null}
      {unavailable ? <p>Генерация из CI недоступна для этого проекта.</p> : null}
      {denied ? <p>У вас нет доступа к запускам документации.</p> : null}
      {result.state === "error" && !unavailable && !denied ? <p role="alert">Не удалось загрузить запуски.</p> : null}
      {result.state === "ready" && runs.length === 0 ? <p>Запусков пока нет.</p> : null}
      {runs.length ? (
        <ul aria-label="Последние запуски документации">
          {runs.map(({ id, documentKey, commitSha, status, progress, canResume, proposalRevisionId, reason }) => (
            <li key={id}>
              <strong>{documentTitle({ key: documentKey, kind: "documentation" })}</strong>
              <p>{runStatusLabels[status]} · Коммит <code title={commitSha}>{commitSha.slice(0, 8)}</code></p>
              {progress ? <p>Выполнено {progress.completed}/{progress.total}</p> : null}
              {reason ? <p>Причина · <code>{reason}</code></p> : null}
              {canResume ? (
                <>
                  <p><button className="open-catalog" type="button" disabled={pending || resumingId !== undefined}
                    onClick={() => void resumeRun(id)}>{resumingId === id ? "Возобновление…" : "Продолжить"}</button></p>
                  {resumeErrorId === id ? <p role="alert">Не удалось продолжить запуск.</p> : null}
                </>
              ) : null}
              {proposalRevisionId ? (
                <a href={documentHref(projectId, documentKey, proposalRevisionId)} onClick={onNavigate} title={proposalRevisionId}>
                  Открыть предложение · <code>{proposalRevisionId.slice(0, 8)}</code>
                </a>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {!unavailable && !denied ? (
        <p><button className="open-catalog" type="button" disabled={pending}
          onClick={() => setRefreshes((value) => value + 1)}>Обновить запуски</button></p>
      ) : null}
    </details>
  );
}
