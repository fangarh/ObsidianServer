import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as deadline } from "node:timers/promises";

const [base, issuer, playwrightEntry, certificateFile, out] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(resolve(playwrightEntry)).href);
const cert = new X509Certificate(await readFile(certificateFile));
const pin = createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("base64");
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ channel: "msedge", args: [
  "--ignore-certificate-errors-spki-list=" + pin, "--no-proxy-server",
] });
console.log("EDGE_VERSION " + browser.version());

async function login(page, subject, url) {
  await page.getByRole("link", { name: "Войти", exact: true }).click();
  await page.waitForURL((value) => value.origin === issuer);
  await page.locator('input[name="login"]').fill(subject);
  await page.locator('input[name="password"]').fill("synthetic");
  for (const prompt of ["login", "consent"]) {
    await page.locator("form").filter({ has: page.locator('input[name="prompt"][value="' + prompt + '"]') })
      .getByRole("button").click();
  }
  await page.waitForURL(url);
}

function latch() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}
function bounded(promise, message) {
  const timer = new AbortController();
  return Promise.race([
    promise,
    deadline(10_000, undefined, { signal: timer.signal }).then(() => assert.fail(message), () => {}),
  ]).finally(() => timer.abort());
}
const pathname = (url) => new URL(url).pathname;
const frame = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const focus = (page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));
const endpoint = (path) => "/api/v1" + path;
const sessionPath = "/api/v1/session";
const noPrivileges = { canManage: false, canPrepare: false, canApply: false };
const editor = (page) => page.getByRole("heading", { name: "Промпты проекта", exact: true });
const create = (page) => page.getByText("Создать промпт", { exact: true });
const draft = (page) => page.getByLabel("Текст промпта", { exact: true });
const denied = (page) => page.getByText("У вас нет доступа к промптам этой области.", { exact: true });

try {
  const discovery = await browser.newContext();
  const catalog = await discovery.newPage();
  await catalog.goto(base);
  await login(catalog, "r1-member", base + "/");
  const maintainedProject = await catalog.getByRole("link", { name: /BookReader/ }).getAttribute("href");
  const readerProject = await catalog.getByRole("link", { name: /Field Notes/ }).getAttribute("href");
  assert.ok(maintainedProject && readerProject);
  await discovery.close();

  const firstUrl = base + maintainedProject + "?prompts=project";
  const secondUrl = base + readerProject + "?prompts=project";
  const firstLookup = endpoint(maintainedProject);
  const secondLookup = endpoint(readerProject);
  const firstPermission = firstLookup + "/prompts/permissions";
  const secondPermission = secondLookup + "/prompts/permissions";
  const aliases = new Map([
    [sessionPath, "session"], [firstLookup, "maintainer-project"], [secondLookup, "reader-project"],
    [firstPermission, "maintainer-permissions"], [secondPermission, "reader-permissions"],
  ]);
  let failures = 0;
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const events = [];
    const errors = [];
    const opened = [];
    const paused = [];
    const requestRecords = new WeakMap();
    let phase = "direct-login";
    let override = null;
    const record = (event, name, data = {}) => events.push({ seq: events.length + 1, phase, event, endpoint: name, ...data });
    const hold = (path, label) => {
      const current = { path, phase, label, captured: latch(), release: latch(), finished: latch(), used: false };
      paused.push(current);
      return current;
    };
    const respond = (path) => page.waitForResponse((response) =>
      pathname(response.url()) === path && response.request().method() === "GET", { timeout: 10_000 });
    const requestsAfter = (cursor, path) => events.slice(cursor).filter((event) =>
      event.event === "request" && event.endpoint === aliases.get(path));
    context.on("page", (next) => opened.push(next));
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (!["error", "warning"].includes(message.type())) return;
      const link = message.location().url;
      const path = link ? pathname(link) : "";
      const value = message.text();
      if (path === "/favicon.ico" && /\b404\b/.test(value)) return;
      if (path.startsWith("/api/v1/") && /\b401\b/.test(value) && phase === "direct-login") return;
      if (/\bERR_ABORTED\b/.test(value)) return;
      errors.push((aliases.get(path) ?? path) + " " + value);
    });
    page.on("request", (request) => {
      const alias = aliases.get(pathname(request.url()));
      if (!alias || request.method() !== "GET") return;
      record("request", alias, { document: page.url() === secondUrl ? "reader-editor" : "maintainer-or-entry" });
      requestRecords.set(request, events.length);
    });
    page.on("response", (response) => {
      const seq = requestRecords.get(response.request());
      if (!seq) return;
      record("response", aliases.get(pathname(response.url())), { status: response.status(), requestSeq: seq });
    });
    page.on("requestfailed", (request) => {
      const seq = requestRecords.get(request);
      if (!seq) return;
      record("request-failed", aliases.get(pathname(request.url())), { error: request.failure()?.errorText, requestSeq: seq });
    });

    await page.route("**/api/v1/**", async (route) => {
      const path = pathname(route.request().url());
      const gate = paused.find((item) => item.path === path && item.phase === phase && !item.used);
      if (gate) {
        gate.used = true;
        try {
          const real = await route.fetch({ timeout: 5_000 });
          const body = await real.json();
          record("withheld", gate.label, aliases.get(path)?.includes("permissions") ? { body } : { status: real.status() });
          gate.captured.open({ status: real.status(), body });
          await gate.release.promise;
          try {
            await route.fulfill({ response: real });
            record("release-attempt", gate.label, { result: "fulfilled-or-already-cancelled" });
          } catch (error) {
            record("release-attempt", gate.label, { result: "request-closed", detail: error.message.split("\n")[0] });
          }
        } catch (error) {
          record("probe-error", gate.label, { error: error.message }); gate.captured.open({ error: error.message });
        } finally {
          gate.finished.open();
        }
        return;
      }
      if (override && override.phase === phase && override.path === path) {
        const real = await route.fetch({ timeout: 5_000 });
        assert.equal(real.status(), 200);
        record("injected-new-permissions", aliases.get(path), { upstream: await real.json(), delivered: noPrivileges });
        await route.fulfill({ response: real, json: noPrivileges });
        return;
      }
      await route.continue();
    });

    try {
      assert.equal((await page.goto(firstUrl)).status(), 200);
      await login(page, "r1-member", firstUrl);
      await editor(page).waitFor();
      await create(page).click();
      const text = "Независимый черновик " + viewport.width;
      await draft(page).fill(text);
      await frame(page);

      phase = "ordered-refresh";
      const cursor = events.length;
      const projectGate = hold(firstLookup, "project-after-focus");
      const sessionGate = hold(sessionPath, "session-after-focus");
      await focus(page);
      const project = await bounded(projectGate.captured.promise, "Project was not rechecked");
      const session = await bounded(sessionGate.captured.promise, "Session was not rechecked");
      assert.equal(project.status, 200, project.error);
      assert.equal(session.status, 200, session.error);
      assert.equal(requestsAfter(cursor, firstPermission).length, 0);
      assert.equal(await draft(page).inputValue(), text);
      const projectResponse = respond(firstLookup);
      projectGate.release.open();
      assert.equal((await projectResponse).status(), 200);
      await frame(page);
      assert.equal(requestsAfter(cursor, firstPermission).length, 0, "Permissions started before session response");
      assert.equal(await draft(page).inputValue(), text);
      const refreshed = respond(firstPermission);
      sessionGate.release.open();
      assert.equal((await refreshed).status(), 200);
      assert.equal(requestsAfter(cursor, firstPermission).length, 1);
      assert.equal(await draft(page).inputValue(), text);
      await page.screenshot({ path: join(out, "draft-" + viewport.width + ".png") });

      phase = "superseded-response";
      const stale = hold(firstPermission, "superseded-maintainer-permissions");
      await focus(page);
      const staleBody = await bounded(stale.captured.promise, "Old permission response was not withheld");
      assert.equal(staleBody.status, 200);
      assert.equal(staleBody.body.canPrepare, true);
      phase = "newer-response";
      override = { phase, path: firstPermission };
      const replacement = respond(firstPermission);
      await focus(page);
      assert.deepEqual(await (await replacement).json(), noPrivileges);
      await denied(page).waitFor();
      stale.release.open();
      await bounded(stale.finished.promise, "Superseded response was not released");
      await frame(page);
      assert.equal(await create(page).count(), 0, "Old permission response reopened editor");
      await denied(page).waitFor();

      phase = "hard-reload";
      override = null;
      assert.equal((await page.reload()).status(), 200);
      await editor(page).waitFor();
      await create(page).waitFor();

      phase = "leave-editor";
      const leaving = hold(firstPermission, "maintainer-response-from-previous-screen");
      await focus(page);
      const leavingBody = await bounded(leaving.captured.promise, "Previous-screen permission response was not withheld");
      assert.equal(leavingBody.status, 200);
      assert.equal(leavingBody.body.canPrepare, true);
      phase = "reader-editor";
      const toReader = events.length;
      const readerResponse = respond(secondPermission);
      assert.equal((await page.goto(secondUrl)).status(), 200);
      assert.deepEqual(await (await readerResponse).json(), noPrivileges);
      await editor(page).waitFor();
      await denied(page).waitFor();
      leaving.release.open();
      await bounded(leaving.finished.promise, "Previous-screen response was not released");
      await frame(page);
      assert.equal(requestsAfter(toReader, firstPermission).length, 0, "New screen fetched previous project's rights");
      assert.equal(await create(page).count(), 0, "Previous screen enabled the reader editor");
      await page.screenshot({ path: join(out, "reader-" + viewport.width + ".png") });

      phase = "history-back";
      await page.goBack();
      await page.waitForURL(firstUrl);
      await editor(page).waitFor();
      await create(page).waitFor();
      phase = "history-forward";
      await page.goForward();
      await page.waitForURL(secondUrl);
      await editor(page).waitFor();
      await denied(page).waitFor();
      assert.equal(await create(page).count(), 0);
      assert.equal(events.filter((event) => event.event === "request-failed" &&
        event.endpoint === "maintainer-permissions" && event.error === "net::ERR_ABORTED" &&
        ["newer-response", "reader-editor"].includes(event.phase)).length, 2);

      phase = "save-and-reload";
      await page.goBack();
      await page.waitForURL(firstUrl);
      await editor(page).waitFor();
      await create(page).click();
      const savedTitle = "Сохранённый черновик " + viewport.width;
      const savedText = "Первая версия черновика " + viewport.width;
      await page.getByLabel("Название", { exact: true }).fill(savedTitle);
      await draft(page).fill(savedText);
      const posted = page.waitForResponse((response) =>
        pathname(response.url()) === firstLookup + "/prompts" && response.request().method() === "POST");
      await page.getByRole("button", { name: "Сохранить первую версию" }).click();
      const created = await posted;
      assert.equal(created.status(), 201);
      const receipt = await created.json();
      await page.getByText(savedText, { exact: true }).first().waitFor();
      assert.equal((await page.reload()).status(), 200);
      await editor(page).waitFor();
      await page.getByRole("button", { name: savedTitle, exact: true }).click();
      await page.getByText(savedText, { exact: true }).first().waitFor();
      record("saved-version-reloaded", "maintainer-editor", { status: 201, id: receipt.id, versionId: receipt.versionId });
      assert.equal(opened.length, 0);
      assert.deepEqual(errors, []);
      console.log("R8_RACE_PASS " + viewport.width + "x" + viewport.height +
        " slow_session_and_project draft_preserved stale_response_cancelled previous_screen_isolated hard_reload history saved_version console_clear");
    } catch (error) {
      failures++;
      console.error("R8_RACE_FAIL " + viewport.width + "x" + viewport.height, error);
    } finally {
      for (const gate of paused) gate.release.open();
      await writeFile(join(out, "network-" + viewport.width + ".json"),
        JSON.stringify({ viewport, errors, events }, null, 2) + "\n");
      await context.close();
    }
  }
  if (failures) process.exitCode = 1;
} finally {
  await browser.close();
}
