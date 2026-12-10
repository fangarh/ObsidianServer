import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useApiResource } from "../api";
import type { Resource } from "../api";
import { SectionGenerationSettings } from "../generation/SectionGenerationSettings";
import { catalogHref, projectHref } from "../navigation";
import { applicationVersion, availablePlatformPrompts, promptHistory, promptList, promptPath, promptVersion } from "./api";
import type { Kind, Prompt, PromptPermissions } from "./api";
import { PromptLoadError, usePromptChange } from "./PromptFeedback";
import { PromptPreparers, VersionAssignments, promptDate } from "./PromptGrants";

const kindName = { system: "Системный", user: "Пользовательский" };
const modelRoles = new Map<string, { group: "Qwen" | "Документация"; title: string }>([
  ["repository-bootstrap", { group: "Qwen", title: "Первичный анализ репозитория" }],
  ["repository-refresh", { group: "Qwen", title: "Обновление анализа репозитория" }],
  ["repository-bootstrap-v1", { group: "Qwen", title: "Первичный анализ репозитория (профиль v1)" }],
  ["repository-refresh-v1", { group: "Qwen", title: "Обновление анализа репозитория (профиль v1)" }],
  ["pr-review", { group: "Qwen", title: "Ревью pull request" }],
  ["section-generation", { group: "Qwen", title: "Системный промпт генерации разделов" }],
  ["documentation-workflows", { group: "Документация", title: "Сценарии и бизнес-правила" }],
  ["documentation-integrations", { group: "Документация", title: "Интерфейсы и интеграции" }],
  ["documentation-workflows-steps", { group: "Документация", title: "Сценарии и бизнес-правила (по шагам)" }],
  ["documentation-integrations-steps", { group: "Документация", title: "Интерфейсы и интеграции (по шагам)" }],
]);
const maxPromptLength = 100_000;
type PanelProps = { path: string; revision: number; onRefresh: () => void };
type Selection = { id: string; versionId?: string; focusDetails?: boolean };

function modelRole({ kind, purpose }: Prompt) {
  return kind === "system" && purpose ? modelRoles.get(purpose) : undefined;
}

function PromptListItems({ prompts, currentId, onSelect }: {
  prompts: Prompt[]; currentId: string | undefined; onSelect: (selection: Selection) => void;
}) {
  return (
    <ul className="access-list">
      {prompts.map((prompt) => {
        const role = modelRole(prompt);
        return (
          <li key={prompt.id}>
            <button type="button" className="open-catalog" aria-pressed={currentId === prompt.id}
              onClick={() => onSelect({ id: prompt.id })}>{role?.title ?? prompt.title}</button>
            {role ? null : <div>{kindName[prompt.kind]}</div>}
          </li>
        );
      })}
    </ul>
  );
}

function CreatePrompt({ path, canManage, onRefresh, onSelect }: Omit<PanelProps, "revision"> & {
  canManage: boolean; onSelect: (selection: Selection) => void;
}) {
  const { pending, submit, feedback } = usePromptChange(onRefresh);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const result = await submit({ url: path, method: "POST", body: {
      kind: canManage ? String(fields.get("kind")) : "user", title: String(fields.get("title")), text: String(fields.get("text")),
    } }, "Первая версия сохранена.");
    if (result?.receipt) {
      form.reset();
      onSelect(result.receipt);
    }
  }

  return (
    <details className="panel access-panel prompt-create">
      <summary>Создать промпт</summary>
      <form className="prompt-form" onSubmit={save}>
        {canManage ? <label>Вид промпта
          <select name="kind" defaultValue="system">
            {(Object.keys(kindName) as Kind[]).map((kind) => <option value={kind} key={kind}>{kindName[kind]}</option>)}
          </select>
        </label> : null}
        <label>Название<input name="title" maxLength={120} required /></label>
        <label>Текст промпта<textarea name="text" maxLength={maxPromptLength} rows={7} required /></label>
        <button type="submit" className="open-catalog" disabled={pending}>Сохранить первую версию</button>
      </form>
      {feedback}
    </details>
  );
}

function PromptDetails({ path, selection, canManage, isPlatform, revision, onRefresh }: PanelProps & {
  selection: Selection; canManage: boolean; isPlatform: boolean;
}) {
  const { id } = selection;
  const heading = useRef<HTMLHeadingElement>(null);
  const history = useApiResource(promptHistory(path, id), revision);
  const data = history.state === "ready" ? history.data : null;
  const [pickedVersion, pickVersion] = useState(selection.versionId);
  const [draft, setDraft] = useState<{ text: string; expectedVersion: number }>();
  const role = data ? modelRole(data) : undefined;
  const selectedVersionId = pickedVersion ?? (role ? data?.activeVersionId : undefined) ?? data?.versions[0]?.id;
  const version = useApiResource(selectedVersionId ? promptVersion(path, id, selectedVersionId) : null, revision);
  const { pending, submit, feedback } = usePromptChange(onRefresh);
  const loaded = data !== null;

  useEffect(() => {
    if (loaded && selection.focusDetails) {
      heading.current?.focus({ preventScroll: true });
      heading.current?.scrollIntoView();
    }
  }, [loaded, selection]);

  async function saveVersion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const result = await submit({ url: `${path}/${id}/versions`, method: "POST", body: draft },
      role ? "Черновик сохранён. Чтобы применить его в новых запусках, активируйте эту версию." : "Новая версия сохранена.");
    if (result?.receipt) {
      pickVersion(result.receipt.versionId);
      setDraft(undefined);
    }
  }

  if (history.state === "error") return <PromptLoadError status={history.status} onRefresh={onRefresh} />;
  if (data === null) return <p role="status">Загрузка истории версий…</p>;
  const byVersion = new Map(data.versions.map(({ id, number }) => [id, number]));
  const activeNumber = data.activeVersionId ? byVersion.get(data.activeVersionId) : undefined;
  const previouslyActive = new Set(data.activations.map(({ versionId }) => versionId));
  const activeLabel = activeNumber ? `Активная версия ${activeNumber}` : data.activeVersionId ? "Есть активная версия" : "Ожидает активации";
  const baseChanged = draft !== undefined && draft.expectedVersion !== data.stateVersion;

  return (
    <section className="panel access-panel" aria-labelledby="prompt-title">
      <h2 id="prompt-title" tabIndex={selection.focusDetails ? -1 : undefined} ref={heading}>{role?.title ?? data.title}</h2>
      <p>{role?.group ?? kindName[data.kind]} · {activeLabel}</p>
      <h3>История версий</h3>
      <ol className="access-list">
        {data.versions.map(({ id: versionId, number, authorUserId, createdAt }) => (
          <li key={versionId}>
            <button type="button" className="open-catalog" aria-pressed={versionId === selectedVersionId}
              onClick={() => pickVersion(versionId)}>Версия {number}</button>
            {data.activeVersionId === versionId ? <span className="prompt-current">Активна</span> :
              role && !previouslyActive.has(versionId) ? <span className="prompt-current">Черновик</span> : null}
            <time dateTime={createdAt}>{promptDate.format(new Date(createdAt))}</time>
            {authorUserId === null ? <div>Встроенная версия</div> : <div>Автор <code>{authorUserId}</code></div>}
          </li>
        ))}
      </ol>
      {selectedVersionId && version.state === "loading" ? <p role="status">Загрузка текста версии…</p> : null}
      {version.state === "error" ? <PromptLoadError status={version.status} onRefresh={onRefresh} /> : null}
      {version.state === "ready" ? (
        <div className="prompt-nested">
          <h3>Текст версии {version.data.number}</h3>
          <pre className="prompt-text">{version.data.text}</pre>
          <div className="prompt-actions">
            {draft === undefined ? <button type="button" className="open-catalog" disabled={pending}
              onClick={() => setDraft({ text: version.data.text, expectedVersion: data.stateVersion })}>Подготовить новую версию</button> : null}
            {canManage && version.data.id !== data.activeVersionId ? (
              <button type="button" className="open-catalog" disabled={pending}
                onClick={() => void submit({ url: `${path}/${id}/active`, method: "PUT", body: {
                  versionId: version.data.id, expectedVersion: data.stateVersion,
                } }, `Версия ${version.data.number} активирована.`)}>Активировать эту версию</button>
            ) : null}
          </div>
        </div>
      ) : null}
      {draft ? (
        <form className="prompt-form" onSubmit={saveVersion}>
          <label>Текст новой версии<textarea maxLength={maxPromptLength} rows={8} required value={draft.text}
            onChange={(event) => setDraft({ ...draft, text: event.target.value })} /></label>
          {baseChanged ? (
            <div>
              <p>Проверьте историю. Текст в форме сохранён.</p>
              <button type="button" className="open-catalog" disabled={pending}
                onClick={() => setDraft({ ...draft, expectedVersion: data.stateVersion })}>Использовать текущее состояние</button>
            </div>
          ) : null}
          <div className="prompt-actions">
            <button type="submit" className="open-catalog" disabled={pending || baseChanged}>
              {role ? "Сохранить черновик" : "Сохранить новую версию"}
            </button>
            <button type="button" className="open-catalog" disabled={pending} onClick={() => setDraft(undefined)}>Отменить правку</button>
          </div>
        </form>
      ) : null}
      {feedback}
      {data.activations.length ? (
        <details>
          <summary>История активаций</summary>
          <ol className="access-list">
            {data.activations.map(({ stateVersion, versionId, previousVersionId, actorUserId, recordedAt }) => (
              <li key={stateVersion}>
                <strong>{previousVersionId ? `Версия ${byVersion.get(previousVersionId)} → ` : ""}Версия {byVersion.get(versionId)}</strong>
                <time dateTime={recordedAt}>{promptDate.format(new Date(recordedAt))}</time>
                {actorUserId === null ? <div>Встроенная активация</div> : <div>Автор <code>{actorUserId}</code></div>}
              </li>
            ))}
          </ol>
        </details>
      ) : null}
      {isPlatform && canManage && version.state === "ready" ? (
        <VersionAssignments key={version.data.id} path={path} promptId={id} versionId={version.data.id} revision={revision} onRefresh={onRefresh} />
      ) : null}
    </section>
  );
}

function AvailablePlatformPrompts({ path, revision, onRefresh }: PanelProps) {
  const list = useApiResource(availablePlatformPrompts(path), revision);
  const [selection, select] = useState<Selection>();
  const selected = list.state === "ready" ? list.data.find(({ promptId, versionId }) =>
    promptId === selection?.id && versionId === selection?.versionId) : undefined;
  const version = useApiResource(selected ? applicationVersion(path, selected.promptId, selected.versionId) : null, revision);

  return (
    <section className="panel access-panel" aria-labelledby="available-platform-title">
      <h2 id="available-platform-title">Доступные версии платформы</h2>
      {list.state === "loading" ? <p role="status">Загрузка назначенных версий…</p> : null}
      {list.state === "error" ? <PromptLoadError status={list.status} onRefresh={onRefresh} /> : null}
      {list.state === "ready" ? list.data.length ? (
        <ul className="access-list">
          {list.data.map(({ title, kind, promptId, versionId, number }) => (
            <li key={`${promptId}/${versionId}`}>
              <button type="button" className="open-catalog" aria-pressed={selected?.versionId === versionId}
                onClick={() => select({ id: promptId, versionId })}>{title} · версия {number}</button>
              <div>{kindName[kind]}</div>
            </li>
          ))}
        </ul>
      ) : <p>Проекту пока не назначены версии платформы.</p> : null}
      {selected && version.state === "loading" ? <p role="status">Загрузка текста версии…</p> : null}
      {version.state === "error" ? <PromptLoadError status={version.status} onRefresh={onRefresh} /> : null}
      {version.state === "ready" ? <pre className="prompt-text">{version.data.text}</pre> : null}
    </section>
  );
}

export function PromptSettingsPage({ project, permissions, revision, onRefresh }: Omit<PanelProps, "path"> & {
  project?: { id: string; name: string }; permissions: Resource<PromptPermissions>;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [selection, select] = useState<Selection>();
  const allowed = permissions.state === "ready" && permissions.data.canPrepare;
  const canManage = permissions.state === "ready" && permissions.data.canManage;
  const canApply = permissions.state === "ready" && permissions.data.canApply;
  const path = promptPath(project?.id);
  const list = useApiResource(allowed ? promptList(path) : null, revision);
  const prompts = list.state === "ready" ? list.data : [];
  const qwen = prompts.filter((prompt) => modelRole(prompt)?.group === "Qwen");
  const documentation = prompts.filter((prompt) => modelRole(prompt)?.group === "Документация");
  const custom = prompts.filter((prompt) => !modelRole(prompt));
  const hasModelPrompts = qwen.length > 0 || documentation.length > 0;
  const first = qwen[0] ?? documentation[0] ?? custom[0];
  const current = selection ?? (first ? { id: first.id } : undefined);

  useEffect(() => {
    if (document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, []);

  function choosePrompt(next: Selection) {
    select({ ...next, focusDetails: hasModelPrompts && window.matchMedia("(max-width: 760px)").matches });
  }

  return (
    <main className="catalog-main access-settings" id="main-content" tabIndex={-1}>
      <nav className="breadcrumbs" aria-label="Хлебные крошки">
        <a href={project ? projectHref(project.id) : catalogHref}>{project?.name ?? "Проекты"}</a>
      </nav>
      <h1 ref={heading} tabIndex={-1}>{project ? "Промпты проекта" : "Промпты платформы"}</h1>
      {permissions.state === "loading" ? <p role="status">Проверяем права…</p> : null}
      {permissions.state === "error" ? <PromptLoadError status={permissions.status} onRefresh={onRefresh} /> : null}
      {permissions.state === "ready" && !allowed ? <p role="alert">У вас нет доступа к промптам этой области.</p> : null}
      {allowed ? <CreatePrompt path={path} canManage={canManage} onRefresh={onRefresh} onSelect={select} /> : null}
      {allowed && list.state === "loading" ? <p role="status">Загрузка промптов…</p> : null}
      {list.state === "error" ? <PromptLoadError status={list.status} onRefresh={onRefresh} /> : null}
      {list.state === "ready" && list.data.length ? (
        <div className="prompt-layout">
          <section className="panel access-panel" aria-labelledby="prompt-list-title">
            <h2 id="prompt-list-title">Промпты</h2>
            {qwen.length ? (
              <>
                <h3>Промпты Qwen</h3>
                <PromptListItems prompts={qwen} currentId={current?.id} onSelect={choosePrompt} />
              </>
            ) : null}
            {documentation.length ? (
              <>
                <h3>Документация</h3>
                <PromptListItems prompts={documentation} currentId={current?.id} onSelect={choosePrompt} />
              </>
            ) : null}
            {custom.length ? (
              <>
                {hasModelPrompts ? <h3>Другие промпты</h3> : null}
                <PromptListItems prompts={custom} currentId={current?.id} onSelect={choosePrompt} />
              </>
            ) : null}
          </section>
          {current ? <PromptDetails key={current.id} path={path} selection={current} canManage={canManage}
            isPlatform={!project} revision={revision} onRefresh={onRefresh} /> : null}
        </div>
      ) : null}
      {list.state === "ready" && !list.data.length ? <p>Промптов пока нет.</p> : null}
      {canManage ? <PromptPreparers path={path} revision={revision} onRefresh={onRefresh} /> : null}
      {canApply ? <AvailablePlatformPrompts path={path} revision={revision} onRefresh={onRefresh} /> : null}
      {canManage ? <SectionGenerationSettings projectId={project?.id} revision={revision} /> : null}
    </main>
  );
}
