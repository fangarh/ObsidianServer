import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RepositoryBinding } from "@project-memory/contracts/ids";
import { ProjectError } from "../src/access/ProjectAccessPolicy.ts";
import { App } from "../src/bootstrap/App.ts";
import { migrate } from "../src/db/Migrations.ts";
import { createPool } from "../src/db/Pool.ts";
import type { Project } from "../src/projects/Project.ts";
import { ProjectRepository } from "../src/projects/ProjectRepository.ts";
import { ProjectService } from "../src/projects/ProjectService.ts";
import { repositoryFixture } from "../src/projects/RepositoryMetadata.ts";

const database = process.env.R1_PROJECTS_TEST_DATABASE_URL;
const issuer = "https://issuer.example.invalid";
const origin = "https://app.example.invalid";
const projects = "/api/v1/projects";

test("R1 projects over HTTP with persisted sessions and PostgreSQL", {
  skip: database ? false : "Set R1_PROJECTS_TEST_DATABASE_URL to a local test database",
}, async (t) => {
  assert.ok(database);
  const schema = `projects_test_${randomBytes(8).toString("hex")}`;
  const directory = await mkdtemp(join(tmpdir(), "r1-projects-"));
  const fixture = join(directory, "repositories.json");
  const management = createPool(database);
  const url = new URL(database);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPool(url.href);
  let app: Awaited<ReturnType<typeof App.build>> | undefined;

  t.after(async () => {
    try {
      await app?.close();
      await pool.end();
      await management.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await management.end();
      await rm(directory, { recursive: true, force: true });
    }
  });

  const book = {
    provider: "github",
    locator: "demo/bookreader",
    repositoryId: "1001",
    name: "BookReader",
    url: "https://example.invalid/demo/bookreader",
    defaultBranch: "main",
    projectName: "BookReader",
    description: "Читалка книг.",
    status: "active",
  };
  const notes = {
    ...book, provider: "gitlab", locator: "demo/field/notes", name: "Field Notes",
    url: "https://example.invalid/demo/field/notes", projectName: "Field Notes", description: "Журнал наблюдений.",
  };
  await writeFile(fixture, JSON.stringify([book, notes]));
  await management.query(`CREATE SCHEMA ${schema}`);
  const migrationNames = (await readdir(new URL("../migrations/", import.meta.url)))
    .filter((name) => name.endsWith(".sql")).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  const migrationRuns = await Promise.all([migrate(pool), migrate(pool), migrate(pool)]);
  assert.deepEqual(migrationRuns.filter((run) => run.length), [migrationNames]);

  app = await App.build({
    databaseUrl: url.href,
    repositoryFixtureFile: fixture,
    identity: { issuer, appOrigin: origin, clientId: "project-tests", clientSecret: "project-tests" },
  });
  const server = await app.listen({ host: "127.0.0.1", port: 0 });

  async function persistedSession(subject: string) {
    const userId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(token).digest();
    await pool.query("INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, $3)", [userId, issuer, subject]);
    await pool.query(`
      INSERT INTO app_sessions (token_hash, user_id, expires_at)
      VALUES ($1, $2, statement_timestamp() + interval '10 minutes')
    `, [hash, userId]);
    return { userId, cookie: `__Host-project_memory_session=${token}` };
  }
  const admin = await persistedSession("r1-admin");
  const member = await persistedSession("r1-member");
  const outsider = await persistedSession("r1-outsider");
  type Session = Awaited<ReturnType<typeof persistedSession>>;
  await pool.query("INSERT INTO app_platform_admin (issuer, subject) VALUES ($1, $2)", [issuer, "r1-admin"]);

  function request(
    path: string, session?: Session,
    method: "GET" | "POST" | "PUT" | "DELETE" = "GET", payload?: unknown, requestOrigin = origin,
  ) {
    const headers: Record<string, string> = { Origin: requestOrigin };
    if (session) headers.Cookie = session.cookie;
    if (payload !== undefined) headers["Content-Type"] = "application/json";
    return fetch(`${server}${path}`, {
      method, headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000),
    });
  }

  const summary = ({ id, name, description, status }: Project) => ({ id, name, description, status });
  const bookRegistration = { provider: book.provider, locator: book.locator, maintainerUserId: member.userId };
  const platformProjects = "/api/v1/platform/projects";
  assert.deepEqual(await (await request("/health/ready")).json(), { status: "ready" });
  assert.equal((await request(projects)).status, 401);
  const signedOut = await request("/api/v1/session");
  assert.equal(signedOut.status, 401);
  assert.deepEqual(await signedOut.json(), { error: "Sign in required" });
  assert.deepEqual(await (await request("/api/v1/session", admin)).json(), {
    userId: admin.userId, platformAdmin: true,
  });
  assert.equal((await request(projects, member, "POST", bookRegistration)).status, 403);
  assert.equal((await request(projects, admin, "POST", bookRegistration, "https://other.invalid")).status, 403);
  assert.equal((await request(projects, admin, "POST", { ...bookRegistration, repositoryId: book.repositoryId })).status, 400);
  assert.equal((await request(projects, admin, "POST", { ...bookRegistration, locator: "demo/unknown" })).status, 422);
  assert.equal((await request(projects, admin, "POST", { ...bookRegistration, maintainerUserId: randomUUID() })).status, 422);

  const concurrent = await Promise.all(Array.from({ length: 10 }, (_, index) =>
    request(projects, admin, "POST", { ...bookRegistration, maintainerUserId: index % 2 ? member.userId : outsider.userId })));
  assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
  const registered = await Promise.all(concurrent.map((response) => response.json() as Promise<Project>));
  const [bookProject] = registered;
  for (const result of registered) assert.deepEqual(result, bookProject);
  assert.equal(RepositoryBinding.parse(bookProject.repository).repositoryId, book.repositoryId);
  const bookPath = `${projects}/${bookProject.id}`;
  const missingPath = `${projects}/${randomUUID()}`;
  const hidden = await request(bookPath, admin);
  const missing = await request(missingPath, admin);
  assert.equal(hidden.status, 404);
  assert.equal(missing.status, 404);
  const missingBody = await missing.text();
  assert.equal(await hidden.text(), missingBody);
  assert.deepEqual(await (await request(projects, admin)).json(), []);
  const { rows: [initial], rowCount } = await pool.query<{ user_id: string; role: string }>(
    "SELECT user_id, role FROM project_memberships WHERE project_id = $1", [bookProject.id],
  );
  assert.equal(rowCount, 1);
  assert.equal(initial.role, "maintainer");
  const [current, alternate] = initial.user_id === member.userId ? [member, outsider] : [outsider, member];
  assert.deepEqual(await (await request(`${projects}?q=READER`, current)).json(), [summary(bookProject)]);
  assert.deepEqual(await (await request(`${projects}?q=%25`, current)).json(), []);
  assert.deepEqual(await (await request(bookPath, current)).json(), bookProject);

  function pauseAfterReadingBinding() {
    const snapshotRead = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const source = repositoryFixture(fixture);
    let firstRead = true;
    const service = new ProjectService(new ProjectRepository(pool), {
      async resolve(selector) {
        const snapshot = await source.resolve(selector);
        if (firstRead) {
          firstRead = false;
          snapshotRead.resolve();
          await resume.promise;
        }
        return snapshot;
      },
    });
    const result = service.register(
      { userId: admin.userId, platformAdmin: true }, { provider: "github", locator: book.locator }, alternate.userId,
    );
    const paused = Promise.race([
      snapshotRead.promise,
      result.then(() => assert.fail("Registration should pause after reading its first snapshot")),
    ]);
    return { snapshotRead: paused, resume: resume.resolve, result };
  }

  const refreshed = {
    ...book, name: "BookReader Revised", projectName: "BookReader Revised",
    url: "https://example.invalid/demo/bookreader-revised",
  };
  const refreshedProject = {
    ...bookProject, name: refreshed.projectName,
    repository: { ...bookProject.repository, name: refreshed.name, url: refreshed.url },
  };
  await t.test("an earlier registration cannot overwrite freshly committed metadata", async () => {
    const earlier = pauseAfterReadingBinding();
    try {
      await earlier.snapshotRead;
      await writeFile(fixture, JSON.stringify([refreshed, notes]));
      const later = await request(projects, admin, "POST", bookRegistration);
      assert.equal(later.status, 200);
      assert.deepEqual(await later.json(), refreshedProject);
    } finally {
      earlier.resume();
    }

    assert.deepEqual(await earlier.result, { created: false, project: refreshedProject });
    assert.deepEqual(await (await request(bookPath, current)).json(), refreshedProject);
    assert.equal((await request(bookPath, alternate)).status, 404);
    assert.deepEqual((await pool.query(
      "SELECT user_id, role FROM project_memberships WHERE project_id = $1", [bookProject.id],
    )).rows, [initial]);
  });

  await t.test("a locator reassigned while registration is pending cannot change its binding", async () => {
    const pending = pauseAfterReadingBinding();
    try {
      await pending.snapshotRead;
      await writeFile(fixture, JSON.stringify([{ ...refreshed, repositoryId: "1003" }, notes]));
    } finally {
      pending.resume();
    }
    await assert.rejects(pending.result, (error) =>
      error instanceof ProjectError && error.statusCode === 422 && error.message === "Unconfirmed repository binding");
    assert.deepEqual(await (await request(bookPath, current)).json(), refreshedProject);
    assert.deepEqual((await pool.query("SELECT repository_id FROM projects")).rows, [{ repository_id: book.repositoryId }]);
  });

  const rename = {
    ...book, locator: "demo/reader", name: "Reader Repository", projectName: "Reader", defaultBranch: "stable",
    description: "Обновлённое описание.", url: "https://example.invalid/demo/reader",
  };
  await writeFile(fixture, JSON.stringify([rename, notes]));
  const repeated = await request(projects, admin, "POST", {
    provider: rename.provider, locator: rename.locator, maintainerUserId: alternate.userId,
  });
  assert.equal(repeated.status, 200);
  const renamed = await repeated.json() as Project;
  assert.equal(renamed.id, bookProject.id);
  assert.equal(renamed.name, rename.projectName);
  assert.equal(renamed.description, rename.description);
  assert.equal(renamed.repository.url, rename.url);
  assert.equal(renamed.repository.name, rename.name);
  assert.equal(renamed.repository.version, 2);
  assert.equal((await request(bookPath, alternate)).status, 404);
  assert.deepEqual(await (await request(bookPath, current)).json(), renamed);
  assert.deepEqual(await (await request(projects, admin)).json(), []);

  const second = await request(projects, admin, "POST", {
    provider: notes.provider, locator: notes.locator, maintainerUserId: admin.userId,
  });
  assert.equal(second.status, 201);
  const notesProject = await second.json() as Project;
  assert.notEqual(notesProject.id, bookProject.id);
  const notesPath = `${projects}/${notesProject.id}`;
  const memberPath = `${notesPath}/members/${current.userId}`;
  const notesSettings = `${notesPath}/members`;
  const notesHistory = `${platformProjects}/${notesProject.id}/maintainer/history`;
  const bookSettings = `${bookPath}/members`;

  assert.equal((await request(platformProjects)).status, 401);
  assert.equal((await request(platformProjects, current)).status, 403);
  const assignments = await request(platformProjects, admin);
  assert.equal(assignments.headers.get("cache-control"), "no-store");
  assert.deepEqual(await assignments.json(), [
    { projectId: renamed.id, projectName: renamed.name, maintainerUserId: current.userId },
    { projectId: notesProject.id, projectName: notesProject.name, maintainerUserId: admin.userId },
  ].sort((a, b) => a.projectName.localeCompare(b.projectName)));
  assert.deepEqual(await (await request(`${bookPath}/permissions`, current)).json(), { canManageMembers: true });
  assert.equal((await request(bookSettings, admin)).status, 404);
  assert.equal(await (await request(bookSettings, admin)).text(), missingBody);
  assert.equal((await request(`${bookPath}/search?q=reader`, admin)).status, 404);
  assert.equal((await request(notesSettings, current)).status, 404);
  assert.equal(await (await request(notesSettings, current)).text(), missingBody);
  assert.equal((await request(notesHistory, current)).status, 403);
  assert.equal((await request(`${platformProjects}/${renamed.id}/maintainer`, current, "PUT", {
    expectedMaintainerUserId: current.userId, maintainerUserId: alternate.userId,
  })).status, 403);

  assert.equal((await request(memberPath, admin, "PUT", { role: "reader" })).status, 204);
  assert.equal((await request(memberPath, admin, "PUT", { role: "reader" })).status, 204);
  assert.deepEqual(await (await request(`${notesPath}/permissions`, current)).json(), { canManageMembers: false });
  assert.equal((await request(notesSettings, current)).status, 403);
  assert.equal((await request(`${notesPath}/members/${alternate.userId}`, current, "PUT", { role: "commenter" })).status, 403);
  assert.equal((await request(memberPath, admin, "PUT", { role: "maintainer" })).status, 400);
  assert.equal((await request(memberPath, admin, "PUT", { role: "reader", actorUserId: current.userId })).status, 400);
  assert.equal((await request(memberPath, admin, "PUT", { role: "commenter" }, "https://other.invalid")).status, 403);
  assert.equal((await request(memberPath, admin, "PUT", { role: "commenter" })).status, 204);
  assert.equal((await request(notesSettings, current)).status, 403);
  assert.equal((await request(memberPath, current, "DELETE")).status, 403);
  const role = await pool.query<{ role: string }>(
    "SELECT role FROM project_memberships WHERE project_id = $1 AND user_id = $2", [notesProject.id, current.userId],
  );
  assert.equal(role.rows[0].role, "commenter");
  assert.equal((await request(`${bookPath}/members/${alternate.userId}`, admin, "PUT", { role: "reader" })).status, 404);
  assert.equal((await request(`${bookPath}/members/${current.userId}`, current, "DELETE")).status, 409);

  assert.equal((await request(memberPath, admin, "DELETE")).status, 204);
  assert.equal((await request(memberPath, admin, "DELETE")).status, 204);
  const revoked = await request(notesPath, current);
  assert.equal(revoked.status, 404);
  assert.equal(await revoked.text(), missingBody);
  assert.deepEqual(await (await request(projects, current)).json(), [summary(renamed)]);
  assert.equal((await request(`${notesPath}/search?q=notes`, current)).status, 404);
  assert.equal((await request(`${notesPath}/documents`, current)).status, 404);
  assert.equal(await (await request(notesSettings, current)).text(), missingBody);
  const notesAccess = await (await request(notesSettings, admin)).json();
  assert.deepEqual(notesAccess.members, [{ userId: admin.userId, role: "maintainer" }]);
  function transitions(events: {
    actorUserId: string; userId: string; previousRole: string | null; role: string | null; recordedAt: string;
  }[]) {
    return events.map(({ actorUserId, userId, previousRole, role, recordedAt }) => {
      assert.ok(Number.isFinite(Date.parse(recordedAt)));
      return [actorUserId, userId, previousRole, role];
    });
  }
  assert.deepEqual(transitions(notesAccess.history), [
    [admin.userId, current.userId, "commenter", null],
    [admin.userId, current.userId, "reader", "commenter"],
    [admin.userId, current.userId, null, "reader"],
    [admin.userId, admin.userId, null, "maintainer"],
  ]);
  assert.deepEqual(transitions(await (await request(notesHistory, admin)).json()), [
    [admin.userId, admin.userId, null, "maintainer"],
  ]);

  const swap = { expectedMaintainerUserId: current.userId, maintainerUserId: admin.userId };
  const unauthorizedSwap = await request(`${bookPath}/maintainer`, current, "PUT", swap);
  assert.equal(unauthorizedSwap.status, 403);
  const hiddenSwap = await request(`${bookPath}/maintainer`, alternate, "PUT", swap);
  assert.equal(hiddenSwap.status, 404);
  assert.equal(await hiddenSwap.text(), missingBody);
  assert.equal((await request(`${bookPath}/members/${admin.userId}`, current, "PUT", { role: "reader" })).status, 204);
  assert.equal((await request(`${bookPath}/members/${alternate.userId}`, current, "PUT", { role: "commenter" })).status, 204);
  const swaps = await Promise.all([
    request(`${platformProjects}/${renamed.id}/maintainer`, admin, "PUT", swap),
    request(`${bookPath}/maintainer`, admin, "PUT", { ...swap, maintainerUserId: alternate.userId }),
  ]);
  assert.deepEqual(swaps.map((response) => response.status).sort(), [204, 409]);
  const [winner, loser] = swaps[0].status === 204 ? [admin, alternate] : [alternate, admin];
  assert.deepEqual(await (await request(bookPath, winner)).json(), renamed);
  assert.equal((await request(bookPath, loser)).status, 200);
  assert.equal((await request(bookSettings, loser)).status, 403);
  const replaced = await request(bookPath, current);
  assert.equal(replaced.status, 404);
  assert.equal(await replaced.text(), missingBody);
  assert.deepEqual(await (await request(projects, current)).json(), []);
  const bookAudit = await (await request(`${platformProjects}/${renamed.id}/maintainer/history`, admin)).json();
  assert.deepEqual(transitions(bookAudit.slice(0, 2)), [
    [admin.userId, winner.userId, null, "maintainer"],
    [admin.userId, current.userId, "maintainer", null],
  ]);
  const winnerAccess = await (await request(bookSettings, winner)).json();
  assert.deepEqual(transitions(winnerAccess.history.slice(0, 2)), [
    [admin.userId, winner.userId, winner === admin ? "reader" : "commenter", "maintainer"],
    [admin.userId, current.userId, "maintainer", null],
  ]);
  assert.deepEqual(await migrate(pool), []);

  await t.test("storage failures produce a stable public error in every route scope", async () => {
    await pool.query("ALTER TABLE app_sessions RENAME TO unavailable_sessions");
    try {
      for (const path of ["/api/v1/session", projects]) {
        const response = await request(path, admin);
        assert.equal(response.status, 500);
        assert.equal(response.headers.get("Cache-Control"), "no-store");
        assert.deepEqual(await response.json(), { error: "Internal server error" });
      }
      const readiness = await request("/health/ready");
      assert.equal(readiness.status, 503);
      assert.deepEqual(await readiness.json(), { status: "unavailable" });
    } finally {
      await pool.query("ALTER TABLE unavailable_sessions RENAME TO app_sessions");
    }
    assert.equal((await request("/health/ready")).status, 200);
    assert.equal((await request("/api/v1/session", admin)).status, 200);
  });
});
