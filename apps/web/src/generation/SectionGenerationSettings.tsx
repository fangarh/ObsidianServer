import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useApiResource } from "../api";
import { documentListEndpoint, documentTitle } from "../documents/api";
import type { PublishedDocument } from "../documents/api";
import { documentHref } from "../documents/navigation";
import { generationSettings, generationStatus, runGeneration, saveGenerationBinding, targetHeadings } from "./api";
import type { RunInput, Section, Version } from "./api";

type Props = { projectId?: string; revision: number };
type Feedback = { message: string; error?: boolean; href?: string };

function failure(status: number) {
  if (status === 409) return "Привязка или редакция изменилась. Сверьте данные и повторите действие.";
  if (status === 401 || status === 403) return "У вас нет права на это действие.";
  if (status === 404) return "Раздел, документ или версия промпта больше недоступны.";
  if (status === 422) return "Проверьте заголовок, источники и профиль анализа.";
  if (status === 503) return "Исполнитель анализа недоступен.";
  return "Не удалось выполнить действие.";
}

const versionLabel = (version: Version) =>
  `Версия ${version.number} · ${version.scope === "platform" ? "платформа" : "проект"} · ${version.title}${version.active ? " (активна)" : ""}`;

function SectionBindingEditor({ projectId, section, versions, documents, profileVersion, revision, refresh }: {
  projectId?: string; section: Section; versions: Version[]; documents: PublishedDocument[];
  profileVersion: string | null; revision: number; refresh: () => void;
}) {
  const { binding, template } = section;
  const [system, setSystem] = useState(binding?.system.versionId ?? "");
  const [user, setUser] = useState(binding?.user?.versionId ?? "");
  const [key, setKey] = useState(binding?.target?.documentKey ?? "");
  const [heading, setHeading] = useState(binding?.target?.headingId ?? "");
  const [sources, setSources] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [retryInput, setRetryInput] = useState<RunInput>();
  const statusRequest = useRef<AbortController | null>(null);
  useEffect(() => () => statusRequest.current?.abort(), []);
  const [feedback, setFeedback] = useState<Feedback>();
  const targets = useApiResource(projectId && section.documentKeys.includes(key) ? targetHeadings(projectId, section.key, key) : null, revision);
  const headings = targets.state === "ready" ? targets.data.headings : [];
  const options = documents.filter((document) => section.documentKeys.includes(document.key));
  const systemVersion = versions.find(({ versionId }) => versionId === system);
  const userVersion = versions.find(({ versionId }) => versionId === user);
  const readyTarget = !projectId || headings.some(({ id }) => id === heading);
  const saved = Boolean(binding && binding.system.versionId === system && (binding.user?.versionId ?? "") === user &&
    (!projectId || (binding.target?.documentKey === key && binding.target.headingId === heading)));
  const canRun = Boolean(projectId && profileVersion && saved && systemVersion && (!user || userVersion) && readyTarget);

  async function save(clear = false) {
    if (!clear && (!systemVersion || (user && !userVersion) || !readyTarget)) return;
    setPending(true);
    setFeedback(undefined);
    try {
      const response = await saveGenerationBinding(projectId, section.key, binding?.id ?? null,
        clear || !systemVersion ? null : {
          system: { promptId: systemVersion.promptId, versionId: systemVersion.versionId },
          user: userVersion ? { promptId: userVersion.promptId, versionId: userVersion.versionId } : null,
          ...(projectId ? { target: { documentKey: key, headingId: heading } } : {}),
        });
      setFeedback(response.ok ? { message: clear ? "Привязка удалена." : "Версии и назначение сохранены." } :
        { message: failure(response.status), error: true });
      if (response.ok && clear) {
        setSystem("");
        setUser("");
        setKey("");
        setHeading("");
      }
      if (response.ok || response.status === 409) refresh();
    } catch {
      setFeedback({ message: "Не удалось связаться с сервером.", error: true });
    } finally {
      setPending(false);
    }
  }

  async function run() {
    let input = retryInput;
    if (!input) {
      if (!canRun || !projectId || !profileVersion || !binding?.target || targets.state !== "ready") return;
      input = {
        runId: crypto.randomUUID(), projectId, sectionKey: section.key, bindingId: binding.id,
        ...binding.target, system: binding.system, user: binding.user, expectedRevisionId: targets.data.revisionId,
        profileVersion, sources: documents.filter((item) => item.key !== key && sources.includes(item.key))
          .map((item) => ({ key: item.key, revisionId: item.currentRevisionId })),
      };
    }
    setPending(true);
    setRetryInput(input);
    setFeedback(undefined);
    const monitor = new AbortController();
    statusRequest.current = monitor;
    try {
      let { run, status } = await runGeneration(input);
      if (run?.status === "running") setFeedback({ message: "Генерация выполняется." });
      while (run?.status === "running" && !monitor.signal.aborted) {
        await new Promise((resolve) => window.setTimeout(resolve, 2000));
        ({ run, status } = await generationStatus(input.projectId, input.runId, monitor.signal));
      }
      if (monitor.signal.aborted) return;
      if (run?.status === "proposed" && run.proposalRevisionId) {
        setFeedback({ message: "Предложение готово к просмотру.", href: documentHref(input.projectId, run.documentKey, run.proposalRevisionId) });
      } else {
        const message = run?.status === "conflict" ? failure(409) :
          run?.error === "invalid_analysis_output" ? "Ответ анализа вышел за пределы выбранного раздела или не прошёл проверку." :
          run?.error === "analysis_timeout" ? "Время анализа истекло. Запустите новый предпросмотр." :
          run?.status === "failed" ? "Исполнитель не смог подготовить предложение." : failure(status);
        setFeedback({ message, error: true });
        if (status === 409 || run?.status === "conflict") refresh();
      }
      setRetryInput(undefined);
    } catch {
      if (!monitor.signal.aborted) setFeedback({ message: "Связь прервалась. Проверьте этот же запуск повторно.", error: true });
    } finally {
      if (!monitor.signal.aborted) setPending(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save();
  }

  function useTemplate() {
    if (!template) return;
    setSystem(template.system.versionId);
    setUser(template.user?.versionId ?? "");
  }

  return (
    <>
      <form className="generation-form" onSubmit={submit}>
        <fieldset disabled={pending || Boolean(retryInput)}>
          <label>Системный промпт
            <select required value={system} onChange={(event) => setSystem(event.target.value)}>
              <option value="">Выберите версию</option>
              {system && !systemVersion ? <option value={system} disabled>Назначенная версия недоступна</option> : null}
              {versions.filter(({ kind }) => kind === "system").map((version) =>
                <option key={version.versionId} value={version.versionId}>{versionLabel(version)}</option>)}
            </select>
          </label>
          <label>Пользовательский промпт
            <select value={user} onChange={(event) => setUser(event.target.value)}>
              <option value="">Без пользовательского промпта</option>
              {user && !userVersion ? <option value={user} disabled>Назначенная версия недоступна</option> : null}
              {versions.filter(({ kind }) => kind === "user").map((version) =>
                <option key={version.versionId} value={version.versionId}>{versionLabel(version)}</option>)}
            </select>
          </label>
          {template ? <button className="button" type="button" onClick={useTemplate}>Выбрать версии платформы</button> : null}
          {projectId ? (
            <>
              <label>Целевой документ
                <select required value={key} onChange={(event) => {
                  const next = event.target.value;
                  setKey(next);
                  setHeading("");
                  setSources((selected) => selected.filter((source) => source !== next));
                }}>
                  <option value="">Выберите документ раздела</option>
                  {key && !options.some((item) => item.key === key) ? <option value={key} disabled>Документ больше не в разделе</option> : null}
                  {options.map((item) => <option value={item.key} key={item.key}>{documentTitle(item)}</option>)}
                </select>
              </label>
              <label>Целевой заголовок
                <select required value={heading} onChange={(event) => setHeading(event.target.value)} disabled={targets.state !== "ready"}>
                  <option value="">Выберите заголовок</option>
                  {heading && !readyTarget ? <option value={heading} disabled>Назначенный заголовок недоступен</option> : null}
                  {headings.map(({ id, text }) => <option key={id} value={id}>{text || id}</option>)}
                </select>
              </label>
              {targets.state === "ready" && !headings.length ? <p>Добавьте заголовок в документ, чтобы указать область генерации.</p> : null}
              {targets.state === "error" ? <p role="alert">Заголовки документа недоступны.</p> : null}
            </>
          ) : null}
          <div className="section-actions">
            <button className="button" disabled={!systemVersion || (Boolean(user) && !userVersion) || !readyTarget}>Сохранить версии</button>
            {binding ? <button type="button" className="button" onClick={() => void save(true)}>Удалить привязку промптов</button> : null}
          </div>
        </fieldset>
      </form>
      {projectId && (binding?.target || retryInput) ? (
        <div className="generation-preview">
          {profileVersion ?
            <p>Профиль анализа <code>{profileVersion}</code>{targets.state === "ready" && saved ?
              <> · Базовая редакция <code>{targets.data.revisionId.slice(0, 8)}</code></> : null}</p> :
            <p>Исполнитель анализа пока недоступен.</p>}
          {documents.some((item) => item.key !== key) ? (
            <details>
              <summary>Дополнительные источники · {sources.filter((source) => source !== key).length} из 8</summary>
              <fieldset disabled={pending || Boolean(retryInput)}>
                <legend>Опубликованные редакции проекта</legend>
                {documents.filter((item) => item.key !== key).map((item) => (
                  <label key={item.key} className="generation-source">
                    <input type="checkbox" checked={sources.includes(item.key)}
                      disabled={sources.length >= 8 && !sources.includes(item.key)}
                      onChange={(event) => setSources(event.target.checked ? [...sources, item.key] : sources.filter((source) => source !== item.key))} />
                    {documentTitle(item)} · <code>{item.currentRevisionId.slice(0, 8)}</code>
                  </label>
                ))}
              </fieldset>
            </details>
          ) : null}
          <button type="button" className="button primary" onClick={() => void run()} disabled={pending || (!retryInput && !canRun)}>
            {retryInput ? "Проверить запуск" : "Запустить предпросмотр"}
          </button>
        </div>
      ) : null}
      {pending ? <p role="status">Выполняем запрос…</p> : null}
      {feedback ? <p role={feedback.error ? "alert" : "status"}>{feedback.message}
        {feedback.href ? <> <a href={feedback.href}>Открыть предложение</a></> : null}</p> : null}
    </>
  );
}

export function SectionGenerationSettings({ projectId, revision }: Props) {
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [refresh, setRefresh] = useState(0);
  const version = revision + refresh;
  const settings = useApiResource(open ? generationSettings(projectId) : null, version);
  const documents = useApiResource(open && projectId ? documentListEndpoint(projectId) : null, version);
  const ready = settings.state === "ready" && (!projectId || documents.state === "ready");
  const section = ready ? settings.data.sections.find((item) => item.key === key) ?? settings.data.sections[0] : undefined;
  const retry = () => setRefresh((value) => value + 1);
  return (
    <details className="revision-history generation-settings" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Генерация разделов</summary>
      {open && (settings.state === "error" || documents.state === "error") ? (
        <p role="alert">Настройки генерации недоступны. <button className="open-catalog" type="button" onClick={retry}>Повторить</button></p>
      ) : null}
      {open && (settings.state === "loading" || (projectId && documents.state === "loading")) ? <p role="status">Загрузка настроек…</p> : null}
      {open && ready && !section ? <p>Добавьте раздел проекта для настройки генерации.</p> : null}
      {open && ready && section ? (
        <>
          <label className="access-control">Раздел генерации
            <select value={section.key} onChange={(event) => setKey(event.target.value)}>
              {settings.data.sections.map((item) => <option key={item.key} value={item.key}>{item.title}</option>)}
            </select>
          </label>
          <SectionBindingEditor key={section.key} projectId={projectId} section={section} versions={settings.data.versions}
            documents={documents.state === "ready" ? documents.data : []} profileVersion={settings.data.profileVersion}
            revision={version} refresh={retry} />
        </>
      ) : null}
    </details>
  );
}
