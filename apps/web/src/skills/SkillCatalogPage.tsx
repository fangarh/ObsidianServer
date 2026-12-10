import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useApiResource } from "../api";
import { projectHref } from "../navigation";
import { activateVersion, approveVersion, catalogEndpoint, downloadJson, issueGrant, permissionLabels,
  previewVersion, revokeVersion } from "./api";
import type { Installation, Manifest, Review } from "./api";

const statuses = {
  active: "Подключена", pending: "Ожидает согласия", approved: "Подтверждена", superseded: "Заменена", revoked: "Отозвана",
};

function InstallationReviewDialog({ review, projectName, busy, error, onClose, onApprove, onActivate }: {
  review: Review; projectName: string; busy: boolean; error: string; onClose(): void; onApprove(): void; onActivate(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const { manifest, installation, added, removed } = review;
  return <dialog ref={dialog} className="comment-dialog" aria-labelledby="skill-review-heading"
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
    <h2 id="skill-review-heading">Подключение скилла</h2>
    <p>{projectName} · {manifest.name} {manifest.version}</p>
    <p>{manifest.runtime === "local" ? "Codex и выбранный Obsidian vault" : `Серверный worker проекта · CI ${manifest.ciProfile}`}</p>
    <p>Путь в каталоге <code>{manifest.source}</code></p>
    <h3>Запрашиваемые полномочия</h3>
    <ul>{manifest.permissions.map((permission) => <li key={permission}>{permissionLabels[permission]}</li>)}</ul>
    {added.length > 0 && <p>Добавляются {added.map((permission) => permissionLabels[permission]).join(", ")}</p>}
    {removed.length > 0 && <p>Отзываются {removed.map((permission) => permissionLabels[permission]).join(", ")}</p>}
    <p>{statuses[installation.state]}</p>
    {error && <p role="alert">{error}</p>}
    <div className="skill-actions">
      {installation.state === "pending" && <button className="button primary" disabled={busy} onClick={onApprove}>Подтвердить полномочия</button>}
      {installation.state === "approved" && <button className="button primary" disabled={busy} onClick={onActivate}>Активировать версию</button>}
      <button className="open-catalog" disabled={busy} onClick={onClose}>Закрыть</button>
    </div>
  </dialog>;
}

function SkillDetailsPanel({ manifest, installation, canManage, busy, onReview, onRevoke, onGrant }: {
  manifest: Manifest; installation?: Installation; canManage: boolean; busy: boolean; onReview(): void; onRevoke(): void;
  onGrant(installation: Installation, documentKey: string): void;
}) {
  const requiresKey = manifest.permissions.includes("memory:read");
  function submitGrant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (installation) onGrant(installation, String(new FormData(event.currentTarget).get("documentKey") ?? "").trim());
  }
  return <article className="skill-card">
    <h2>{manifest.name} <span>{manifest.version}</span></h2>
    <p>{manifest.description}</p>
    <dl>
      <dt>Среда</dt><dd>{manifest.runtime === "local" ? "Codex · Obsidian vault" : "Серверный worker"}</dd>
      <dt>Профиль CI</dt><dd>{manifest.ciProfile ?? "Недоступен"}</dd>
      <dt>Источник</dt><dd><code>{manifest.source}</code></dd>
      <dt>SHA-256</dt><dd><code>{manifest.sha256}</code></dd>
      <dt>Состояние</dt><dd>{installation ? statuses[installation.state] : "Доступна"}</dd>
    </dl>
    <ul>{manifest.permissions.map((permission) => <li key={permission}>{permissionLabels[permission]}</li>)}</ul>
    {canManage && <div className="skill-actions">
      {installation?.state !== "active" && <button className="open-catalog" disabled={busy} onClick={onReview}>Проверить подключение</button>}
      {installation?.state === "active" && manifest.runtime === "local" &&
        <button className="open-catalog" disabled={busy}
          onClick={() => downloadJson("skill-receipt.json", { manifest, installation })}>Скачать квитанцию установки</button>}
      {installation && installation.state !== "revoked" && <button className="open-catalog" disabled={busy} onClick={onRevoke}>Отозвать</button>}
      {installation?.state === "active" && manifest.ciProfile &&
        <button className="open-catalog" disabled={busy} onClick={() => downloadJson("skill-run.json", {
          projectId: installation.projectId, installationId: installation.id,
          skillId: manifest.skillId, version: manifest.version, profile: manifest.ciProfile,
        })}>Скачать запрос CI</button>}
    </div>}
    {canManage && installation?.state === "active" && manifest.ciProfile && <form className="skill-actions" onSubmit={submitGrant}>
      {requiresKey && <label>Ключ документа <input name="documentKey" required pattern="[a-z0-9]+(([.]|/|-)[a-z0-9]+)*" maxLength={200} /></label>}
      <button type="submit" className="open-catalog" disabled={busy}>Выпустить полномочие CI на час</button>
    </form>}
  </article>;
}

export function SkillCatalogPage({ id, name, revision, onRefresh }: {
  id: string; name: string; revision: number; onRefresh(): void;
}) {
  const catalog = useApiResource(catalogEndpoint(id), revision);
  const [review, setReview] = useState<Review | null>(null);
  const [grant, setGrant] = useState<Awaited<ReturnType<typeof issueGrant>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function perform(action: () => Promise<void>, refresh = true) {
    setBusy(true);
    setError("");
    try {
      await action();
      if (refresh) onRefresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Не удалось изменить подключение.");
    } finally { setBusy(false); }
  }

  return <main className="catalog-main state-page skill-page" id="main-content" tabIndex={-1}>
    <a href={projectHref(id)}>К проекту {name}</a>
    <h1>Скиллы проекта</h1>
    {catalog.state === "loading" && <p role="status">Загружаем каталог…</p>}
    {catalog.state === "error" && <p role="alert">Каталог недоступен. <button className="open-catalog" onClick={onRefresh}>Повторить</button></p>}
    {error && !review && <p role="alert">{error}</p>}
    {grant && <section className="skill-card" aria-label="Полномочие CI">
      <h2>Полномочие CI выдано</h2>
      <p>Действует до {new Date(grant.expiresAt).toLocaleString()} · <code>{grant.id}</code></p>
      <label>Токен для файла секрета CI <input readOnly value={grant.token} onFocus={(event) => event.target.select()} /></label>
      <button className="open-catalog" onClick={() => setGrant(null)}>Скрыть токен</button>
    </section>}
    {catalog.state === "ready" && <div className="skill-grid">{catalog.data.versions.map((manifest) => {
      const versions = catalog.data.installations.filter((item) => item.skillId === manifest.skillId);
      const active = versions.find((item) => item.state === "active");
      const installation = versions.find((item) => item.version === manifest.version &&
        (item.state === "active" || item.state === "revoked" || item.baseId === (active?.id ?? null)));
      return <SkillDetailsPanel key={`${manifest.skillId}@${manifest.version}`} manifest={manifest} installation={installation}
        canManage={catalog.data.canManage} busy={busy}
        onReview={() => void perform(async () => setReview(await previewVersion(id, manifest)))}
        onRevoke={() => {
          if (installation && window.confirm(`Отозвать подключение ${manifest.name} ${manifest.version}?`)) {
            void perform(async () => { await revokeVersion(id, installation.id); setGrant(null); });
          }
        }}
        onGrant={(item, key) => void perform(async () => setGrant(await issueGrant(id, item.id, key)), false)} />;
    })}</div>}
    {review && <InstallationReviewDialog review={review} projectName={name} busy={busy} error={error}
      onClose={() => { setReview(null); setError(""); }}
      onApprove={() => void perform(async () => setReview({ ...review, installation: await approveVersion(id, review.installation) }))}
      onActivate={() => void perform(async () => { await activateVersion(id, review.installation.id); setReview(null); setGrant(null); })} />}
  </main>;
}
