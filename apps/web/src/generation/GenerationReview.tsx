import { useState } from "react";
import { useApiResource } from "../api";
import type { DocumentRevision } from "../documents/api";
import { documentHref } from "../documents/navigation";
import { applicationVersion, promptPath } from "../prompts/api";
import { isGenerationProvenance, publishGenerated } from "./api";
import type { SectionPrompts } from "./api";

function PromptVersion({ projectId, label, reference, canRead }: {
  projectId: string; label: string; reference: SectionPrompts["system"]; canRead: boolean;
}) {
  const [open, setOpen] = useState(false);
  const version = useApiResource(open && canRead ?
    applicationVersion(promptPath(projectId), reference.promptId, reference.versionId) : null, 0);
  return canRead ? (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{label} · <code>{reference.versionId.slice(0, 8)}</code></summary>
      {open && version.state === "loading" ? <p role="status">Загрузка версии…</p> : null}
      {version.state === "error" ? <p>Текст этой версии недоступен.</p> : null}
      {version.state === "ready" ? (
        <><p>Версия {version.data.number} · <code>{reference.versionId}</code></p><pre>{version.data.text}</pre></>
      ) : null}
    </details>
  ) : <p>{label} · <code>{reference.versionId}</code></p>;
}

export function GenerationReview({ projectId, revision, proposed, canPublish }: {
  projectId: string; revision: DocumentRevision; proposed: boolean; canPublish: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [published, setPublished] = useState<string>();
  const provenance = revision.generationProvenance?.filter(isGenerationProvenance) ?? [];
  const proposal = provenance.find((entry) => entry.baseRevisionId === revision.previousRevisionId);
  if (!provenance.length) return null;

  async function publish() {
    if (!proposal || !proposed || !canPublish) return;
    setPending(true);
    setError("");
    try {
      const { status, revisionId } = await publishGenerated(projectId, proposal.runId, proposal.baseRevisionId);
      if (revisionId) setPublished(revisionId);
      else setError(status === 409 ? "Текущая редакция или целевой раздел изменились. Это предложение осталось в истории." :
        status === 401 || status === 403 ? "У вас нет права публиковать это предложение." : "Не удалось опубликовать предложение.");
    } catch {
      setError("Не удалось связаться с сервером.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="generation-review">
      <details className="revision-history">
        <summary>Происхождение генерации</summary>
        <ul>
          {provenance.map((entry) => (
            <li key={entry.runId}>
              <a href={documentHref(projectId, revision.key, revision.id, entry.headingId)}>§ {entry.headingId}</a>
              <p>Профиль <code>{entry.profileVersion}</code> · Запуск <code>{entry.runId}</code></p>
              <p><a href={documentHref(projectId, revision.key, entry.baseRevisionId)}>Базовая редакция · {entry.baseRevisionId.slice(0, 8)}</a></p>
              <PromptVersion projectId={projectId} label="Системный промпт" reference={entry.system} canRead={canPublish} />
              {entry.user ? <PromptVersion projectId={projectId} label="Пользовательский промпт" reference={entry.user} canRead={canPublish} /> : null}
              {entry.sources.length ? (
                <ul aria-label="Источники генерации">
                  {entry.sources.map((source) => <li key={source.key}>
                    <a href={documentHref(projectId, source.key, source.revisionId)}>{source.key} · {source.revisionId.slice(0, 8)}</a>
                  </li>)}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      </details>
      {published ? <p role="status">Редакция опубликована. <a href={documentHref(projectId, revision.key, published)}>Открыть редакцию</a></p> : null}
      {proposed && canPublish && proposal && !published ?
        <button type="button" className="button primary" disabled={pending} onClick={() => void publish()}>
          Опубликовать предложение
        </button> : null}
      {pending ? <p role="status">Публикуем предложение…</p> : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
