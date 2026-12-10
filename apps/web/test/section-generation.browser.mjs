import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = new URL("../dist/", import.meta.url);

export async function checkSectionGeneration({ app, playwright, origin, projectId, admin, owner, sysV2, user }) {
  const { chromium } = await import(pathToFileURL(playwright).href);
  const browser = await chromium.launch({ channel: "msedge" });
  const projectPath = `/projects/${projectId}`;
  const errors = [];
  const artifacts = process.env.R26_GENERATION_TEST_ARTIFACTS;
  const cookie = (token) => ({ name: "__Host-project_memory_session", value: token, url: `${origin}/`, httpOnly: true });

  async function open(token, viewport, path) {
    const context = await browser.newContext({ viewport });
    context.setDefaultTimeout(10_000);
    await context.addCookies([cookie(token)]);
    await context.route(`${origin}/**`, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === "/" || url.pathname === projectPath) {
        return route.fulfill({ path: fileURLToPath(new URL("index.html", dist)) });
      }
      if (/^\/assets\/[\w-]+\.(js|css)$/.test(url.pathname)) {
        return route.fulfill({ path: fileURLToPath(new URL(url.pathname.slice(1), dist)) });
      }
      if (url.pathname.startsWith("/api/v1/")) {
        const reply = await app.inject({
          url: url.pathname + url.search, method: request.method(),
          headers: await request.allHeaders(), payload: request.postDataBuffer() ?? undefined,
        });
        return route.fulfill({ status: reply.statusCode, contentType: reply.headers["content-type"], body: reply.payload });
      }
      return route.fulfill({ status: 404 });
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (["warning", "error"].includes(message.type()) && !message.text().includes("409 (Conflict)")) errors.push(message.text());
    });
    await page.goto(`${origin}${path}`);
    return page;
  }

  async function openSettings(page) {
    await page.getByText("Генерация разделов", { exact: true }).click();
    await page.getByLabel("Раздел генерации").selectOption("architecture");
  }

  async function preview(page) {
    const response = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith("/section-generation/runs"));
    await page.getByRole("button", { name: "Запустить предпросмотр" }).click();
    const receipt = await response;
    assert.equal(receipt.status(), 201);
    const href = await page.getByRole("link", { name: "Открыть предложение" }).getAttribute("href");
    return { href, ...await receipt.json() };
  }

  try {
    const desktop = await open(admin, { width: 1440, height: 900 }, "/?prompts=platform");
    await desktop.getByRole("heading", { name: "Промпты платформы" }).waitFor();
    assert.equal(await desktop.title(), "Промпты платформы — Память проектов");
    await openSettings(desktop);
    await desktop.getByRole("combobox", { name: "Системный промпт", exact: true }).selectOption(sysV2.versionId);
    await desktop.getByRole("button", { name: "Сохранить версии" }).click();
    await desktop.getByText("Версии и назначение сохранены.").waitFor();
    const noOverlay = (page) => page.locator("vite-error-overlay").count().then((count) => assert.equal(count, 0));
    await noOverlay(desktop);
    if (artifacts) await desktop.locator(".generation-settings").screenshot({ path: join(artifacts, "platform-binding-1440.png") });

    const mobile = await open(owner, { width: 390, height: 844 }, projectPath);
    await mobile.getByRole("button", { name: "Найти" }).waitFor();
    await mobile.getByText("Управление разделами", { exact: true }).click();
    await openSettings(mobile);
    await mobile.getByRole("button", { name: "Выбрать версии платформы" }).click();
    assert.equal(await mobile.getByRole("combobox", { name: "Системный промпт", exact: true }).inputValue(), sysV2.versionId);
    await mobile.getByLabel("Пользовательский промпт").selectOption(user.versionId);
    await mobile.getByLabel("Целевой документ").selectOption("architecture/concept");
    await mobile.getByLabel("Целевой заголовок").selectOption("факты");
    await mobile.getByRole("button", { name: "Сохранить версии" }).click();
    await mobile.getByText("Версии и назначение сохранены.").waitFor();
    await mobile.getByText("Дополнительные источники · 0 из 8").click();
    await mobile.getByRole("checkbox", { name: /Readme/ }).check();
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await noOverlay(mobile);
    if (artifacts) await mobile.locator(".generation-settings").screenshot({ path: join(artifacts, "project-binding-390.png") });
    const first = await preview(mobile);
    assert.equal(first.provenance.sources[0].key, "readme/input");

    await mobile.getByRole("link", { name: "Промпты проекта" }).click();
    assert.equal(mobile.url(), `${origin}${projectPath}?prompts=project`);
    await openSettings(mobile);
    const second = await preview(mobile);
    assert.notEqual(first.proposalRevisionId, second.proposalRevisionId);
    assert.equal(first.provenance.baseRevisionId, second.provenance.baseRevisionId);
    await mobile.getByRole("link", { name: "Открыть предложение" }).click();
    await mobile.waitForURL(`${origin}${second.href}`);
    await mobile.getByText("Проверочный результат генерации раздела.", { exact: true }).waitFor();
    await mobile.getByText("Утверждённый порядок", { exact: true }).waitFor();
    await mobile.getByText("Происхождение генерации", { exact: true }).click();
    await mobile.getByText(new RegExp(`^Системный промпт · ${sysV2.versionId.slice(0, 8)}`)).click();
    await mobile.getByText("Точный текст системы v2", { exact: true }).waitFor();
    await mobile.getByRole("button", { name: "Опубликовать предложение" }).click();
    await mobile.getByText("Редакция опубликована.").waitFor();
    if (artifacts) await mobile.locator(".generation-review").screenshot({ path: join(artifacts, "published-390.png") });
    await mobile.goto(`${origin}${first.href}`);
    await mobile.getByRole("button", { name: "Опубликовать предложение" }).click();
    await mobile.getByRole("alert").filter({ hasText: "Это предложение осталось в истории." }).waitFor();
    if (artifacts) await mobile.locator(".generation-review").screenshot({ path: join(artifacts, "publication-conflict-390.png") });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
