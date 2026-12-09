import { useEffect, useId, useRef, useState } from "react";
import type { DocumentHeading } from "../documents/api";
import { createComment, maxCommentLength, maxQuoteLength } from "./api";
import type { CommentOrigin } from "./api";

export type ComposerContext = CommentOrigin & { title: string; headings: DocumentHeading[]; sectionId: string };

function createError(status: number) {
  if (status === 422) return "Цитата не совпадает с текстом выбранного раздела. Проверьте раздел и цитату.";
  if (status === 403) return "У вас нет права оставить замечание.";
  if (status === 404) return "Редакция или проект недоступны.";
  if (status === 401) return "Сессия истекла. Войдите снова.";
  if (status === 400) return "Проверьте текст замечания и цитату.";
  return "Не удалось подтвердить сохранение. Проверьте список замечаний перед повторной отправкой.";
}

export function CommentComposer({ context, canCreate, isDisplayedRevision, onClose, onCreated, onAccessChanged }: {
  context: ComposerContext;
  canCreate: boolean;
  isDisplayedRevision: boolean;
  onClose: () => void;
  onCreated: () => void;
  onAccessChanged: () => void;
}) {
  const titleId = useId();
  const contextId = useId();
  const quoteHintId = useId();
  const errorId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const message = useRef<HTMLTextAreaElement>(null);
  const saving = useRef(false);
  const [mode, setMode] = useState(context.section ? "section" : "document");
  const [sectionId, setSectionId] = useState(context.section?.id ?? context.sectionId);
  const [quote, setQuote] = useState(context.section?.quote ?? "");
  const [body, setBody] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ text: string; field?: "quote" } | null>(null);
  const needsQuote = mode === "section" && (!sectionId || !quote.trim());
  const canSubmit = canCreate && isDisplayedRevision && !needsQuote;

  useEffect(() => {
    const modal = dialog.current;
    if (modal && !modal.open) modal.showModal();
    message.current?.focus();
  }, []);

  function clearQuoteError() {
    setError((current) => current?.field === "quote" ? null : current);
  }

  function changeSection(id: string) {
    if (id === sectionId) return;
    setSectionId(id);
    setQuote("");
    clearQuoteError();
  }

  async function submit() {
    if (saving.current || !canSubmit) return;
    if (!body.trim()) {
      setError({ text: "Заполните текст замечания." });
      return;
    }
    const section = mode === "section" ? { id: sectionId, quote } : undefined;
    saving.current = true;
    setPending(true);
    setError(null);
    const result = await createComment({ ...context, section }, body);
    saving.current = false;
    setPending(false);
    if (result.ok) {
      onCreated();
      dialog.current?.close();
    } else {
      setError({ text: createError(result.status), field: result.status === 422 ? "quote" : undefined });
      if (result.status === 401 || result.status === 403 || result.status === 404) onAccessChanged();
    }
  }

  return (
    <dialog className="comment-dialog" ref={dialog} aria-labelledby={titleId} aria-describedby={contextId}
      onClose={onClose} onCancel={(event) => { if (pending) event.preventDefault(); }}>
      <form className="comment-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <h2 id={titleId}>Оставить замечание</h2>
        <p id={contextId}>{context.title} · редакция <code title={context.revisionId}>{context.revisionId.slice(0, 8)}</code></p>
        {context.headings.length ? (
          <fieldset disabled={pending}>
            <legend>Область замечания</legend>
            <label><input type="radio" name="comment-scope" value="document" checked={mode === "document"}
              onChange={() => { setMode("document"); clearQuoteError(); }} /> Ко всей редакции</label>
            <label><input type="radio" name="comment-scope" value="section" checked={mode === "section"}
              onChange={() => setMode("section")} /> К разделу и цитате</label>
          </fieldset>
        ) : null}
        {mode === "section" ? (
          <>
            <label>Раздел
              <select value={sectionId} onChange={(event) => changeSection(event.target.value)} required disabled={pending}>
                <option value="">Выберите раздел</option>
                {context.headings.map(({ id, text }) => <option key={id} value={id}>{text || id}</option>)}
              </select>
            </label>
            <label>Цитата из раздела
              <textarea rows={2} maxLength={maxQuoteLength} value={quote} required disabled={pending}
                aria-invalid={error?.field === "quote" || undefined}
                aria-describedby={error?.field === "quote" ? errorId : sectionId && needsQuote ? quoteHintId : undefined}
                onChange={(event) => setQuote(event.target.value)} />
            </label>
            {sectionId && needsQuote ? <p id={quoteHintId} role="status">Введите цитату из выбранного раздела.</p> : null}
          </>
        ) : null}
        <label>Текст замечания
          <textarea ref={message} rows={4} maxLength={maxCommentLength} value={body} required disabled={pending}
            onChange={(event) => setBody(event.target.value)} />
        </label>
        {error ? <p id={errorId} role="alert">{error.text}</p> : null}
        {!isDisplayedRevision ? <p role="status">Вернитесь к редакции черновика, чтобы сохранить замечание.</p> :
          !canCreate && !error ? <p role="status">Сохранение недоступно для этой редакции.</p> : null}
        <div className="comment-actions">
          <button type="submit" className="button primary" disabled={!canSubmit || pending}>{pending ? "Сохраняем…" : "Сохранить замечание"}</button>
          <button type="button" className="open-catalog" disabled={pending} onClick={() => dialog.current?.close()}>Отмена</button>
        </div>
      </form>
    </dialog>
  );
}
