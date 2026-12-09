import { useEffect, useRef, useState } from "react";
import type { MouseEventHandler, Ref } from "react";
import type { Resource } from "../api";
import type { HistoryEntry } from "../documents/api";
import { DocumentLoadError } from "../documents/DocumentReader";
import { documentHref } from "../documents/navigation";
import { Icon } from "../Icon";
import { changeComment, laterPublishedRevisions, readComment } from "./api";
import type { CommentList, DocumentComment } from "./api";

const date = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "short" });
const shortId = (id: string) => id.slice(0, 8);

type CardProps = {
  comment: DocumentComment;
  canResolve: boolean;
  userId: string;
  revisions: HistoryEntry[];
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
  onChanged: () => void;
  onRetry: () => void;
};

function displayUser(id: string, userId: string) {
  return id === userId ? "Вы" : `Пользователь ${shortId(id)}`;
}

function CommentCard({ comment, canResolve, userId, revisions, onNavigate, onChanged, onRetry }: CardProps) {
  const [updated, setUpdated] = useState<DocumentComment>();
  const [choosing, setChoosing] = useState(false);
  const [correction, setCorrection] = useState("");
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState(false);
  const saving = useRef(false);
  const notice = useRef<HTMLParagraphElement>(null);
  const item = updated && updated.version > comment.version ? updated : comment;
  const { projectId, key, revisionId, section } = item.anchor;
  const candidates = canResolve && item.status === "open" ? laterPublishedRevisions(revisions, revisionId) : [];

  useEffect(() => {
    if (feedback && document.activeElement === document.body) notice.current?.focus();
  }, [feedback]);

  async function mutate(target?: string) {
    if (saving.current || !canResolve) return;
    saving.current = true;
    setPending(true);
    setFeedback("");
    setError(false);
    const response = await changeComment(item, target);

    if (response.ok) {
      setUpdated(response.comment);
      setChoosing(false);
      setFeedback(target ? "Замечание закрыто." : "Замечание переоткрыто.");
      onChanged();
    } else if (response.status === 409) {
      const current = await readComment(item);
      if (current.ok) setUpdated(current.comment);
      setFeedback(current.ok ? "Замечание уже изменилось. Проверьте текущий статус и повторите действие." :
        "Замечание уже изменилось. Обновите список, чтобы проверить текущий статус.");
      setError(true);
      onRetry();
    } else {
      const messages: Record<number, string> = {
        401: "Сессия истекла. Войдите снова.",
        403: "У вас нет права изменить статус замечания.",
        404: "Замечание или проект недоступны.",
        422: "Выберите более позднюю опубликованную редакцию этого документа.",
      };
      setFeedback(messages[response.status] ?? "Не удалось подтвердить изменение. Обновите список перед повтором.");
      setError(true);
      onRetry();
    }
    saving.current = false;
    setPending(false);
  }

  const correctionLink = (id: string) => <a href={documentHref(projectId, key, id)} onClick={onNavigate} title={id}>
    К исправлению · <code>{shortId(id)}</code>
  </a>;

  return (
    <article className="comment-card">
      <header className="comment-byline">
        <strong>{item.status === "open" ? "Открыто" : "Закрыто"}</strong>
        <span title={item.authorUserId}>{displayUser(item.authorUserId, userId)}</span>
        <time dateTime={item.createdAt}>{date.format(new Date(item.createdAt))}</time>
      </header>
      <p className="comment-body">{item.body}</p>
      {section ? <blockquote>{section.quote}</blockquote> : null}
      <div className="comment-links">
        <a href={documentHref(projectId, key, revisionId, section?.id)} onClick={onNavigate} title={revisionId}>
          {section ? "К исходному разделу" : "К исходной редакции"} · <code>{shortId(revisionId)}</code>
        </a>
        {item.status === "resolved" ? correctionLink(item.resolvedInRevisionId) : null}
      </div>
      {item.history.length ? (
        <details>
          <summary>История замечания</summary>
          <ol className="comment-history">
            {item.history.map((entry) => (
              <li key={entry.version}>
                <strong>{entry.action === "resolved" ? "Закрыто" : "Переоткрыто"}</strong>
                {" · "}<span title={entry.actorUserId}>{displayUser(entry.actorUserId, userId)}</span>
                <time dateTime={entry.createdAt}>{date.format(new Date(entry.createdAt))}</time>
                {entry.action === "resolved" ? correctionLink(entry.resolvedInRevisionId) : null}
              </li>
            ))}
          </ol>
        </details>
      ) : null}
      {canResolve && item.status === "open" && (choosing ? (
        <form className="comment-form" onSubmit={(event) => {
          event.preventDefault();
          if (candidates.some(({ id }) => id === correction)) void mutate(correction);
        }}>
          <label>Опубликованное исправление
            <select autoFocus required value={correction} disabled={pending || !candidates.length}
              onChange={(event) => setCorrection(event.target.value)}>
              <option value="">Выберите редакцию</option>
              {candidates.map(({ id, createdAt }) => (
                <option key={id} value={id}>{shortId(id)}{createdAt ? ` · ${date.format(new Date(createdAt))}` : ""}</option>
              ))}
            </select>
          </label>
          <div className="comment-actions">
            <button type="submit" className="open-catalog" disabled={pending || !candidates.some(({ id }) => id === correction)}>
              {pending ? "Закрываем…" : "Закрыть замечание"}
            </button>
            <button type="button" className="open-catalog" disabled={pending} onClick={() => setChoosing(false)}>Отмена</button>
          </div>
        </form>
      ) : candidates.length ? (
        <button type="button" className="open-catalog" onClick={() => setChoosing(true)}>Закрыть с исправлением</button>
      ) : <p className="comment-hint">Для закрытия нужна более поздняя опубликованная редакция.</p>)}
      {canResolve && item.status === "resolved" ? (
        <button type="button" className="open-catalog" disabled={pending} onClick={() => void mutate()}>
          {pending ? "Переоткрываем…" : "Переоткрыть"}
        </button>
      ) : null}
      {feedback ? <p ref={notice} tabIndex={-1} role={error ? "alert" : "status"}>{feedback}</p> : null}
    </article>
  );
}

export function CommentPanel({ heading, comments, publication, waitingForHistory, userId, revisions, created, onOpen, onCapture, onNavigate, onChanged, onRetry }: {
  heading: Ref<HTMLHeadingElement>;
  comments: Resource<CommentList>;
  publication: "published" | "proposed" | undefined;
  waitingForHistory: boolean;
  userId: string;
  revisions: HistoryEntry[];
  created: boolean;
  onOpen: MouseEventHandler<HTMLButtonElement>;
  onCapture: () => void;
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
  onChanged: () => void;
  onRetry: () => void;
}) {
  return (
    <section className="comment-panel" aria-labelledby="comments-title">
      <h2 id="comments-title" ref={heading} tabIndex={-1}>Замечания</h2>
      {publication === "published" ? (
        <>
          {comments.state === "loading" ? <p role="status">Загрузка замечаний…</p> : null}
          {comments.state === "error" ? <DocumentLoadError onRetry={onRetry}>
            {comments.status === 404 ? "Замечания недоступны." : "Не удалось загрузить замечания."}
          </DocumentLoadError> : null}
          {comments.state === "ready" ? (
            <>
              {comments.data.permissions.canCreate ? (
                <button type="button" className="open-catalog comment-launch" onPointerDown={onCapture} onClick={onOpen}>
                  <Icon name="comment" size={17} />Оставить замечание
                </button>
              ) : null}
              {created ? <p role="status">Замечание сохранено.</p> : null}
              {comments.data.comments.length ? (
                <ul className="comment-list">
                  {comments.data.comments.map((comment) => <li key={comment.id}>
                    <CommentCard comment={comment} canResolve={comments.data.permissions.canResolve} userId={userId} revisions={revisions}
                      onNavigate={onNavigate} onChanged={onChanged} onRetry={onRetry} />
                  </li>)}
                </ul>
              ) : <p>Пока замечаний нет.</p>}
            </>
          ) : null}
        </>
      ) : waitingForHistory ? <p role="status">Проверяем редакцию…</p> : (
        <p>{publication === "proposed" ? "Замечания доступны для опубликованных редакций." :
          "Не удалось подтвердить публикацию редакции."}</p>
      )}
    </section>
  );
}
