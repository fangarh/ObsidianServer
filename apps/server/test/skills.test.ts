import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { SkillReceipt } from "@project-memory/contracts/skills";
import { LocalSkillInstaller } from "../../../packages/cli/src/skills/LocalSkillInstaller.ts";
import { App } from "../src/bootstrap/App.ts";
import { createPool } from "../src/db/Pool.ts";

const database = process.env.R7_TEST_DATABASE_URL;
const origin = "https://memory.example.invalid";
const issuer = "https://identity.example.invalid";

test("R7 approval, worker permissions, upgrade and revocation", { skip: !database }, async (t) => {
  const schema = `skills_${randomBytes(8).toString("hex")}`;
  const url = new URL(database!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPool(url.href);
  await pool.query(`CREATE SCHEMA ${schema}`);
  const temp = await mkdtemp(join(tmpdir(), "project-memory-r7-test-"));
  t.after(async () => { await pool.query(`DROP SCHEMA ${schema} CASCADE`); await pool.end(); await rm(temp, { recursive: true, force: true }); });
  const app = await App.build({ databaseUrl: url.href,
    repositoryFixtureFile: fileURLToPath(new URL("../../../tools/r1-docker/repositories.json", import.meta.url)),
    identity: { issuer, appOrigin: origin, clientId: "fixture", clientSecret: "unused" } });
  t.after(() => app.close());

  async function seedProject() {
    const projectId = randomUUID();
    const userId = randomUUID();
    await pool.query("INSERT INTO app_users (id,issuer,subject) VALUES ($1::uuid,$2,$1::uuid::text)", [userId, issuer]);
    await pool.query(`
      INSERT INTO projects (id,name,description,status,repository_provider,repository_id,repository_name,repository_url,default_branch)
      VALUES ($1::uuid,'R7 fixture','','active','gitea',$1::uuid::text,'r7/fixture','https://gitea.example.invalid/r7/fixture','main')
    `, [projectId]);
    await pool.query("INSERT INTO project_memberships VALUES ($1,$2,'maintainer')", [projectId, userId]);
    return { projectId, userId, cookie: await session(userId) };
  }
  async function session(userId: string) {
    const token = randomBytes(32).toString("base64url");
    await pool.query("INSERT INTO app_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '20 minutes')",
      [createHash("sha256").update(token).digest(), userId]);
    return `__Host-project_memory_session=${token}`;
  }
  const { projectId, userId, cookie } = await seedProject();
  const other = await seedProject();
  const readerId = randomUUID();
  await pool.query("INSERT INTO app_users (id,issuer,subject) VALUES ($1,$2,'reader')", [readerId, issuer]);
  await pool.query("INSERT INTO project_memberships VALUES ($1,$2,'reader')", [projectId, readerId]);
  const reader = await session(readerId);
  const project = `/api/v1/projects/${projectId}`;
  const path = `${project}/skills`;
  const browser = { cookie, origin };

  async function request(url: string, method: "GET" | "POST" | "PUT" | "DELETE", status: number, body?: object,
    headers: Record<string, string> = browser) {
    const response = await app.inject({ url, method, headers, payload: body });
    assert.equal(response.statusCode, status, `${method} ${url}: ${response.body}`);
    return response.body ? response.json() : null;
  }
  const preview = (version: string, skillId = "project-memory-ci") =>
    request(`${path}/preview`, "POST", 200, { skillId, version });
  const installationPath = (id: string) => `${path}/installations/${id}`;
  const approve = (id: string, manifestHash: string, status = 200) =>
    request(`${installationPath(id)}/approval`, "PUT", status, { manifestHash });
  const activate = (id: string, status = 200) => request(`${installationPath(id)}/activation`, "PUT", status);
  const grant = (installationId: string, status = 201, documentKey?: string) =>
    request(`${path}/ci-grants`, "POST", status, { installationId, documentKey });
  const runInput = (installationId: string, version: string) =>
    ({ projectId, installationId, version, skillId: "project-memory-ci", profile: `project-memory-ci.${version}` });
  const run = (input: object, token: string, status = 200) =>
    request("/api/v1/ci/skills/run", "POST", status, input, { authorization: `Bearer ${token}` });

  assert.equal((await request(path, "GET", 200)).versions.length, 3);
  assert.equal((await request(path, "GET", 200, undefined, { cookie: reader })).canManage, false);
  await request(path, "GET", 404, undefined, { cookie: other.cookie });
  await request(`${path}/preview`, "POST", 403, { skillId: "project-memory-ci", version: "1.0.0" }, { cookie: reader, origin });
  await request(`${path}/preview`, "POST", 403, { skillId: "project-memory-ci", version: "1.0.0" }, { cookie });
  const markdown = "# Fixture\n\n```mermaid\nflowchart LR\n  A --> B\n```";
  const published = await request(`${project}/documents/architecture`, "PUT", 201, {
    kind: "architecture", markdown, expectedRevisionId: null, origin: "manual",
    state: { role: "fact", verification: "unverified" }, sources: [], codeSymbols: [],
  });
  const first = await preview("1.0.0");
  const firstId = first.installation.id;
  const equivalent = await Promise.all([preview("1.0.0"), preview("1.0.0")]);
  assert(equivalent.every(({ installation }) => installation.id === firstId));
  await activate(firstId, 409);
  await grant(firstId, 403);
  await approve(firstId, "0".repeat(64), 409);
  assert.equal((await approve(firstId, first.installation.manifestHash)).approvedBy, userId);
  await grant(firstId, 403);
  await activate(firstId);
  assert.equal((await activate(firstId)).id, firstId);
  assert.equal((await preview("1.0.0")).installation.id, firstId);
  await grant(firstId, 403, "architecture");
  const firstGrant = await grant(firstId);
  const firstInput = runInput(firstId, "1.0.0");
  const firstRun = (await run(firstInput, firstGrant.token)).result;
  assert.deepEqual(firstRun, { documents: [{ key: "architecture", kind: "architecture", currentRevisionId: published.revision.id }], truncated: false });
  await run({ ...firstInput, projectId: other.projectId }, firstGrant.token, 403);
  await run({ ...firstInput, skillId: "obsidian-project-memory" }, firstGrant.token, 403);

  const second = await preview("1.1.0");
  const secondId = second.installation.id;
  const secondInput = runInput(secondId, "1.1.0");
  assert.deepEqual(second.added, ["memory:read"]);
  assert.equal(second.installation.state, "pending");
  await grant(secondId, 403, "architecture");
  await run(secondInput, firstGrant.token, 403);
  await run(firstInput, firstGrant.token);
  await approve(secondId, second.installation.manifestHash);
  await activate(secondId);
  await run(firstInput, firstGrant.token, 403);
  await grant(secondId, 403);
  const secondGrant = await grant(secondId, 201, "architecture");
  const secondRun = (await run(secondInput, secondGrant.token)).result;
  assert.deepEqual(secondRun.document, { key: "architecture", revisionId: published.revision.id, markdown });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const tokenFile = join(temp, "grant");
  const inputFile = join(temp, "request.json");
  await writeFile(tokenFile, secondGrant.token);
  await writeFile(inputFile, JSON.stringify(secondInput));
  const { stdout } = await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL("../../worker/src/skills/ci-skill.ts", import.meta.url)), inputFile,
  ], { env: { ...process.env, R7_PLATFORM_URL: address, R7_SKILL_TOKEN_FILE: tokenFile, R7_DISPOSABLE_HTTP: "1" } });
  assert.deepEqual(JSON.parse(stdout).result, secondRun);
  await request(`${path}/ci-grants/${secondGrant.id}`, "DELETE", 204);
  await run(secondInput, secondGrant.token, 403);
  const stillActiveGrant = await grant(secondId, 201, "architecture");
  const pendingDowngrade = await preview("1.0.0");
  await request(installationPath(secondId), "DELETE", 204);
  await request(installationPath(secondId), "DELETE", 204);
  await run(secondInput, stillActiveGrant.token, 403);
  await approve(pendingDowngrade.installation.id, pendingDowngrade.installation.manifestHash, 409);
  assert.equal((await request(path, "GET", 200)).installations.find(({ id }: { id: string }) => id === secondId).state, "revoked");
  assert.notEqual((await preview("1.1.0")).installation.id, secondId);

  const local = await preview("1.0.0", "obsidian-project-memory");
  await approve(local.installation.id, local.installation.manifestHash);
  const receipt = SkillReceipt.parse({ manifest: local.manifest, installation: await activate(local.installation.id) });
  await grant(local.installation.id, 403);
  const workspace = join(temp, "workspace");
  const vault = join(temp, "vault");
  await mkdir(workspace);
  await mkdir(join(vault, ".obsidian"), { recursive: true });
  const installer = new LocalSkillInstaller();
  await assert.rejects(() => installer.verify(receipt, workspace, workspace), /Obsidian vault/);
  await assert.rejects(() => installer.verify({ ...receipt, manifest: { ...receipt.manifest, sha256: "0".repeat(64) } }, workspace, vault), /exact version/);
  const { confirmation } = await installer.verify(receipt, workspace, vault);
  await assert.rejects(() => installer.install(receipt, workspace, vault, "wrong"), /exact installation/);
  const [installed, repeated] = await Promise.all([
    installer.install(receipt, workspace, vault, confirmation), installer.install(receipt, workspace, vault, confirmation),
  ]);
  assert.deepEqual(installed, repeated);
  assert.equal(installed.projectId, projectId);
  assert.equal((await installer.verify(receipt, workspace, vault)).status, "installed");
  const localReceiptFile = join(temp, "skill-receipt.json");
  await writeFile(localReceiptFile, JSON.stringify(receipt));
  const localCli = fileURLToPath(new URL("../../../packages/cli/src/skills/skills-cli.ts", import.meta.url));
  async function localCommand(action: "verify" | "remove") {
    const args = [localCli, "local", action, localReceiptFile, workspace, vault];
    if (action === "remove") args.push("--confirm", confirmation);
    const result = await promisify(execFile)(process.execPath, args);
    return JSON.parse(result.stdout);
  }
  assert.equal((await localCommand("verify")).status, "installed");
  await request(installationPath(receipt.installation.id), "DELETE", 204);
  assert.equal((await localCommand("remove")).status, "missing");
  assert.equal((await installer.verify(receipt, workspace, vault)).status, "missing");
});
