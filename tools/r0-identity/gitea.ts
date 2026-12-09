import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { repositoryLocator } from "./repository.ts";
import type { MetadataSource } from "./repository.ts";

const owner = "synthetic";
const giteaRepository = z.object({
  id: z.int().positive(),
  full_name: repositoryLocator,
  html_url: z.url(),
  default_branch: z.string().min(1),
  private: z.literal(true),
});
const branch = z.object({ commit: z.object({ id: z.string().regex(/^[a-f0-9]{40}$/) }) });

async function localPort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((complete, fail) => socket.close((error) => error ? fail(error) : complete()));
  return address.port;
}

export async function startGitea(
  executable: string, directory: string, { certFile, keyFile }: { certFile: string; keyFile: string },
) {
  const binary = resolve(executable);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GITEA/i.test(name)));
  const config = join(directory, "app.ini");
  const cli = ["--work-path", directory, "--custom-path", join(directory, "custom"), "--config", config];
  const port = await localPort();
  const origin = `https://127.0.0.1:${port}`;
  await writeFile(config, `RUN_MODE = prod
[server]
PROTOCOL = https
HTTP_ADDR = 127.0.0.1
HTTP_PORT = ${port}
ROOT_URL = ${origin}/
DOMAIN = 127.0.0.1
CERT_FILE = ${certFile}
KEY_FILE = ${keyFile}
DISABLE_SSH = true
OFFLINE_MODE = true
[database]
DB_TYPE = sqlite3
PATH = data/gitea.db
[repository]
ROOT = repositories
DEFAULT_BRANCH = main
[security]
INSTALL_LOCK = true
[service]
DISABLE_REGISTRATION = true
[actions]
ENABLED = false
[cron.update_checker]
ENABLED = false
[log]
MODE = console
LEVEL = warn
`);
  const server = spawn(binary, [...cli, "web"], { cwd: directory, env, windowsHide: true });
  let diagnostics = "";
  const collect = (chunk: Buffer | Error) => { diagnostics = (diagnostics + chunk.toString()).slice(-8000); };
  server.stdout.on("data", collect);
  server.stderr.on("data", collect);
  server.on("error", collect);
  let stopped = false;
  const closed = new Promise<void>((complete) => server.once("close", () => {
    stopped = true;
    complete();
  }));
  async function close() {
    if (!stopped) server.kill();
    await closed;
  }

  const api = giteaApi(origin);
  try {
    let version: string | undefined;
    const deadline = Date.now() + 30_000;
    while (!stopped && Date.now() < deadline) {
      const response = await api("/version").catch(() => undefined);
      if (response?.ok) {
        version = z.object({ version: z.string().min(1) }).parse(await response.json()).version;
        break;
      }
      await response?.body?.cancel();
      await delay(250);
    }
    assert.ok(version, `Gitea did not start on loopback. ${diagnostics}`);

    const password = randomBytes(24).toString("base64url");
    const createUser = spawnSync(binary, [
      ...cli, "admin", "user", "create", "--username", owner, "--password", password,
      "--email", "synthetic@example.invalid", "--must-change-password=false", "--admin",
    ], { cwd: directory, env, windowsHide: true, timeout: 15_000, encoding: "utf8" });
    if (createUser.error) throw createUser.error;
    assert.equal(createUser.status, 0, createUser.stderr.replaceAll(password, "[redacted]"));
    return await connectGiteaFixture(origin, password, close);
  } catch (error) {
    await close();
    throw error;
  }
}

function giteaApi(origin: string) {
  return function api(path: string, authorization?: string, method = "GET", data?: object) {
    return fetch(`${origin}/api/v1${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(authorization ? { Authorization: authorization } : {}),
        ...(data === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
      redirect: "manual",
      signal: AbortSignal.timeout(3_000),
    });
  };
}

async function json(response: Response, expected: number): Promise<unknown> {
  const body = await response.text();
  assert.equal(response.status, expected, `Gitea ${response.url}: ${body}`);
  return JSON.parse(body);
}

export async function connectGiteaFixture(origin: string, password: string, stop = async () => {}) {
  const api = giteaApi(origin);
  const basic = `Basic ${Buffer.from(`${owner}:${password}`).toString("base64")}`;
  const tokenIds: number[] = [];
  async function close() {
    try {
      for (const id of tokenIds) {
        const response = await api(`/users/${owner}/tokens/${id}`, basic, "DELETE");
        assert.equal(response.status, 204, "Gitea token cleanup");
      }
    } finally {
      await stop();
    }
  }
  try {
    const { version } = z.object({ version: z.string().min(1) }).parse(await json(await api("/version"), 200));
    async function token(scope: "read:repository" | "write:repository") {
      const name = `r0-identity-${randomBytes(8).toString("hex")}`;
      const response = await api(`/users/${owner}/tokens`, basic, "POST", { name, scopes: [scope] });
      assert.equal(response.status, 201, `Gitea token creation for ${scope}`);
      const { id, sha1 } = z.object({ id: z.int().positive(), sha1: z.string().min(1) }).parse(await response.json());
      tokenIds.push(id);
      return `token ${sha1}`;
    }
    const writer = await token("write:repository");
    const reader = await token("read:repository");

    async function create(name: string) {
      const response = await api("/user/repos", basic, "POST", {
        name, private: true, auto_init: true, default_branch: "main",
      });
      giteaRepository.parse(await json(response, 201));
    }
    function repositoryRequest(locator: string, authorization?: string, method = "GET", data?: object) {
      return api(`/repos/${repositoryLocator.parse(locator)}`, authorization, method, data);
    }
    async function getRepository(locator: string) {
      const response = await repositoryRequest(locator, reader);
      if (!response.ok) {
        await response.body?.cancel();
        return { status: response.status };
      }
      const record = giteaRepository.parse(await json(response, 200));
      assert.equal(record.full_name, locator);
      assert.equal(record.html_url, new URL(locator, origin).href);
      return { status: response.status, record };
    }
    const source: MetadataSource = {
      provider: "gitea",
      async resolve(locator) {
        const { status, record } = await getRepository(locator);
        return {
          status,
          metadata: record && {
            provider: "gitea",
            repositoryId: String(record.id),
            name: record.full_name,
            url: record.html_url,
            defaultBranch: record.default_branch,
          },
        };
      },
    };
    async function head(locator: string) {
      const response = await api(`/repos/${repositoryLocator.parse(locator)}/branches/main`, reader);
      return branch.parse(await json(response, 200)).commit.id;
    }
    const before = `${owner}/book-before`;
    const after = `${owner}/book-after`;
    const other = `${owner}/other`;
    if (!(await getRepository(before)).record) {
      if ((await getRepository(after)).record) {
        const restored = await repositoryRequest(after, writer, "PATCH", { name: "book-before" });
        giteaRepository.parse(await json(restored, 200));
      } else {
        await create("book-before");
      }
    }
    if (!(await getRepository(other)).record) await create("other");
    const bookBefore = await getRepository(before);
    assert.ok(bookBefore.record);
    const otherBefore = await getRepository(other);
    assert.ok(otherBefore.record);
    const originalHead = await head(before);
    const anonymous = await repositoryRequest(before);
    assert.ok([401, 403, 404].includes(anonymous.status), `Private repository exposed: ${anonymous.status}`);
    await anonymous.body?.cancel();

    return {
      close,
      source,
      beforeId: String(bookBefore.record.id),
      otherId: String(otherBefore.record.id),
      async rename() {
        const rejected = await repositoryRequest(before, reader, "PATCH", { name: "book-after" });
        assert.equal(rejected.status, 403);
        await rejected.body?.cancel();
        const response = await repositoryRequest(before, writer, "PATCH", { name: "book-after" });
        const renamed = giteaRepository.parse(await json(response, 200));
        const bookAfter = await getRepository(after);
        assert.ok(bookAfter.record);
        assert.equal(renamed.id, bookAfter.record.id);
        assert.equal(bookAfter.record.id, bookBefore.record.id);
        assert.equal(bookAfter.record.default_branch, bookBefore.record.default_branch);
        assert.equal(await head(after), originalHead);
        const old = await getRepository(before);
        assert.ok([301, 302, 307, 308, 404].includes(old.status), `Old locator still resolves directly: ${old.status}`);
        return {
          version, origin,
          before: bookBefore.record,
          after: bookAfter.record,
          beforeStatus: bookBefore.status,
          afterStatus: bookAfter.status,
          head: originalHead,
          anonymousStatus: anonymous.status,
          readOnlyRenameStatus: rejected.status,
          renameStatus: response.status,
          oldLocatorStatus: old.status,
        };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
