import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = new URL("../dist/", import.meta.url);

export async function checkSectionEditor({ app, playwright, origin, projectId, key, firstId, latestId, maintainer, reader }) {
  const { chromium } = await import(pathToFileURL(playwright).href);
  const browser = await chromium.launch({ channel: "msedge" });
  const pathname = `/projects/${projectId}`;
  const apiDocument = `/api/v1${pathname}/documents/${encodeURIComponent(key)}`;
  const apiSections = `/api/v1${pathname}/sections`;
  const docSearch = new URLSearchParams({ doc: key });
  const docUrl = `${origin}${pathname}?${docSearch}`;
  const errors = [];

  async function open(token, viewport, destination) {
    const context = await browser.newContext({ viewport });
    context.setDefaultTimeout(10_000);
    await context.addCookies([{ name: "__Host-project_memory_session", value: token, url: `${origin}/`, httpOnly: true }]);
    // Load the built UI and forward its authenticated requests to the actual Fastify app and test schema.
    await context.route(`${origin}/**`, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === pathname) return route.fulfill({ path: fileURLToPath(new URL("index.html", dist)) });
      if (/^\/assets\/[\w-]+\.(js|css)$/.test(url.pathname)) {
        return route.fulfill({ path: fileURLToPath(new URL(url.pathname.slice(1), dist)) });
      }
      if (url.pathname.startsWith("/api/v1/")) {
        const reply = await app.inject({
          url: url.pathname + url.search, method: request.method(),
          headers: await request.allHeaders(), payload: request.postDataBuffer() ?? undefined,
        });
        return route.fulfill({
          status: reply.statusCode, contentType: reply.headers["content-type"], body: reply.payload,
        });
      }
      return route.fulfill({ status: 404 });
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(destination);
    return page;
  }

  try {
    const editor = await open(maintainer, { width: 1440, height: 900 }, origin + pathname);
    const sidebar = editor.getByRole("navigation", { name: "Документы проекта" });
    const sectionNames = sidebar.getByRole("heading", { level: 2 });
    await editor.getByRole("heading", { name: "Обзор из стабильного ключа", exact: true }).waitFor();
    await sidebar.getByRole("link", { name: /Архитектура/ }).click();
    await editor.waitForURL(docUrl);
    assert.deepEqual((await sectionNames.allTextContents()).slice(0, 3), ["Документация", "Описание", "Архитектура"]);
    const settings = editor.locator(".section-settings");
    await settings.getByText("Управление разделами", { exact: true }).click();
    await settings.getByLabel("Новый раздел").fill("Руководства");
    await settings.getByRole("button", { name: "Добавить", exact: true }).click();
    const added = settings.getByRole("group", { name: "Руководства", exact: true });
    await added.getByLabel("Название раздела").fill("Справочник");
    await added.getByRole("button", { name: "Сохранить название" }).click();
    const renamed = settings.getByRole("group", { name: "Справочник", exact: true });
    await renamed.getByRole("button", { name: "Выше" }).click();
    await editor.waitForFunction(() => {
      const titles = Array.from(document.querySelectorAll(".project-section h2"), (element) => element.textContent);
      return titles.indexOf("Справочник") + 1 === titles.indexOf("Other project") &&
        titles.indexOf("Справочник") > titles.indexOf("Архитектура");
    });
    await settings.getByLabel("Документ", { exact: true }).selectOption(key);
    await settings.getByLabel("Раздел", { exact: true }).selectOption({ label: "Справочник" });
    await settings.getByRole("button", { name: "Сохранить привязку" }).click();
    const reference = sidebar.locator(".project-section").filter({ has: editor.getByRole("heading", { name: "Справочник", exact: true }) });
    await reference.getByRole("link", { name: /Архитектура/ }).waitFor();

    await editor.getByText("Редактировать Markdown", { exact: true }).click();
    const markdown = editor.getByLabel("Текст Markdown");
    assert.match(await markdown.inputValue(), /исправленная очередь/);
    await markdown.fill("# Предложение из редактора");
    await editor.getByRole("button", { name: "Сохранить предложение" }).click();
    await editor.getByRole("link", { name: "Открыть сохранённое предложение" }).click();
    await editor.getByRole("heading", { name: "Предложение из редактора" }).waitFor();
    const proposalId = new URL(editor.url()).searchParams.get("revision");
    assert.ok(proposalId);

    await renamed.getByRole("button", { name: "Архивировать" }).click();
    await reference.waitFor({ state: "hidden" });
    const mobile = await open(reader, { width: 390, height: 844 }, docUrl);
    await mobile.getByRole("heading", { name: "Очередь", exact: true }).waitFor();
    const mobileSidebar = mobile.getByRole("navigation", { name: "Документы проекта" });
    await mobileSidebar.getByRole("heading", { name: "Архитектура", exact: true }).waitFor();
    assert.equal(await mobileSidebar.getByRole("link", { name: /Архитектура/ }).count(), 0);
    assert.equal(await mobile.getByText("Управление разделами", { exact: true }).count(), 0);
    assert.equal(await mobile.getByText("Редактировать Markdown", { exact: true }).count(), 0);
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const hidden = await mobile.evaluate(async (url) => (await fetch(url)).status, `${apiDocument}?revisionId=${proposalId}`);
    assert.equal(hidden, 404);
    const current = await mobile.evaluate(async (url) => (await fetch(url)).json(), apiDocument);
    assert.equal(current.id, latestId);
    const state = await mobile.evaluate(async (url) => (await fetch(url)).json(), apiSections);
    assert.equal(state.canManage, false);
    assert.ok(state.sections.every(({ title }) => title !== "Справочник"));

    await mobile.getByRole("link", { name: /К исходному разделу/ }).click();
    await mobile.getByRole("heading", { name: "Загрузка", exact: true }).waitFor();
    const original = new URL(mobile.url());
    assert.equal(original.searchParams.get("doc"), key);
    assert.equal(original.searchParams.get("revision"), firstId);
    assert.equal(decodeURIComponent(original.hash), "#загрузка");
    await mobile.locator(".comment-card blockquote").filter({ hasText: "Работает исходная очередь." }).waitFor();
    await mobile.locator("article.markdown").getByText("Работает исходная очередь.", { exact: true }).waitFor();
    await mobile.goBack();
    await mobile.getByRole("heading", { name: "Очередь", exact: true }).waitFor();
    assert.equal(mobile.url(), docUrl);
    await mobileSidebar.getByRole("link", { name: /^Обзор/ }).click();
    await mobile.waitForURL(origin + pathname);
    await mobile.getByRole("heading", { name: "Обзор из стабильного ключа", exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
