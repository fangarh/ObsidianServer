import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [appUrl, issuerUrl, playwrightEntry, certificateFile, evidenceDirectory] = process.argv.slice(2);
assert.ok(appUrl && issuerUrl && playwrightEntry && certificateFile && evidenceDirectory,
  "Usage: node project-navigation.browser.mjs <app origin> <issuer origin> <playwright-core/index.mjs> <server certificate> <evidence directory>");
const app = new URL(appUrl).origin;
const issuer = new URL(issuerUrl).origin;
const { chromium } = await import(pathToFileURL(resolve(playwrightEntry)).href);
const certificate = new X509Certificate(await readFile(certificateFile));
const pin = createHash("sha256").update(certificate.publicKey.export({ type: "spki", format: "der" })).digest("base64");
await mkdir(evidenceDirectory, { recursive: true });
const browser = await chromium.launch({
  channel: "msedge",
  args: [`--ignore-certificate-errors-spki-list=${pin}`, "--no-proxy-server"],
});

const missingPath = "/projects/00000000-0000-4000-8000-000000000099";
const catalogSearch = (page) => page.getByRole("searchbox", { name: "Найти проект по названию" });
const projectRow = (page, name) => page.getByRole("link", { name });
const projectApi = (path) => `${app}/api/v1${path}`;
const projectPromptPermissions = (path) => `${projectApi(path)}/prompts/permissions`;
const projectApiPrefix = projectApi("/projects/");
const isProjectLookup = (url) => url.startsWith(projectApiPrefix) && /^[a-f0-9-]{36}$/i.test(url.slice(projectApiPrefix.length));

async function login(page, subject, destination) {
  await page.getByRole("link", { name: "Войти", exact: true }).click();
  await page.waitForURL((url) => url.origin === issuer);
  await page.locator('input[name="login"]').fill(subject);
  await page.locator('input[name="password"]').fill("synthetic");
  for (const prompt of ["login", "consent"]) {
    const form = page.locator("form").filter({ has: page.locator(`input[name="prompt"][value="${prompt}"]`) });
    await form.getByRole("button").click();
  }
  await page.waitForURL(app + destination);
}

async function showPage(page, path, title, tabTitle = title) {
  await page.waitForURL(app + path);
  await page.getByRole("heading", { name: title, exact: true }).waitFor();
  const expectedTitle = `${tabTitle} — Память проектов`;
  await page.waitForFunction((value) => document.title === value, expectedTitle);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Horizontal overflow at ${path}`);
  assert.equal(await page.locator("vite-error-overlay").count(), 0);
}

async function showCatalog(page, path = "/") {
  await showPage(page, path, "Проекты");
  await projectRow(page, /Field Notes/).waitFor({ state: path === "/" ? "visible" : "hidden" });
  await projectRow(page, /BookReader/).waitFor();
  assert.equal(await page.getByText("Private Archive", { exact: true }).count(), 0);
}

try {
  const adminContext = await browser.newContext();
  adminContext.setDefaultTimeout(12_000);
  const admin = await adminContext.newPage();
  await admin.goto(app);
  await login(admin, "r1-admin", "/");
  const privateRow = projectRow(admin, /Private Archive/);
  const fieldRow = projectRow(admin, /Field Notes/);
  await privateRow.waitFor();
  await fieldRow.waitFor();
  const privatePath = await privateRow.getAttribute("href");
  const fieldPath = await fieldRow.getAttribute("href");
  await adminContext.close();

  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport });
    context.setDefaultTimeout(12_000);
    const page = await context.newPage();
    const extraPages = [];
    const errors = [];
    const confirmedProjects = new Set();
    page.on("request", (request) => {
      const url = request.url();
      if (request.method() !== "GET") return;
      if (isProjectLookup(url)) confirmedProjects.delete(url);
      if (url.startsWith(projectApiPrefix) && url.endsWith("/prompts/permissions")) {
        const projectUrl = url.slice(0, -"/prompts/permissions".length);
        if (!confirmedProjects.has(projectUrl) || [privatePath, missingPath].some((path) => projectApi(path) === projectUrl)) {
          errors.push(`Unexpected prompt permissions request before project access: ${url}`);
        }
      }
    });
    page.on("response", (response) => {
      if (response.status() === 200 && response.request().method() === "GET" && isProjectLookup(response.url())) {
        confirmedProjects.add(response.url());
      }
    });
    context.on("page", (opened) => extraPages.push(opened));
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (!["error", "warning"].includes(message.type())) return;
      const { url } = message.location();
      const value = message.text();
      if (url.startsWith(`${app}/api/`) && /\b401\b/.test(value)) return;
      const allowed404 = [app + privatePath, app + missingPath, projectApi(privatePath), projectApi(missingPath),
        `${app}/favicon.ico`, `${issuer}/favicon.ico`];
      if (allowed404.includes(url.split("?")[0]) && /\b404\b/.test(value)) return;
      errors.push(`${url.split("?")[0]} ${value}`);
    });

    const directEntry = viewport.width < 500 ? fieldPath : "/";
    assert.equal((await page.goto(app + directEntry)).status(), 200);
    await login(page, "r1-member", directEntry);
    if (directEntry !== "/") {
      await showPage(page, fieldPath, "Field Notes");
      await page.getByRole("navigation", { name: "Хлебные крошки" }).getByRole("link", { name: "Проекты" }).click();
    }
    await showCatalog(page);
    await page.screenshot({ path: join(evidenceDirectory, `catalog-${viewport.width}.png`) });

    await catalogSearch(page).fill("book");
    await showCatalog(page, "/?q=book");
    const bookRow = projectRow(page, /BookReader/);
    const bookPath = await bookRow.getAttribute("href");
    await bookRow.click();
    await showPage(page, bookPath, "BookReader");
    await page.screenshot({ path: join(evidenceDirectory, `project-${viewport.width}.png`) });
    await page.goBack();
    await showCatalog(page, "/?q=book");
    assert.equal(await catalogSearch(page).inputValue(), "book");
    await page.goForward();
    await showPage(page, bookPath, "BookReader");

    await page.getByRole("navigation", { name: "Разделы интерфейса" }).getByRole("link", { name: "Проекты", exact: true }).click();
    await showCatalog(page);
    assert.equal(await catalogSearch(page).inputValue(), "");
    await projectRow(page, /Field Notes/).click();
    await showPage(page, fieldPath, "Field Notes");
    await page.goBack();
    await showCatalog(page);
    await page.goForward();
    await showPage(page, fieldPath, "Field Notes");
    await page.getByRole("navigation", { name: "Хлебные крошки" }).getByRole("link", { name: "Проекты" }).click();
    await showCatalog(page);

    assert.equal((await page.goto(app + bookPath)).status(), 200);
    await showPage(page, bookPath, "BookReader");
    await page.getByRole("link", { name: "Промпты проекта", exact: true }).waitFor();
    const promptPath = `${bookPath}?prompts=project`;
    assert.equal((await page.goto(app + promptPath)).status(), 200);
    await showPage(page, promptPath, "Промпты проекта");
    await page.getByText("Создать промпт", { exact: true }).click();
    const draft = page.getByLabel("Текст промпта", { exact: true });
    await draft.fill("Черновик после повторной проверки");
    const permissionRefresh = page.waitForResponse(projectPromptPermissions(bookPath));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    assert.equal((await permissionRefresh).status(), 200);
    assert.equal(await draft.inputValue(), "Черновик после повторной проверки");

    const notFound = "Страница не найдена";
    const denied = [];
    for (const path of [privatePath, missingPath]) {
      assert.equal((await page.goto(app + path)).status(), 404);
      await showPage(page, path, notFound, "Проекты");
      assert.equal(await page.getByText("Private Archive", { exact: true }).count(), 0);
      const api = await page.evaluate(async (url) => {
        const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        return { status: response.status, text: await response.text() };
      }, projectApi(path));
      assert.equal(api.status, 404);
      denied.push({ api: api.text, page: await page.getByRole("main").innerText() });

      const deniedEditor = `${path}?prompts=project`;
      assert.equal((await page.goto(app + deniedEditor)).status(), 404);
      await showPage(page, deniedEditor, notFound, "Промпты проекта");
      assert.equal(await page.getByRole("main").innerText(), denied.at(-1).page);
    }
    assert.deepEqual(denied[0], denied[1]);
    assert.equal(extraPages.length, 0, "Navigation opened an extra tab or window");
    assert.deepEqual(errors, []);
    console.log(`R12_NAV_OK ${viewport.width}x${viewport.height} same_tab history direct_entry common_404 console_clear prompt_editor_direct draft_preserved scoped_prompt_requests`);
    await context.close();
  }
} finally {
  await browser.close();
}
