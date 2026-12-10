import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [playwright, build = "apps/web/dist"] = process.argv.slice(2);
assert.ok(playwright, "Usage: node documentation-runs.browser.mjs <playwright-core/index.mjs> [web build directory]");
const { chromium } = await import(pathToFileURL(resolve(playwright)).href);
const browser = await chromium.launch({ channel: "msedge" });
const origin = "https://documentation-ci.test";
const projectId = "10000000-0000-4000-8000-000000000001";
const path = `/projects/${projectId}`;
const api = `/api/v1${path}`;
const workflows = "documentation/workflows";
const integrations = "documentation/integrations";
const workflowsTitle = "Сценарии и бизнес-правила";
const integrationsTitle = "Интерфейсы и интеграции";
const proposal = "20000000-0000-4000-8000-000000000001";
const published = "20000000-0000-4000-8000-000000000002";
const proposalQuery = new URLSearchParams({ doc: workflows, revision: proposal });
const proposalUrl = `${origin}${path}?${proposalQuery}`;
const revision = {
  previousRevisionId: null, kind: "documentation", origin: "repository-analysis",
  state: { role: "proposal", verification: "unverified" }, sources: [], codeSymbols: [],
};
const workflowRun = {
  id: "30000000-0000-4000-8000-000000000001", profileVersion: "hermes-documentation-workflows.v2",
  documentKey: workflows, commitSha: "a".repeat(40),
};
const integrationRun = {
  id: "30000000-0000-4000-8000-000000000002", profileVersion: "hermes-documentation-integrations.v2",
  documentKey: integrations, commitSha: "b".repeat(40),
};
const historicalRuns = [
  {
    ...workflowRun, id: "30000000-0000-4000-8000-000000000003", profileVersion: "hermes-documentation-workflows.v1",
    commitSha: "c".repeat(40), status: "failed",
  },
  {
    ...integrationRun, id: "30000000-0000-4000-8000-000000000004", profileVersion: "hermes-documentation-integrations.v1",
    commitSha: "d".repeat(40), status: "failed",
  },
];
const errors = [];
const resumeRequests = [];
const releaseResumeFailure = Promise.withResolvers();
let runs = [
  { ...workflowRun, status: "queued", progress: { completed: 0, total: 3 } },
  { ...integrationRun, status: "running", progress: { completed: 1, total: 2 } },
  ...historicalRuns,
];
let ciAvailable = true;
let maintainerRequests = 0;
let readerRequests = 0;

async function open(canManage, viewport) {
  const context = await browser.newContext({ viewport });
  context.setDefaultTimeout(12_000);
  await context.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    const json = (body) => route.fulfill({ json: body });
    const missing = () => route.fulfill({ status: 404 });
    if (url.pathname === path) return route.fulfill({ path: join(build, "index.html") });
    if (/^\/assets\/[\w-]+\.(js|css)$/.test(url.pathname)) {
      return route.fulfill({ path: join(build, url.pathname.slice(1)) });
    }

    switch (url.pathname) {
      case "/api/v1/session": return json({ userId: projectId, platformAdmin: false });
      case api: return json({
        id: projectId, name: "Fixture", description: "", status: "active",
        repository: { name: "fixture", url: "https://repository.test/fixture" },
      });
      case `${api}/permissions`: return json({ canManageMembers: canManage });
      case `${api}/prompts/permissions`: return json({ canManage, canApply: canManage, canPrepare: canManage });
      case `${api}/sections`: return json({
        canManage, sections: [{ key: "documentation", title: "Документация", archived: false, documentKeys: [integrations] }],
      });
      case `${api}/documentation/runs`:
        if (!canManage) {
          readerRequests++;
          return missing();
        }
        maintainerRequests++;
        return ciAvailable ? json({ runs }) : missing();
      case `${api}/documentation/runs/${integrationRun.id}/resume`: {
        if (!canManage) {
          readerRequests++;
          return missing();
        }
        const request = route.request();
        resumeRequests.push({ method: request.method(), origin: (await request.allHeaders()).origin, body: request.postDataBuffer() });
        if (resumeRequests.length === 1) {
          await releaseResumeFailure.promise;
          return route.fulfill({ status: 503 });
        }
        runs[1] = { ...integrationRun, status: "queued", progress: runs[1].progress };
        return json({ id: integrationRun.id, status: "queued" });
      }
      case `${api}/documents`: return json([{ key: integrations, kind: "documentation", currentRevisionId: published }]);
      case `${api}/documents/${encodeURIComponent(workflows)}`:
        return canManage && url.searchParams.get("revisionId") === proposal
          ? json({ ...revision, id: proposal, key: workflows, markdown: "Текст первого предложения" }) : missing();
      case `${api}/documents/${encodeURIComponent(workflows)}/history`:
        return canManage ? json([{ ...revision, id: proposal, status: "proposed" }]) : missing();
      case `${api}/documents/${encodeURIComponent(integrations)}`:
        return json({ ...revision, id: published, key: integrations, markdown: "Текст опубликованной страницы" });
      case `${api}/documents/${encodeURIComponent(integrations)}/history`:
        return json([{ ...revision, id: published, status: "published" }]);
      case `${api}/documents/${encodeURIComponent(integrations)}/navigation`:
      case `${api}/documents/${encodeURIComponent(workflows)}/navigation`:
        return json({ headings: [], links: [], backlinks: [] });
      default: return missing();
    }
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + path);
  return page;
}

try {
  const maintainer = await open(true, { width: 1440, height: 900 });
  const summary = maintainer.getByText("Запуски документации", { exact: true });
  await summary.waitFor();
  assert.equal(maintainerRequests, 0);
  await summary.click();
  const runRows = maintainer.getByRole("list", { name: "Последние запуски документации" }).getByRole("listitem");
  const workflowRow = runRows.filter({ hasText: "aaaaaaaa" });
  const integrationRow = runRows.filter({ hasText: "bbbbbbbb" });
  const resume = integrationRow.getByRole("button", { name: "Продолжить", exact: true });
  await workflowRow.getByText(/В очереди · Коммит/).waitFor();
  await workflowRow.getByText("Выполнено 0/3", { exact: true }).waitFor();
  await integrationRow.getByText(/Выполняется · Коммит/).waitFor();
  await integrationRow.getByText("Выполнено 1/2", { exact: true }).waitFor();
  const historicalRows = runRows.filter({ hasText: /cccccccc|dddddddd/ });
  assert.equal(await historicalRows.count(), 2);
  assert.equal(await historicalRows.getByText(/^Выполнено/).count(), 0);
  assert.equal(await maintainer.getByRole("link", { name: /Открыть предложение/ }).count(), 0);
  assert.equal(await maintainer.getByRole("button", { name: "Продолжить", exact: true }).count(), 0);
  runs = [
    { ...workflowRun, status: "running", progress: { completed: 2, total: 3 } },
    { ...integrationRun, status: "failed", progress: { completed: 1, total: 2 }, reason: "analysis_timeout", canResume: true },
    ...historicalRuns,
  ];
  await workflowRow.getByText("Выполнено 2/3", { exact: true }).waitFor();
  await workflowRow.getByText(/Выполняется · Коммит/).waitFor();
  await integrationRow.getByText(/Причина · analysis_timeout/).waitFor();
  runs[0] = { ...workflowRun, status: "succeeded", progress: { completed: 3, total: 3 }, proposalRevisionId: proposal };
  const review = maintainer.getByRole("link", { name: /Открыть предложение/ });
  await review.waitFor();
  await workflowRow.getByText("Выполнено 3/3", { exact: true }).waitFor();
  await workflowRow.getByText(/Завершён · Коммит/).waitFor();
  assert.equal(await maintainer.getByRole("button", { name: "Продолжить", exact: true }).count(), 1);
  await resume.click();
  const resuming = integrationRow.getByRole("button", { name: "Возобновление…", exact: true });
  await resuming.waitFor();
  assert.notEqual(await resuming.getAttribute("disabled"), null);
  releaseResumeFailure.resolve();
  const resumeError = integrationRow.getByRole("alert").filter({ hasText: "Не удалось продолжить запуск." });
  await resumeError.waitFor();
  assert.equal(await resume.getAttribute("disabled"), null);
  await integrationRow.getByText("Выполнено 1/2", { exact: true }).waitFor();
  await resume.click();
  await integrationRow.getByText(/В очереди · Коммит/).waitFor();
  await integrationRow.getByText("Выполнено 1/2", { exact: true }).waitFor();
  assert.equal(await resume.count(), 0);
  assert.equal(await resumeError.count(), 0);
  assert.deepEqual(resumeRequests, [
    { method: "POST", origin, body: null },
    { method: "POST", origin, body: null },
  ]);
  assert.equal(await review.getAttribute("href"), `${path}?${proposalQuery}`);
  await review.click();
  await maintainer.waitForURL(proposalUrl);
  await maintainer.getByRole("heading", { name: workflowsTitle, exact: true }).waitFor();
  await maintainer.getByText("Текст первого предложения", { exact: true }).waitFor();
  await maintainer.locator(".revision-context").getByRole("link", { name: /^Предложение/ }).waitFor();
  assert.equal(maintainer.context().pages().length, 1);
  await maintainer.goBack();
  await maintainer.waitForURL(origin + path);
  const refresh = maintainer.getByRole("button", { name: "Обновить запуски" });
  runs = [{ ...workflowRun, status: "running", progress: { completed: 4, total: 3 } }];
  await refresh.click();
  await maintainer.getByRole("alert").filter({ hasText: "Не удалось загрузить запуски." }).waitFor();
  runs = [];
  await refresh.click();
  await maintainer.getByText("Запусков пока нет.", { exact: true }).waitFor();
  ciAvailable = false;
  await refresh.click();
  await maintainer.getByText("Генерация из CI недоступна для этого проекта.", { exact: true }).waitFor();

  const reader = await open(false, { width: 390, height: 844 });
  const sidebar = reader.getByRole("navigation", { name: "Документы проекта" });
  await sidebar.getByRole("link", { name: integrationsTitle, exact: true }).click();
  await reader.getByText("Текст опубликованной страницы", { exact: true }).waitFor();
  assert.equal(await reader.getByText("Запуски документации", { exact: true }).count(), 0);
  assert.equal(await reader.getByRole("button", { name: "Продолжить", exact: true }).count(), 0);
  await reader.goto(proposalUrl);
  await reader.getByText("Документ или редакция не найдены.", { exact: true }).waitFor();
  assert.equal(await reader.getByText("Текст первого предложения", { exact: true }).count(), 0);
  assert.equal(readerRequests, 0);
  assert.ok(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  console.log("Documentation CI browser scenario passed");
} finally {
  releaseResumeFailure.resolve();
  await browser.close();
}
