import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import pg from "pg";
import { DocumentComment, DocumentRevision, DocumentWriteResult } from "@project-memory/contracts/knowledge";
import type { DocumentWrite } from "@project-memory/contracts/knowledge";
import { architectureKey, bookId, demoDocuments, hiddenId, oldQuote } from "./demo.ts";
import { measureCorpus } from "./postgres-corpus.ts";
import { database, grantRuntime, provisionDatabase, roles, verifyRuntimePermissions } from "./postgres-recovery.ts";
import { startDemo } from "./server.ts";
import { openStore } from "./store.ts";
import { tempDirectory } from "./temp-directory.ts";

const [binPath, openssl, ...extra] = process.argv.slice(2);
if (!binPath || extra.length) {
  throw new Error("Usage: npm run r0:postgres -- <PostgreSQL bin directory> [OpenSSL executable]");
}
const bin = await realpath(binPath);
const host = "127.0.0.1";
const appName = "r0_demo_app";
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => /^(path|systemroot|windir|comspec|temp|tmp|pathext|ld_library_path)$/i.test(key)));
const authorization = "Bearer r0-demo-read";
const editor = "Bearer r0-demo-edit";
const path = `/projects/${bookId}/documents/${architectureKey}`;
const deniedPath = `/projects/${hiddenId}/documents/${architectureKey}`;
const projects = [{ id: bookId, name: "BookReader" }];

async function availablePort() {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, host, resolve);
  });
  const bound = listener.address();
  assert.ok(bound && typeof bound !== "string");
  await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return bound.port;
}

type Role = keyof typeof roles;
type Cluster = { data: string; log: string; port: number; passwords: Record<Role, string> };
const clusters: Cluster[] = [];
const directory = await tempDirectory("postgres");
const caPath = join(directory.path, "ca.crt");
const certPath = join(directory.path, "server.crt");
const keyPath = join(directory.path, "server.key");
const backupDirectory = join(directory.path, "backup");
const dumpPath = join(backupDirectory, "database.dump");
const clients = new Set<pg.Client>();
const apps = new Set<Awaited<ReturnType<typeof startDemo>>>();
const mcpEvents: object[] = [];
let certificate: { ca: string; cert: string; key: string } | undefined;
let originalCAs: string[] | undefined;

function command(tool: string, args: string[], connection?: { cluster: Cluster; role: Role }) {
  const executable = join(bin, process.platform === "win32" ? `${tool}.exe` : tool);
  const commandEnv = connection ? {
    ...env, PGHOST: host, PGPORT: String(connection.cluster.port),
    PGUSER: roles[connection.role], PGPASSWORD: connection.cluster.passwords[connection.role],
    PGSSLMODE: certificate ? "verify-full" : "disable",
    ...(certificate && { PGSSLROOTCERT: caPath }),
  } : env;
  return execFileSync(executable, args, {
    env: commandEnv, encoding: "utf8", timeout: 45_000, windowsHide: true,
    // On Windows a detached postgres can inherit pg_ctl's pipes after pg_ctl exits.
    stdio: tool === "pg_ctl" ? "ignore" : ["ignore", "pipe", "pipe"],
  });
}

function control(cluster: Cluster, action: "start" | "stop" | "restart") {
  command("pg_ctl", [action, "-D", cluster.data, "-l", cluster.log, "-w", "-t", "20",
    ...(action === "start" ? [] : ["-m", "fast"])]);
}

function running(cluster: Cluster) {
  try {
    command("pg_ctl", ["status", "-D", cluster.data]);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 3) return false;
    throw error;
  }
}

async function initializeCluster(name: "source" | "target") {
  const cluster: Cluster = {
    port: await availablePort(), data: join(directory.path, `${name}-data`), log: join(directory.path, `${name}.log`),
    passwords: { admin: newPassword(), migration: newPassword(), runtime: newPassword() },
  };
  const passwordFile = join(directory.path, `${name}-password`);
  await writeFile(passwordFile, cluster.passwords.admin + "\n", { mode: 0o600 });
  command("initdb", ["-D", cluster.data, "-U", roles.admin, "--auth=scram-sha-256", "--encoding=UTF8",
    "--locale=C", "--locale-provider=builtin", "--builtin-locale=C.UTF-8", `--pwfile=${passwordFile}`]);
  clusters.push(cluster);
  await unlink(passwordFile);
  await appendFile(join(cluster.data, "postgresql.conf"), [
    "", `listen_addresses = '${host}'`, `port = ${cluster.port}`, "unix_socket_directories = ''",
    ...(certificate ? ["ssl = on", `ssl_cert_file = '${certPath.replaceAll("\\", "/").replaceAll("'", "''")}'`,
      `ssl_key_file = '${keyPath.replaceAll("\\", "/").replaceAll("'", "''")}'`] : []), "",
  ].join("\n"));
  if (certificate) await writeFile(join(cluster.data, "pg_hba.conf"), `hostssl all all ${host}/32 scram-sha-256\n`);
  control(cluster, "start");
  return cluster;
}

function newPassword() {
  return randomBytes(24).toString("hex");
}

async function makeCertificate(openssl: string) {
  const caKey = join(directory.path, "ca.key");
  const request = join(directory.path, "server.csr");
  const extensions = join(directory.path, "server.ext");
  function run(args: string[]) {
    execFileSync(openssl, args, { env, stdio: ["ignore", "ignore", "pipe"], timeout: 15_000, windowsHide: true });
  }
  await writeFile(extensions, "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
  run(["req", "-new", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1",
    "-subj", "/CN=R0 Temporary CA", "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-keyout", caKey, "-out", caPath]);
  run(["req", "-new", "-nodes", "-newkey", "rsa:2048", "-subj", "/CN=R0 Loopback",
    "-keyout", keyPath, "-out", request]);
  run(["x509", "-req", "-in", request, "-CA", caPath, "-CAkey", caKey, "-set_serial", "1",
    "-days", "1", "-extfile", extensions, "-out", certPath]);
  await unlink(caKey);
  return {
    ca: await readFile(caPath, "utf8"), cert: await readFile(certPath, "utf8"), key: await readFile(keyPath, "utf8"),
  };
}

function connectionConfig(cluster: Cluster, role: Role, name = database) {
  return {
    host, port: cluster.port, user: roles[role], password: cluster.passwords[role], database: name,
    ssl: certificate ? { ca: certificate.ca, rejectUnauthorized: true } : false as const,
    connectionTimeoutMillis: 5_000, statement_timeout: 15_000,
  };
}

async function connect(cluster: Cluster, role: Role = "admin", name = database) {
  const client = new pg.Client(connectionConfig(cluster, role, name));
  clients.add(client);
  await client.connect();
  return client;
}

async function start(cluster: Cluster, role: "migration" | "runtime" = "runtime") {
  const app = await startDemo(0, (event) => mcpEvents.push(event), {
    postgres: { ...connectionConfig(cluster, role), application_name: appName, max: 4 },
    https: certificate,
  });
  apps.add(app);
  return app;
}

async function closeResources() {
  const appResults = await Promise.allSettled([...apps].map((app) => app.close()));
  apps.clear();
  const clientResults = await Promise.allSettled([...clients].map((client) => client.end()));
  clients.clear();
  const errors = [...appResults, ...clientResults].flatMap((result) =>
    result.status === "rejected" ? [result.reason] : []);
  if (errors.length) throw new AggregateError(errors, "R0 PostgreSQL resource cleanup failed");
}

async function json(base: string, path: string, init?: RequestInit) {
  const response = await fetch(new URL(path, base), { ...init, signal: AbortSignal.timeout(10_000) });
  return { status: response.status, body: await response.json() };
}

function post(payload: unknown, authorization?: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization && { authorization }) },
    body: JSON.stringify(payload),
  };
}

async function race(base: string, observer: pg.Client, first: DocumentWrite, second: DocumentWrite) {
  await observer.query("BEGIN");
  let requests: Promise<PromiseSettledResult<Awaited<ReturnType<typeof json>>>[]> | undefined;
  let backends: Array<{ pid: number; blockers: number[] }> = [];
  try {
    await observer.query("SELECT 1 FROM documents WHERE (project_id, key) = ($1, $2) FOR UPDATE", [bookId, architectureKey]);
    requests = Promise.allSettled([first, second].map((write) => json(base, "/demo/revisions", post(write, editor))));
    const deadline = Date.now() + 5_000;
    do {
      await observer.query("SELECT pg_stat_clear_snapshot()");
      const { rows } = await observer.query<{ pid: number; blockers: number[] }>(`
        SELECT pid, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
        WHERE application_name = $1 AND cardinality(pg_blocking_pids(pid)) > 0 ORDER BY pid
      `, [appName]);
      backends = rows;
      if (backends.length === 2) break;
      await delay(25);
    } while (Date.now() < deadline);
  } finally {
    await observer.query("ROLLBACK");
  }
  const outcomes = await requests;
  assert.equal(backends.length, 2, "Both app writes must wait on distinct PostgreSQL backends");
  const { rows: [{ pid }] } = await observer.query("SELECT pg_backend_pid() AS pid");
  assert.ok(backends.some(({ blockers }) => blockers.includes(pid)), "App write must wait on the observer lock");
  const results = outcomes.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  }).sort((left, right) => left.status - right.status);
  console.log("App write race", JSON.stringify({ observer: pid, backends, statuses: results.map(({ status }) => status) }));
  return results;
}

async function assertReads(
  base: string, original: DocumentRevision, current: DocumentRevision, comment: ReturnType<typeof DocumentComment.parse>,
) {
  assert.deepEqual(await json(base, "/projects", { headers: { origin: base } }), { status: 200, body: projects });
  assert.deepEqual(await json(base, path), { status: 200, body: current });
  assert.deepEqual(await json(base, `${path}?revisionId=${original.id}`), { status: 200, body: original });
  assert.deepEqual(await json(base, path + "/comments"), { status: 200, body: [comment] });
  assert.deepEqual(await json(base, deniedPath), { status: 404, body: { error: "Not found" } });
  const client = new Client({ name: "r0-postgres", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
  const sessionHeaders: boolean[] = [];
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", base), {
      requestInit: { headers: { authorization } },
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        sessionHeaders.push(response.headers.has("Mcp-Session-Id"));
        return response;
      },
    }), { timeout: 10_000 });
    for (const [expected, revisionId] of [[current, undefined], [original, original.id]] as const) {
      const result = await client.callTool({ name: "document_read", arguments: { projectId: bookId, key: architectureKey, revisionId } });
      assert.notEqual(result.isError, true);
      assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expected) }]);
    }
    const denied = await client.callTool({ name: "document_read", arguments: { projectId: hiddenId, key: architectureKey } });
    assert.equal(denied.isError, true);
    assert.deepEqual(denied.content, [{ type: "text", text: "Not found" }]);
  } finally {
    await client.close();
  }
  assert.ok(sessionHeaders.length >= 4, "Expected MCP discovery and three tool responses");
  assert.ok(sessionHeaders.every((present) => !present), "MCP responses must omit Mcp-Session-Id");
  console.log(`HTTP comment and anchor verified; ${sessionHeaders.length} MCP responses omitted Mcp-Session-Id`);
}

async function snapshot(observer: pg.Client) {
  const tables = ["r0_schema_version", "projects", "repository_bindings", "documents", "revisions", "comments"];
  const hash = createHash("sha256");
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const { rows: [row] } = await observer.query(`
      SELECT count(*)::int AS count, jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t))::text AS data FROM ${table} t
    `);
    counts[table] = row.count;
    hash.update(JSON.stringify([table, row.data]));
  }
  return { counts, sha256: hash.digest("hex") };
}

async function connectionInfo(client: pg.Client, cluster: Cluster) {
  const { rows: [info] } = await client.query(`
    SELECT version(), inet_server_addr()::text AS address, inet_server_port() AS port,
      pg_postmaster_start_time()::text AS started_at, ssl, s.version AS tls_version, s.cipher,
      d.datlocprovider AS locale_provider, d.datlocale AS locale,
      current_setting('data_directory') AS data_dir, (pg_control_system()).system_identifier::text AS system_id
    FROM pg_stat_ssl s CROSS JOIN pg_database d
    WHERE s.pid = pg_backend_pid() AND d.datname = current_database()
  `);
  assert.equal(info.address, "127.0.0.1/32");
  assert.equal(info.port, cluster.port);
  assert.equal(info.ssl, Boolean(certificate));
  assert.equal(await realpath(info.data_dir), await realpath(cluster.data));
  const pid = Number((await readFile(join(cluster.data, "postmaster.pid"), "utf8")).split("\n")[0]);
  assert.ok(Number.isInteger(pid) && pid > 0);
  return { ...info, pid };
}

async function assertOffline(cluster: Cluster) {
  assert.equal(running(cluster), false);
  const probe = new pg.Client(connectionConfig(cluster, "admin"));
  try {
    await assert.rejects(probe.connect(), { code: "ECONNREFUSED" });
  } finally {
    await probe.end();
  }
}

try {
  const postgresVersion = command("postgres", ["--version"]).trim();
  assert.match(postgresVersion, /PostgreSQL\) 19\./);
  if (openssl) certificate = await makeCertificate(openssl);
  const source = await initializeCluster("source");
  await provisionDatabase(await connect(source, "admin", "postgres"), source.passwords);
  const observer = await connect(source);
  const info = await connectionInfo(observer, source);
  const { rows: settings } = await observer.query<{ name: string; value: string }>(`
    SELECT name, current_setting(name) AS value FROM pg_settings
    WHERE name IN ('fsync', 'io_method', 'max_connections', 'shared_buffers', 'synchronous_commit', 'work_mem')
    ORDER BY name
  `);
  if (certificate) {
    const rejectedConnections = [
      [false, /no pg_hba.conf entry/],
      [{ rejectUnauthorized: true }, /certificate/i],
      [{ ca: certificate.ca, rejectUnauthorized: true, servername: "wrong.example.test" }, /does not match/i],
    ] as const;
    for (const [ssl, reason] of rejectedConnections) {
      const rejected = new pg.Client({ ...connectionConfig(source, "runtime"), ssl });
      try {
        await assert.rejects(rejected.connect(), reason);
      } finally {
        await rejected.end();
      }
    }
  }
  console.log("Platform", JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version }));
  console.log("PostgreSQL TCP", JSON.stringify(info));
  console.log("PostgreSQL settings", JSON.stringify(Object.fromEntries(settings.map(({ name, value }) => [name, value]))));

  const starts = await Promise.allSettled([start(source, "migration"), start(source, "migration")]);
  for (const result of starts) {
    if (result.status === "rejected") throw result.reason;
    await result.value.close();
    apps.delete(result.value);
  }
  await grantRuntime(await connect(source, "migration"));
  const app = await start(source);
  assert.ok(app.version.includes("PostgreSQL 19."));
  if (certificate) {
    await assert.rejects(fetch(app.base, { signal: AbortSignal.timeout(5_000) }), (error: Error) => {
      const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
      return code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" || code === "SELF_SIGNED_CERT_IN_CHAIN";
    });
    originalCAs = getCACertificates("default");
    setDefaultCACertificates([...originalCAs, certificate.ca]);
    console.log("TLS: PostgreSQL rejects plaintext, untrusted CA and wrong server name; HTTPS rejects untrusted CA");
  }
  assert.deepEqual((await observer.query("SELECT version FROM r0_schema_version")).rows, [{ version: 1 }]);
  assert.equal((await observer.query("SELECT count(*)::int AS count FROM revisions")).rows[0].count, 4);
  for (const note of (await demoDocuments()).filter(({ origin }) => origin === "vault-import")) {
    const imported = await json(app.base, `/projects/${bookId}/documents/${note.key}`);
    assert.equal(imported.status, 200);
    assert.equal(DocumentRevision.parse(imported.body).markdown, note.markdown);
  }
  console.log("Migration 1: simultaneous app starts applied it once with four seed revisions; two vault notes match HTTP");

  const originalResponse = await json(app.base, path);
  assert.equal(originalResponse.status, 200);
  const original = DocumentRevision.parse(originalResponse.body);
  assert.ok(original.markdown.includes(oldQuote));
  const { id, previousRevisionId: _, ...originalContent } = original;
  const write = {
    ...originalContent, expectedRevisionId: id,
    markdown: original.markdown.replace(oldQuote, "Позиция читается после восстановления сеанса."),
  };
  const [duplicate, accepted] = await race(app.base, observer, write, write);
  assert.equal(accepted.status, 201);
  const next = DocumentWriteResult.parse(accepted.body);
  assert.equal(next.status, "accepted");
  assert.equal(next.revision.previousRevisionId, id);
  assert.deepEqual(duplicate, { status: 200, body: { status: "unchanged", revision: next.revision } });
  assert.deepEqual(await json(app.base, "/demo/revisions", post(write, editor)), duplicate);

  const successor = { ...write, expectedRevisionId: next.revision.id };
  const [winner, loser] = await race(app.base, observer,
    { ...successor, markdown: write.markdown + "\nВариант А.\n" },
    { ...successor, markdown: write.markdown + "\nВариант Б.\n" });
  assert.equal(winner.status, 201);
  const latest = DocumentWriteResult.parse(winner.body);
  assert.equal(latest.status, "accepted");
  assert.equal(latest.revision.previousRevisionId, next.revision.id);
  assert.deepEqual(loser, { status: 409, body: { status: "conflict", currentRevisionId: latest.revision.id } });
  assert.deepEqual(await json(app.base, "/demo/revisions", post(write, editor)), duplicate);
  const anchor = { projectId: bookId, key: architectureKey, revisionId: id, section: { id: "flow", quote: oldQuote } };
  const response = await json(app.base, "/comments", post({
    anchor,
    body: "Уточнить поведение после перезапуска.",
  }));
  assert.equal(response.status, 201);
  const comment = DocumentComment.parse(response.body);
  assert.deepEqual(comment.anchor, anchor, "POST /comments must return the complete requested anchor");
  await assertReads(app.base, original, latest.revision, comment);

  // The original SQL checks still cover constraints below the application boundary.
  await assert.rejects(observer.query("INSERT INTO comments VALUES ($1, $2, $3, $4, NULL, 'foreign anchor')",
    [randomUUID(), hiddenId, architectureKey, id]), { code: "23503" });
  await assert.rejects(observer.query(`
    INSERT INTO revisions
    SELECT project_id, key, $1, previous_revision_id, fingerprint, content FROM revisions
    WHERE (project_id, key, id) = ($2, $3, $4)
  `, [randomUUID(), bookId, architectureKey, id]), { code: "23505" });
  console.log("Read and constraints", JSON.stringify({
    current: latest.revision.id, original: id, anchoredComment: comment.id, foreignKey: "23503", unique: "23505",
  }));
  const appConnections = await observer.query(`
    SELECT count(*)::int AS total, count(*) FILTER (WHERE ssl)::int AS encrypted,
      array_agg(DISTINCT usename::text) AS roles
    FROM pg_stat_activity JOIN pg_stat_ssl USING (pid) WHERE application_name = $1
  `, [appName]);
  assert.ok(appConnections.rows[0].total >= 2);
  assert.equal(appConnections.rows[0].encrypted, certificate ? appConnections.rows[0].total : 0);
  assert.deepEqual(appConnections.rows[0].roles, [roles.runtime]);
  console.log("App connections", JSON.stringify(appConnections.rows[0]));

  console.log("Demo corpus", JSON.stringify(await measureCorpus(observer, app.base, info.pid)));
  const before = await snapshot(observer);
  assert.deepEqual(before.counts, { r0_schema_version: 1, projects: 2, repository_bindings: 1,
    documents: 124, revisions: 246, comments: 1 });
  await closeResources();
  control(source, "restart");
  const reopened = await connect(source);
  const after = await connectionInfo(reopened, source);
  assert.notEqual(after.started_at, info.started_at);
  const sourceApp = await start(source);
  await assertReads(sourceApp.base, original, latest.revision, comment);
  assert.deepEqual(await snapshot(reopened), before);
  console.log("Restart", JSON.stringify({ before: info.started_at, after: after.started_at, ...before }));

  const target = await initializeCluster("target");
  const targetMaintenance = await connect(target, "admin", "postgres");
  const targetInfo = await connectionInfo(targetMaintenance, target);
  assert.notEqual(targetInfo.pid, after.pid);
  assert.notEqual(targetInfo.port, after.port);
  assert.notEqual(targetInfo.data_dir, after.data_dir);
  assert.notEqual(targetInfo.system_id, after.system_id);
  const { rows: [fresh] } = await targetMaintenance.query(`
    SELECT EXISTS (SELECT FROM pg_database WHERE datname = $1) AS database,
      EXISTS (SELECT FROM pg_roles WHERE rolname IN ($2, $3)) AS roles
  `, [database, roles.migration, roles.runtime]);
  assert.deepEqual(fresh, { database: false, roles: false });
  await targetMaintenance.end();
  clients.delete(targetMaintenance);
  await mkdir(backupDirectory, { mode: 0o700 });
  const backupPath = await realpath(backupDirectory);
  for (const cluster of [source, target]) {
    const dataPath = await realpath(cluster.data);
    assert.equal(dirname(backupPath), dirname(dataPath));
    assert.notEqual(backupPath, dataPath);
    assert.equal(running(cluster), true);
  }
  console.log("Independent clusters", JSON.stringify({ source: after, target: targetInfo, targetFresh: fresh, backupPath }));

  await reopened.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const { rows: [point] } = await reopened.query<{ id: string; captured_at: Date }>(`
    SELECT pg_export_snapshot() AS id, clock_timestamp() AS captured_at
  `);
  assert.deepEqual(await snapshot(reopened), before);
  // Commit one synthetic revision beyond the exported snapshot, before pg_dump opens its connection.
  const lateResponse = await json(sourceApp.base, "/demo/revisions", post({
    ...write, expectedRevisionId: latest.revision.id, markdown: latest.revision.markdown + "\nПосле снимка.\n",
  }, editor));
  assert.equal(lateResponse.status, 201);
  const late = DocumentWriteResult.parse(lateResponse.body);
  assert.ok(late.status === "accepted");
  assert.deepEqual(await json(sourceApp.base, path), { status: 200, body: late.revision });
  const lateObservedAt = new Date();
  const backupStarted = performance.now();
  command("pg_dump", ["--dbname", database, "--format=custom", "--no-owner", "--no-acl", "--snapshot", point.id,
    "--file", dumpPath], { cluster: source, role: "migration" });
  const backupMs = Math.round(performance.now() - backupStarted);
  await reopened.query("COMMIT");
  const dumpBytes = (await stat(dumpPath)).size;
  const dumpSHA256 = createHash("sha256").update(await readFile(dumpPath)).digest("hex");

  const outageAt = new Date();
  const recoveryStarted = performance.now();
  await closeResources();
  control(source, "stop");
  await assertOffline(source);
  console.log("Source stopped", JSON.stringify({ at: new Date(), status: 3, tcp: "ECONNREFUSED" }));
  assert.equal(createHash("sha256").update(await readFile(dumpPath)).digest("hex"), dumpSHA256);
  await provisionDatabase(await connect(target, "admin", "postgres"), target.passwords);
  const restoreStarted = performance.now();
  command("pg_restore", ["--dbname", database, "--single-transaction", "--exit-on-error", "--no-owner", "--no-acl",
    dumpPath], { cluster: target, role: "migration" });
  const restoreMs = Math.round(performance.now() - restoreStarted);
  const migrated = await openStore(undefined, connectionConfig(target, "migration"));
  await migrated.close();
  await grantRuntime(await connect(target, "migration"));
  const restored = await start(target);
  await assertReads(restored.base, original, latest.revision, comment);
  const readyMs = Math.round(performance.now() - recoveryStarted);
  const readyAt = new Date();

  const restoredClient = await connect(target);
  assert.deepEqual(await connectionInfo(restoredClient, target), targetInfo);
  assert.deepEqual(await snapshot(restoredClient), before);
  assert.deepEqual(await json(restored.base, `${path}?revisionId=${late.revision.id}`),
    { status: 404, body: { error: "Not found" } });
  const { rows: restoredConnections } = await restoredClient.query(`
    SELECT DISTINCT usename, ssl FROM pg_stat_activity JOIN pg_stat_ssl USING (pid) WHERE application_name = $1
  `, [appName]);
  assert.deepEqual(restoredConnections, [{ usename: roles.runtime, ssl: Boolean(certificate) }]);
  await verifyRuntimePermissions(await connect(target, "runtime"), restoredClient);
  const restoredWrite = {
    ...write, expectedRevisionId: latest.revision.id, markdown: latest.revision.markdown + "\nПосле восстановления.\n",
  };
  const rejectedWrite = await fetch(new URL("/demo/revisions", restored.base), {
    ...post(restoredWrite, authorization), signal: AbortSignal.timeout(10_000),
  });
  assert.equal(rejectedWrite.status, 401);
  await rejectedWrite.text();
  assert.deepEqual(await json(restored.base, "/demo/revisions", post({ ...restoredWrite, projectId: hiddenId }, editor)),
    { status: 404, body: { error: "Not found" } });
  const restoredWriteResponse = await json(restored.base, "/demo/revisions", post(restoredWrite, editor));
  assert.equal(restoredWriteResponse.status, 201);
  const restoredResult = DocumentWriteResult.parse(restoredWriteResponse.body);
  assert.ok(restoredResult.status === "accepted");
  assert.equal(restoredResult.revision.previousRevisionId, latest.revision.id);
  assert.deepEqual(await json(restored.base, path), { status: 200, body: restoredResult.revision });
  const nextComment = await json(restored.base, "/comments", post({ anchor, body: "Проверка записи после восстановления." }));
  assert.equal(nextComment.status, 201);
  const addedComment = DocumentComment.parse(nextComment.body);
  assert.deepEqual(addedComment.anchor, anchor);
  const fetchedComments = await json(restored.base, path + "/comments");
  assert.equal(fetchedComments.status, 200);
  assert.deepEqual(new Set(fetchedComments.body.map((item: unknown) => DocumentComment.parse(item))),
    new Set([comment, addedComment]));
  await assertOffline(source);
  console.log("Restored application permissions", JSON.stringify({ ...restoredConnections[0], publish: 201,
    comment: 201, readTokenPublish: 401, hiddenPublish: 404, sourceTCP: "ECONNREFUSED" }));
  console.log("Backup and restore", JSON.stringify({ backupMs, restoreMs, readyMs, readyAt, outageAt, dumpBytes,
    dumpSHA256, database, ...before }));
  console.log("Recovery point", JSON.stringify({ snapshot: point.id, capturedAt: point.captured_at,
    ageAtOutageMs: outageAt.getTime() - point.captured_at.getTime(), recoveredRevision: latest.revision.id,
    recoveredComment: comment.id, lateObservedAt, excludedRevision: late.revision.id, excludedWrites: 1 }));
  console.log("MCP calls", JSON.stringify(mcpEvents));
} catch (error) {
  for (const cluster of clusters) {
    const serverLog = await readFile(cluster.log, "utf8").catch(() => "");
    if (serverLog) console.error(serverLog);
  }
  throw error;
} finally {
  try {
    await closeResources();
  } finally {
    if (originalCAs) setDefaultCACertificates(originalCAs);
    const stopErrors: unknown[] = [];
    for (const cluster of clusters.reverse()) {
      try {
        if (running(cluster)) control(cluster, "stop");
      } catch (error) {
        stopErrors.push(error);
      }
    }
    if (stopErrors.length) throw new AggregateError(stopErrors, "R0 PostgreSQL cluster cleanup failed");
    await directory.close();
  }
}
console.log("R0_POSTGRES_OK");
