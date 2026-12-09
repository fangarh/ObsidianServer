import { useState } from "react";
import type { FormEvent, MouseEventHandler } from "react";
import { documentTitle } from "../documents/api";
import { documentHref } from "../documents/navigation";
import type { ProjectDocuments } from "../documents/useProjectDocuments";
import { SectionGenerationSettings } from "../generation/SectionGenerationSettings";
import { sectionChanges } from "./sectionsApi";

export function SectionSettings({ projectId, documents, onRefresh, onNavigate, revision }: {
  projectId: string;
  documents: ProjectDocuments;
  onRefresh: () => void;
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
  revision: number;
}) {
  const { list, sections, activeSections } = documents;
  const [documentKey, setDocumentKey] = useState("");
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<{ message: string; error: boolean }>();
  const published = list.state === "ready" ? list.data : [];
  const selected = published.find(({ key }) => key === documentKey);
  const archived = sections.state === "ready" ? sections.data.sections.filter((section) => section.archived) : [];
  const binding = sections.state === "ready"
    ? sections.data.sections.find(({ documentKeys }) => documentKeys.includes(documentKey))
    : undefined;

  async function change(operation: () => Promise<Response>, message: string, onSuccess?: () => void) {
    setPending(true);
    setFeedback(undefined);
    try {
      const response = await operation();
      if (response.ok) {
        setFeedback({ message, error: false });
        onSuccess?.();
      } else {
        setFeedback({
          message: response.status === 409 ? "Список разделов изменился. Повторите действие." :
            response.status === 403 ? "У вас нет права управлять разделами." : "Не удалось сохранить изменение.",
          error: true,
        });
      }
      onRefresh();
    } catch {
      setFeedback({ message: "Не удалось связаться с сервером.", error: true });
    } finally {
      setPending(false);
    }
  }

  function submitTitle(event: FormEvent<HTMLFormElement>, key?: string) {
    event.preventDefault();
    const form = event.currentTarget;
    const title = String(new FormData(form).get("title") ?? "").trim();
    if (!title) return;
    if (key) void change(() => sectionChanges.rename(projectId, key, title), "Название сохранено.");
    else void change(() => sectionChanges.create(projectId, title), "Раздел добавлен.", () => form.reset());
  }

  function move(index: number, offset: number) {
    const keys = activeSections.map(({ key }) => key);
    const next = index + offset;
    [keys[index], keys[next]] = [keys[next], keys[index]];
    void change(() => sectionChanges.order(projectId, keys), "Порядок разделов сохранён.");
  }

  function bind(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    const sectionKey = new FormData(event.currentTarget).get("sectionKey");
    if (typeof sectionKey !== "string") return;
    void change(() => sectionChanges.bind(projectId, selected.key, sectionKey || null), "Привязка сохранена.");
  }

  return (
    <details className="revision-history section-settings">
      <summary>Управление разделами</summary>
      <form className="access-form" onSubmit={(event) => submitTitle(event)}>
        <label>Новый раздел<input name="title" required maxLength={120} /></label>
        <button className="button" disabled={pending}>Добавить</button>
      </form>
      {activeSections.map((section, index) => (
        <div className="section-setting-row" key={section.key} role="group" aria-label={section.title}>
          <form className="access-form" onSubmit={(event) => submitTitle(event, section.key)} key={section.title}>
            <label>Название раздела<input name="title" required maxLength={120} defaultValue={section.title} /></label>
            <button className="button" disabled={pending}>Сохранить название</button>
          </form>
          <div className="section-actions">
            <button type="button" className="button" disabled={pending || index === 0} onClick={() => move(index, -1)}>Выше</button>
            <button type="button" className="button" disabled={pending || index === activeSections.length - 1}
              onClick={() => move(index, 1)}>Ниже</button>
            <button type="button" className="button" disabled={pending}
              onClick={() => void change(() => sectionChanges.archive(projectId, section.key), "Раздел перемещён в архив.")}>
              Архивировать
            </button>
          </div>
        </div>
      ))}
      {archived.length ? (
        <details>
          <summary>Архив разделов</summary>
          <ul>{archived.map(({ key, title }) => <li key={key}>{title}</li>)}</ul>
        </details>
      ) : null}
      {published.length ? (
        <form className="access-form section-binding" onSubmit={bind}>
          <div className="access-control">
            <label htmlFor="section-binding-document">Документ</label>
            <select id="section-binding-document" value={selected?.key ?? ""} onChange={(event) => setDocumentKey(event.target.value)} required>
              <option value="" disabled>Выберите документ</option>
              {published.map((item) => <option value={item.key} key={item.key}>{documentTitle(item)}</option>)}
            </select>
          </div>
          {selected ? (
            <>
              <div className="access-control">
                <label htmlFor="section-binding-target">Раздел</label>
                <select name="sectionKey" id="section-binding-target" key={`${selected.key}:${binding?.key ?? ""}:${binding?.archived ?? false}`}
                  defaultValue={binding?.key ?? ""}>
                  <option value="">Без раздела</option>
                  {binding?.archived ? <option value={binding.key} disabled>{binding.title} (архив)</option> : null}
                  {activeSections.map(({ key, title }) => <option value={key} key={key}>{title}</option>)}
                </select>
              </div>
              <button className="button" disabled={pending}>Сохранить привязку</button>
              <a href={documentHref(projectId, selected.key)} onClick={onNavigate}>Открыть документ</a>
            </>
          ) : null}
        </form>
      ) : null}
      {feedback ? <p role={feedback.error ? "alert" : "status"}>{feedback.message}</p> : null}
      <SectionGenerationSettings projectId={projectId} revision={revision} />
    </details>
  );
}
