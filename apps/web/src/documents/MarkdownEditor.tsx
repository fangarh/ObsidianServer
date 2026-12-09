import { useState } from "react";
import type { FormEvent, MouseEventHandler } from "react";
import { saveMarkdownProposal } from "./api";
import type { DocumentRevision } from "./api";
import { documentHref } from "./navigation";

export function MarkdownEditor({ projectId, current, userId, onNavigate, onRefresh }: {
  projectId: string;
  current: DocumentRevision;
  userId: string;
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
  onRefresh: () => void;
}) {
  const [draft, setDraft] = useState<{ base: DocumentRevision; markdown: string }>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [proposal, setProposal] = useState<{ id: string; markdown: string; baseId: string }>();
  const { base, markdown } = draft ?? { base: current, markdown: current.markdown };
  const stale = current.id !== base.id;
  const saved = proposal?.markdown === markdown && proposal.baseId === base.id;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setFailure(undefined);
    try {
      const { status, revisionId } = await saveMarkdownProposal(projectId, base, markdown, userId);
      if (revisionId) {
        setProposal({ id: revisionId, markdown, baseId: base.id });
        onRefresh();
      } else if (status === 409) {
        setFailure("Текущая редакция изменилась. Сверьте черновик с опубликованным текстом.");
        onRefresh();
      } else if (status === 401 || status === 403 || status === 404) {
        setFailure("Не удалось сохранить предложение. Проверьте доступ к документу.");
      } else if (status === 413) {
        setFailure("Текст превышает допустимый размер.");
      } else {
        setFailure("Не удалось сохранить предложение.");
      }
    } catch {
      setFailure("Не удалось связаться с сервером.");
    } finally {
      setPending(false);
    }
  }

  return (
    <details className="revision-history markdown-editor">
      <summary>Редактировать Markdown</summary>
      <form onSubmit={submit}>
        <label>Текст Markdown
          <textarea value={markdown} onChange={(event) => setDraft({ base, markdown: event.target.value })} rows={12} spellCheck={false} />
        </label>
        {stale ? (
          <div className="section-actions">
            {!failure ? <p role="status">Текущая редакция изменилась. Сверьте черновик с опубликованным текстом.</p> : null}
            <button type="button" className="button" onClick={() => { setDraft({ base: current, markdown }); setFailure(undefined); }} disabled={pending}>
              Продолжить с текущей редакцией
            </button>
          </div>
        ) : null}
        <button className="button" disabled={pending || stale || saved || markdown === base.markdown}>Сохранить предложение</button>
        {failure ? <p role="alert">{failure}</p> : null}
        {proposal ? (
          <p role="status"><a href={documentHref(projectId, base.key, proposal.id)} onClick={onNavigate}>Открыть сохранённое предложение</a></p>
        ) : null}
      </form>
    </details>
  );
}
