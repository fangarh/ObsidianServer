import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const dist = new URL("../dist/", import.meta.url);
const platform = "/api/v1/platform/prompts";
const route = "/?prompts=platform";
const roles = [
  ["repository-bootstrap", "Первичный анализ репозитория"],
  ["repository-refresh", "Обновление анализа репозитория"],
  ["repository-bootstrap-v1", "Первичный анализ репозитория (профиль v1)"],
  ["repository-refresh-v1", "Обновление анализа репозитория (профиль v1)"],
  ["pr-review", "Ревью pull request"],
  ["section-generation", "Системный промпт генерации разделов"],
  ["documentation-integrations", "Интерфейсы и интеграции", "Документация"],
  ["documentation-workflows", "Сценарии и бизнес-правила", "Документация"],
  ["documentation-integrations-steps", "Интерфейсы и интеграции (по шагам)", "Документация"],
  ["documentation-workflows-steps", "Сценарии и бизнес-правила (по шагам)", "Документация"],
];
const admin = randomUUID();
const reader = randomUUID();
const createdAt = "2026-01-01T10:00:00Z";
const builtinText = (purpose) => `Встроенный текст для ${purpose}`;

export async function startQwenPromptFixture() {
  const prompts = roles.map(([purpose]) => {
    const activeVersionId = randomUUID();
    return {
      id: randomUUID(), title: purpose, kind: "system", purpose, stateVersion: 1, activeVersionId,
      versions: [{ id: activeVersionId, number: 1, authorUserId: null, createdAt, text: builtinText(purpose) }],
      activations: [{ stateVersion: 1, previousVersionId: null, versionId: activeVersionId, actorUserId: null, recordedAt: createdAt }],
    };
  });
  prompts.push({
    id: randomUUID(), title: "Пользовательские уточнения", kind: "user", stateVersion: 1, activeVersionId: null,
    versions: [{ id: randomUUID(), number: 1, authorUserId: admin, createdAt, text: "Дополнительные инструкции" }],
    activations: [],
  });
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://localhost").pathname;
    const send = (payload, status = 200) =>
      response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
    const isAdmin = !request.headers.cookie?.includes("prompt-reader=1");
    try {
      if (pathname === "/") {
        return response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
          .end(await readFile(new URL("index.html", dist)));
      }
      if (/^\/assets\/[\w-]+\.(js|css)$/.test(pathname)) {
        const contentType = pathname.endsWith(".js") ? "text/javascript" : "text/css";
        return response.writeHead(200, { "Content-Type": contentType }).end(await readFile(new URL(pathname.slice(1), dist)));
      }
      if (pathname === "/favicon.ico") return response.writeHead(204).end();
      if (pathname === "/api/v1/session") return send({ userId: isAdmin ? admin : reader, platformAdmin: isAdmin });
      if (pathname === `${platform}/permissions`) return send({ canManage: isAdmin, canPrepare: isAdmin, canApply: false });
      if (!isAdmin) return send({}, 403);
      if (pathname === "/api/v1/platform/projects" || pathname === `${platform}/preparers`) return send([]);
      if (pathname === platform) return send(prompts.map(({ versions, activations, ...prompt }) => prompt));
      const [id, resource, versionId, subresource] = pathname.slice(platform.length + 1).split("/");
      const prompt = prompts.find((entry) => entry.id === id);
      if (!prompt) return send({}, 404);
      const version = prompt.versions.find((entry) => entry.id === versionId);
      if (request.method === "GET") {
        if (!resource) return send({ ...prompt, versions: prompt.versions.map(({ text, ...metadata }) => metadata) });
        if (version && subresource === "projects") return send([]);
        if (version) return send(version);
        return send({}, 404);
      }
      const bytes = await Array.fromAsync(request);
      const input = JSON.parse(Buffer.concat(bytes).toString());
      if (input.expectedVersion !== prompt.stateVersion) return send({}, 409);
      if (request.method === "POST" && resource === "versions") {
        const saved = { id: randomUUID(), number: prompt.versions.length + 1, authorUserId: admin, createdAt, text: input.text };
        prompt.versions.unshift(saved);
        prompt.stateVersion += 1;
        return send({ id, versionId: saved.id }, 201);
      }
      if (request.method === "PUT" && resource === "active" && prompt.versions.some(({ id }) => id === input.versionId)) {
        prompt.stateVersion += 1;
        prompt.activations.unshift({
          stateVersion: prompt.stateVersion, previousVersionId: prompt.activeVersionId, versionId: input.versionId,
          actorUserId: admin, recordedAt: createdAt,
        });
        prompt.activeVersionId = input.versionId;
        return response.writeHead(204).end();
      }
      return send({}, 404);
    } catch (error) {
      if (response.headersSent) response.destroy(error);
      else send({ message: error.message }, 500);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const playwright = process.env.R25_PROMPTS_TEST_PLAYWRIGHT;
test("Qwen and Documentation prompts keep saved drafts and active versions distinct in platform settings", {
  skip: !playwright && "Build apps/web and set R25_PROMPTS_TEST_PLAYWRIGHT to playwright-core/index.mjs",
}, async (t) => {
  const { chromium } = await import(pathToFileURL(playwright).href);
  const browser = await chromium.launch({ channel: "msedge" });
  t.after(() => browser.close());
  const { origin, close } = await startQwenPromptFixture();
  t.after(close);
  const errors = [];
  const artifacts = process.env.R25_PROMPTS_TEST_ARTIFACTS;
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  desktop.on("pageerror", (error) => errors.push(error.message));
  desktop.on("console", (message) => {
    if (["warning", "error"].includes(message.type())) errors.push(message.text());
  });
  await desktop.goto(origin + route);
  await desktop.getByRole("heading", { name: "Промпты Qwen" }).waitFor();
  assert.equal(await desktop.title(), "Промпты платформы — Память проектов");
  await desktop.getByRole("heading", { name: "Документация", exact: true }).waitFor();
  await desktop.getByRole("heading", { name: "Другие промпты" }).waitFor();
  const catalog = desktop.getByRole("region", { name: "Промпты", exact: true });
  for (const [purpose, title, group = "Qwen"] of roles) {
    await catalog.getByRole("button", { name: title, exact: true }).click();
    await desktop.getByRole("heading", { name: title, exact: true }).waitFor();
    await desktop.getByText(`${group} · Активная версия 1`, { exact: true }).waitFor();
    await desktop.getByText(builtinText(purpose), { exact: true }).waitFor();
    await desktop.getByText("Встроенная версия", { exact: true }).waitFor();
  }
  await desktop.getByText("История активаций", { exact: true }).click();
  await desktop.getByText("Встроенная активация", { exact: true }).waitFor();

  const [purpose, title, group] = roles.at(-1);
  const newText = "Изменённый текст для подраздела «Сценарии и бизнес-правила»";
  await desktop.getByRole("button", { name: "Подготовить новую версию" }).click();
  await desktop.getByLabel("Текст новой версии").fill(newText);
  await desktop.getByRole("button", { name: "Сохранить черновик" }).click();
  await desktop.getByText(newText, { exact: true }).waitFor();
  await desktop.getByText("Черновик", { exact: true }).waitFor();
  await desktop.getByText(`${group} · Активная версия 1`, { exact: true }).waitFor();
  await desktop.getByText(`Автор ${admin}`, { exact: true }).waitFor();
  await desktop.reload();
  await catalog.getByRole("button", { name: title, exact: true }).click();
  await desktop.getByText(builtinText(purpose), { exact: true }).waitFor();
  await desktop.getByRole("button", { name: "Версия 2", exact: true }).click();
  await desktop.getByRole("button", { name: "Активировать эту версию" }).click();
  await desktop.getByText(`${group} · Активная версия 2`, { exact: true }).waitFor();
  if (artifacts) {
    await desktop.evaluate(() => window.scrollTo(0, 0));
    await desktop.screenshot({ path: join(artifacts, "qwen-platform-1440.png") });
  }
  for (const [otherPurpose, otherTitle] of roles.filter(([role]) => role.startsWith("documentation-") && role !== purpose)) {
    await catalog.getByRole("button", { name: otherTitle, exact: true }).click();
    await desktop.getByText(builtinText(otherPurpose), { exact: true }).waitFor();
    await desktop.getByText(`${group} · Активная версия 1`, { exact: true }).waitFor();
  }

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mobile.goto(origin + route);
  await mobile.getByRole("button", { name: title, exact: true }).click();
  await mobile.getByText(newText, { exact: true }).waitFor();
  await mobile.getByText(`${group} · Активная версия 2`, { exact: true }).waitFor();
  const editorHeading = mobile.getByRole("heading", { name: title, exact: true });
  assert.ok(await editorHeading.evaluate((element) => element === document.activeElement && element.getBoundingClientRect().top >= 0));
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (artifacts) await mobile.screenshot({ path: join(artifacts, "qwen-platform-390.png") });
  await mobile.getByRole("button", { name: "Версия 1", exact: true }).click();
  await mobile.getByRole("button", { name: "Активировать эту версию" }).click();
  await mobile.getByText(`${group} · Активная версия 1`, { exact: true }).waitFor();
  assert.deepEqual(errors, []);

  const restricted = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await restricted.context().addCookies([{ name: "prompt-reader", value: "1", url: origin }]);
  const restrictedRequests = [];
  restricted.on("request", (request) => restrictedRequests.push(new URL(request.url()).pathname));
  await restricted.goto(origin + route);
  await restricted.getByRole("alert").filter({ hasText: "У вас нет доступа к промптам этой области." }).waitFor();
  assert.equal(await restricted.getByRole("heading", { name: "Промпты Qwen" }).count(), 0);
  assert.equal(await restricted.getByRole("heading", { name: "Документация", exact: true }).count(), 0);
  assert.equal(await restricted.getByText("Создать промпт", { exact: true }).count(), 0);
  assert.deepEqual(restrictedRequests.filter((path) => path.startsWith(platform)), [`${platform}/permissions`]);
});
