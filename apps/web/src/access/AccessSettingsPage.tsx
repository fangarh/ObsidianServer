import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { useApiResource } from "../api";
import { catalogHref, projectHref } from "../navigation";
import {
  assignmentsEndpoint, changeMaintainer, changeMember, maintainerHistoryEndpoint, membersEndpoint,
  registerWithMaintainer, saveAccessChange,
} from "./api";
import type { MemberRole, MembershipEvent } from "./api";

type SettingsProps = { revision: number; onRefresh: () => void };
type Change = Parameters<typeof saveAccessChange>[0];
type Save = (change: Change, success?: string) => Promise<boolean>;

const roleName = { reader: "Читатель", commenter: "Участник", maintainer: "Сопровождающий" };
const dateFormat = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "short" });

function SettingsFrame({ back, label, children }: { back: string; label: string; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, []);

  return (
    <main className="catalog-main access-settings" id="main-content" tabIndex={-1}>
      <nav className="breadcrumbs" aria-label="Хлебные крошки"><a href={back}>{label}</a></nav>
      <h1 ref={heading} tabIndex={-1}>Права доступа</h1>
      {children}
    </main>
  );
}

function LoadError({ status, onRefresh }: { status: number; onRefresh: () => void }) {
  if (status === 404) return <p role="alert">Страница не найдена.</p>;
  if (status === 403) return <p role="alert">У вас нет права управлять этими назначениями.</p>;
  return (
    <div>
      <p role="alert">{status === 401 ? "Войдите снова." : "Не удалось загрузить настройки."}</p>
      <button type="button" className="open-catalog" onClick={onRefresh}>Повторить</button>
    </div>
  );
}

function AccessHistory({ events, maintainerAssignments = false }: { events: MembershipEvent[]; maintainerAssignments?: boolean }) {
  return (
    <section className="panel access-panel" aria-label="История изменений">
      <h2>История изменений</h2>
      {events.length ? (
        <ol className="access-list">
          {events.map(({ id, userId, actorUserId, previousRole, role, recordedAt }) => (
            <li key={id}>
              <strong>{maintainerAssignments
                ? (role === "maintainer" ? "Сопровождающий назначен" : "Назначение сопровождающего отозвано")
                : `${previousRole ? roleName[previousRole] : "Без роли"} → ${role ? roleName[role] : "Без роли"}`}</strong>
              <time dateTime={recordedAt}>{dateFormat.format(new Date(recordedAt))}</time>
              <div>Пользователь <code>{userId}</code></div>
              <div>Автор <code>{actorUserId}</code></div>
            </li>
          ))}
        </ol>
      ) : <p>Записей пока нет.</p>}
    </section>
  );
}

function useAccessChange(onRefresh: () => void, conflict: string) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string }>();

  async function save(change: Change, success = "Права сохранены.") {
    setPending(true);
    setMessage(undefined);
    try {
      const { ok, status } = await saveAccessChange(change);
      if (ok) {
        setMessage({ error: false, text: success });
        onRefresh();
        return true;
      }
      const failures: Record<number, string> = {
        400: "Проверьте введённые данные.",
        401: "Войдите снова.",
        403: "Нет права изменить назначение.",
        404: "Проект недоступен.",
        409: conflict,
        422: "Проверьте идентификатор пользователя и данные репозитория.",
      };
      setMessage({ error: true, text: failures[status] ?? "Не удалось сохранить изменение." });
      if ([401, 403, 404, 409].includes(status)) onRefresh();
    } catch {
      setMessage({ error: true, text: "Не удалось сохранить изменение. Проверьте соединение и обновите страницу." });
    } finally {
      setPending(false);
    }
    return false;
  }

  const feedback = message ? <p role={message.error ? "alert" : "status"}>{message.text}</p> : null;
  return { pending, save, feedback };
}

function RoleOptions() {
  return <><option value="reader">Читатель</option><option value="commenter">Участник</option></>;
}

function UserIdInput({ label }: { label: string }) {
  return (
    <label>{label}
      <input name="userId" required autoComplete="off" spellCheck={false} maxLength={36}
        pattern="[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}" placeholder="UUID пользователя" />
    </label>
  );
}

function MemberActions({ id, userId, role, save, pending }: {
  id: string; userId: string; role: MemberRole; save: Save; pending: boolean;
}) {
  const [chosen, setChosen] = useState(role);
  return (
    <form className="access-form" onSubmit={(event) => {
      event.preventDefault();
      if (!pending && chosen !== role) void save(changeMember(id, userId, chosen));
    }}>
      <div className="access-control">
        <label htmlFor={`role-${userId}`}>Роль</label>
        <select id={`role-${userId}`} value={chosen} onChange={(event) => setChosen(event.target.value as MemberRole)} disabled={pending}>
          <RoleOptions />
        </select>
      </div>
      <button type="submit" className="open-catalog" disabled={pending || chosen === role}>Сохранить</button>
      <button type="button" className="open-catalog" disabled={pending}
        onClick={() => void save(changeMember(id, userId, null), "Роль отозвана.")}>Отозвать</button>
    </form>
  );
}

export function ProjectAccessSettings({ id, name, revision, onRefresh }: SettingsProps & { id: string; name: string }) {
  const settings = useApiResource(membersEndpoint(id), revision);
  const { pending, save, feedback } = useAccessChange(onRefresh, "Назначение изменилось. Проверьте текущую роль.");
  async function addMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const userId = String(fields.get("userId"));
    if (!pending && await save(changeMember(id, userId, fields.get("role") as MemberRole))) form.reset();
  }

  return (
    <SettingsFrame back={projectHref(id)} label={name}>
      {settings.state === "loading" ? <p role="status">Загрузка участников…</p> : null}
      {settings.state === "error" ? <LoadError status={settings.status} onRefresh={onRefresh} /> : null}
      {settings.state === "ready" ? (
        <>
          <section className="panel access-panel" aria-label="Участники проекта">
            <h2>Участники проекта</h2>
            <form className="access-form" onSubmit={addMember}>
              <UserIdInput label="ID пользователя" />
              <div className="access-control">
                <label htmlFor="access-new-role">Роль</label>
                <select id="access-new-role" name="role"><RoleOptions /></select>
              </div>
              <button type="submit" className="button primary" disabled={pending}>Назначить роль</button>
            </form>
            {feedback}
            <ul className="access-list">
              {settings.data.members.map(({ userId, role }) => (
                <li key={userId}>
                  <code>{userId}</code>
                  {role === "maintainer" ? <p>{roleName[role]}</p> :
                    <MemberActions key={role} id={id} userId={userId} role={role} save={save} pending={pending} />}
                </li>
              ))}
            </ul>
          </section>
          <AccessHistory events={settings.data.history} />
        </>
      ) : null}
    </SettingsFrame>
  );
}

function MaintainerHistory({ projectId, revision, onRefresh }: SettingsProps & { projectId: string }) {
  const history = useApiResource(maintainerHistoryEndpoint(projectId), revision);
  if (history.state === "loading") return <p role="status">Загрузка истории…</p>;
  if (history.state === "error") return <LoadError status={history.status} onRefresh={onRefresh} />;
  return <AccessHistory events={history.data} maintainerAssignments />;
}

export function PlatformAccessSettings({ revision, onRefresh }: SettingsProps) {
  const assignments = useApiResource(assignmentsEndpoint, revision);
  const [selection, setSelection] = useState("");
  const { pending, save, feedback } = useAccessChange(onRefresh, "Сопровождающий изменился. Проверьте текущее назначение.");
  const selected = assignments.state === "ready"
    ? assignments.data.find(({ projectId }) => projectId === selection) ?? assignments.data[0]
    : undefined;

  async function replace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !selected?.maintainerUserId) return;
    const form = event.currentTarget;
    const newId = String(new FormData(form).get("userId")).toLowerCase();
    if (newId !== selected.maintainerUserId &&
        await save(changeMaintainer(selected.projectId, selected.maintainerUserId, newId), "Сопровождающий заменён.")) form.reset();
  }

  async function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const change = registerWithMaintainer(String(fields.get("provider")), String(fields.get("locator")), String(fields.get("userId")));
    if (!pending && await save(change, "Регистрация подтверждена.")) form.reset();
  }

  return (
    <SettingsFrame back={catalogHref} label="Проекты">
      {assignments.state === "loading" ? <p role="status">Загрузка назначений…</p> : null}
      {assignments.state === "error" ? <LoadError status={assignments.status} onRefresh={onRefresh} /> : null}
      {assignments.state === "ready" ? (
        <section className="panel access-panel" aria-label="Сопровождающие проектов">
          <h2>Сопровождающие проектов</h2>
          {selected ? (
            <>
              <div className="access-field">
                <label htmlFor="access-project">Проект</label>
                <select id="access-project" value={selected.projectId} onChange={(event) => setSelection(event.target.value)} disabled={pending}>
                  {assignments.data.map(({ projectId, projectName }) =>
                    <option key={projectId} value={projectId}>{projectName}</option>)}
                </select>
              </div>
              {selected.maintainerUserId ? (
                <>
                  <p>Текущее назначение <code>{selected.maintainerUserId}</code></p>
                  <form key={selected.projectId} className="access-form" onSubmit={replace}>
                    <UserIdInput label="ID нового сопровождающего" />
                    <button type="submit" className="button primary" disabled={pending}>Заменить сопровождающего</button>
                  </form>
                </>
              ) : <p>Сопровождающий отсутствует.</p>}
            </>
          ) : <p>Проектов пока нет.</p>}
          <details className="access-registration">
            <summary>Назначить первого сопровождающего при регистрации проекта</summary>
            <form className="access-form" onSubmit={register}>
              <div className="access-control">
                <label htmlFor="access-provider">Провайдер</label>
                <select id="access-provider" name="provider"><option value="github">GitHub</option><option value="gitlab">GitLab</option>
                  <option value="gitea">Gitea</option></select>
              </div>
              <label>Путь репозитория
                <input name="locator" required maxLength={512} placeholder="group/repo" />
              </label>
              <UserIdInput label="ID первого сопровождающего" />
              <button type="submit" className="button primary" disabled={pending}>Зарегистрировать проект</button>
            </form>
          </details>
          {feedback}
        </section>
      ) : null}
      {selected ? <MaintainerHistory projectId={selected.projectId} revision={revision} onRefresh={onRefresh} /> : null}
    </SettingsFrame>
  );
}
