import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = new URL("../dist/", import.meta.url);

export async function checkPromptEditors({ app, playwright, origin, project, admin, owner, preparer, reader }) {
  const { chromium } = await import(pathToFileURL(playwright).href);
  const browser = await chromium.launch({ channel: "msedge" });
  const projectPath = `/projects/${project.id}`;
  const errors = [];
  const artifacts = process.env.R25_PROMPTS_TEST_ARTIFACTS;

  async function open(token, viewport, path) {
    const context = await browser.newContext({ viewport });
    context.setDefaultTimeout(10_000);
    if (token) await context.addCookies([{ name: "__Host-project_memory_session", value: token, url: `${origin}/`, httpOnly: true }]);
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
    if (token) page.on("console", (message) => {
      if (["warning", "error"].includes(message.type()) && !message.text().includes("409 (Conflict)")) errors.push(message.text());
    });
    await page.goto(`${origin}${path}`);
    return page;
  }

  async function create(page, title, kind, body) {
    const receiptPromise = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/prompts"));
    await page.getByText("Создать промпт", { exact: true }).click();
    if (kind) await page.getByLabel("Вид промпта").selectOption(kind);
    else assert.equal(await page.getByLabel("Вид промпта").count(), 0);
    await page.getByLabel("Название", { exact: true }).fill(title);
    await page.getByLabel("Текст промпта", { exact: true }).fill(body);
    await page.getByRole("button", { name: "Сохранить первую версию" }).click();
    const receipt = await receiptPromise;
    assert.equal(receipt.status(), 201);
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
    await page.getByText(body, { exact: true }).waitFor();
    return receipt.json();
  }

  try {
    const desktop = await open(admin, { width: 1440, height: 900 }, "/");
    await desktop.getByRole("link", { name: "Промпты платформы" }).click();
    await desktop.getByRole("heading", { name: "Промпты платформы", exact: true }).waitFor();
    assert.equal(desktop.url(), `${origin}/?prompts=platform`);
    assert.equal(await desktop.title(), "Промпты платформы — Память проектов");
    const { id } = await create(desktop, "Проверка редактора платформы", "system", "Первая версия платформы");
    await desktop.getByRole("button", { name: "Активировать эту версию" }).click();
    await desktop.getByText("Версия 1 активирована.", { exact: true }).waitFor();
    await desktop.getByText("Системный · Активная версия 1", { exact: true }).waitFor();
    await desktop.getByRole("button", { name: "Подготовить новую версию" }).click();
    const draft = desktop.getByLabel("Текст новой версии");
    await draft.fill("Текст сохранён в форме при конфликте");
    const competingSave = await app.inject({ method: "POST", url: `/api/v1/platform/prompts/${id}/versions`,
      headers: { origin, cookie: `__Host-project_memory_session=${admin}` },
      payload: { expectedVersion: 2, text: "Версия другого редактора" },
    });
    assert.equal(competingSave.statusCode, 201);
    await desktop.getByRole("button", { name: "Сохранить новую версию" }).click();
    await desktop.getByRole("alert").filter({ hasText: "Состояние промпта изменилось" }).waitFor();
    assert.equal(await draft.inputValue(), "Текст сохранён в форме при конфликте");
    await desktop.getByRole("button", { name: "Использовать текущее состояние" }).click();
    await desktop.getByRole("button", { name: "Сохранить новую версию" }).click();
    await desktop.getByRole("heading", { name: "Текст версии 3" }).waitFor();
    await desktop.getByRole("button", { name: "Активировать эту версию" }).click();
    await desktop.getByText("Системный · Активная версия 3", { exact: true }).waitFor();
    await desktop.getByRole("button", { name: "Версия 1", exact: true }).click();
    await desktop.getByRole("heading", { name: "Текст версии 1" }).waitFor();
    await desktop.getByText("Первая версия платформы", { exact: true }).waitFor();
    await desktop.getByLabel("Проект", { exact: true }).selectOption(project.id);
    await desktop.getByRole("button", { name: "Назначить версию" }).click();
    await desktop.getByText("Эта версия назначена проекту.", { exact: true }).waitFor();
    if (artifacts) await desktop.screenshot({ path: join(artifacts, "platform-1440.png") });
    await desktop.getByRole("button", { name: "Активировать эту версию" }).click();
    await desktop.getByText("Системный · Активная версия 1", { exact: true }).waitFor();

    const mobile = await open(owner, { width: 390, height: 844 }, projectPath);
    await mobile.getByRole("link", { name: "Промпты проекта" }).click();
    await mobile.getByRole("heading", { name: "Промпты проекта", exact: true }).waitFor();
    assert.equal(mobile.url(), `${origin}${projectPath}?prompts=project`);
    assert.equal(await mobile.title(), "Промпты проекта — Память проектов");
    await create(mobile, "Проверка редактора проекта", "user", "Локальная версия проекта");
    await mobile.getByRole("button", { name: "Активировать эту версию" }).click();
    await mobile.getByText("Пользовательский · Активная версия 1", { exact: true }).waitFor();
    await mobile.getByRole("button", { name: "Проверка редактора платформы · версия 1" }).click();
    await mobile.getByText("Первая версия платформы", { exact: true }).waitFor();
    assert.equal(await mobile.getByRole("button", { name: "Проверка редактора платформы · версия 3" }).count(), 0);
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (artifacts) await mobile.screenshot({ path: join(artifacts, "project-390.png") });

    await desktop.getByRole("button", { name: `Отозвать назначение для ${project.name}` }).click();
    await desktop.getByText("Назначение версии отозвано.", { exact: true }).waitFor();
    await mobile.reload();
    assert.equal(await mobile.getByRole("button", { name: "Проверка редактора платформы · версия 1" }).count(), 0);
    await mobile.getByRole("heading", { name: "Доступные версии платформы" }).waitFor();
    await mobile.getByRole("button", { name: "Правила платформы · версия 1" }).waitFor();
    assert.equal(await mobile.getByRole("button", { name: "Проверка редактора платформы · версия 1" }).count(), 0);

    await mobile.getByLabel("ID пользователя", { exact: true }).fill(preparer.userId);
    await mobile.getByRole("button", { name: "Выдать право", exact: true }).click();
    await mobile.getByText("Право на подготовку выдано.", { exact: true }).waitFor();
    const delegated = await open(preparer.token, { width: 390, height: 844 }, projectPath);
    await delegated.getByRole("link", { name: "Промпты проекта" }).click();
    await create(delegated, "Черновик участника из редактора", null, "Текст черновика участника");
    assert.equal(await delegated.getByRole("button", { name: "Активировать эту версию" }).count(), 0);
    assert.equal(await delegated.getByRole("heading", { name: "Доступные версии платформы" }).count(), 0);
    await mobile.getByRole("button", { name: `Отозвать право у ${preparer.userId}`, exact: true }).click();
    await mobile.getByText("Право на подготовку отозвано.", { exact: true }).waitFor();
    await delegated.reload();
    await delegated.getByRole("alert").filter({ hasText: "У вас нет доступа к промптам этой области." }).waitFor();

    const restricted = await open(reader, { width: 390, height: 844 }, `${projectPath}?prompts=project`);
    await restricted.getByRole("alert").filter({ hasText: "У вас нет доступа к промптам этой области." }).waitFor();
    assert.equal(await restricted.getByText("Создать промпт", { exact: true }).count(), 0);
    const signIn = await open(undefined, { width: 390, height: 844 }, `${projectPath}?prompts=project`);
    const login = await signIn.getByRole("link", { name: "Войти", exact: true }).getAttribute("href");
    assert.equal(new URL(login, origin).searchParams.get("returnTo"), `${projectPath}?prompts=project`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
