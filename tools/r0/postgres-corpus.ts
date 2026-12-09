import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cpus, totalmem } from "node:os";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { DocumentRevision } from "@project-memory/contracts/knowledge";
import { bookId } from "./demo.ts";

const documents = 120;
const warmup = 12;
const samples = 100;
const parallel = 4;

async function seedCorpus(db: pg.Client) {
  await db.query("BEGIN");
  try {
    for (let index = 0; index < documents; index++) {
      const key = `benchmark/${index}`;
      const common = {
        projectId: bookId, key, kind: "overview", origin: "manual",
        state: { role: "fact", verification: "unverified" },
        sources: [], codeSymbols: [],
      };
      const text = Array.from({ length: 64 }, (_, section) =>
        `## Раздел ${section}\nПозиция читателя сохраняется при открытии книги.\n` +
        createHash("sha256").update(`${index}/${section}`).digest("hex") + "\n",
      ).join("\n");
      const old = DocumentRevision.parse({
        ...common, id: randomUUID(), previousRevisionId: null, markdown: `# Архивная редакция\n\n${text}`,
      });
      const current = DocumentRevision.parse({
        ...common, id: randomUUID(), previousRevisionId: old.id,
        markdown: `# Запись ${index}\n\n${index % 4 === 0 ? "Закладка открывает книгу.\n\n" : ""}${text}`,
      });
      await db.query("INSERT INTO documents (project_id, key) VALUES ($1, $2)", [bookId, key]);
      for (const revision of [old, current]) {
        await db.query("INSERT INTO revisions VALUES ($1, $2, $3, $4, $5, $6::jsonb)", [
          bookId, key, revision.id, revision.previousRevisionId,
          createHash("sha256").update(revision.markdown).digest("hex"), JSON.stringify(revision),
        ]);
      }
      await db.query("UPDATE documents SET current_revision_id = $3 WHERE project_id = $1 AND key = $2",
        [bookId, key, current.id]);
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
  await db.query("ANALYZE");
}

async function measure(operation: (index: number) => Promise<void>, concurrency: number) {
  const timings: number[] = [];
  for (let index = 0; index < warmup; index++) await operation(index);
  let next = 0;
  async function worker() {
    while (next < samples) {
      const index = next++;
      const start = performance.now();
      await operation(index % documents);
      timings.push(performance.now() - start);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  timings.sort((left, right) => left - right);
  return {
    p50: Number(timings[Math.ceil(samples * 0.5) - 1].toFixed(2)),
    p95: Number(timings[Math.ceil(samples * 0.95) - 1].toFixed(2)),
    max: Number(timings.at(-1)?.toFixed(2)),
  };
}

export async function measureCorpus(db: pg.Client, base: string, postmasterPid: number) {
  await seedCorpus(db);
  const profile = await db.query(`
    SELECT count(*)::int AS documents, min(octet_length(r.content->>'markdown')) AS min_bytes,
      max(octet_length(r.content->>'markdown')) AS max_bytes
    FROM documents d JOIN revisions r
      ON (r.project_id, r.key, r.id) = (d.project_id, d.key, d.current_revision_id)
    WHERE d.project_id = $1 AND d.key LIKE 'benchmark/%'
  `, [bookId]);
  function search(term: string) {
    return db.query(`
      SELECT count(*)::int AS matches
      FROM documents d JOIN revisions r
        ON (r.project_id, r.key, r.id) = (d.project_id, d.key, d.current_revision_id)
      WHERE d.project_id = $1 AND d.key LIKE 'benchmark/%'
        AND to_tsvector('russian', r.content->>'markdown') @@ plainto_tsquery('russian', $2)
    `, [bookId, term]);
  }
  assert.equal((await search("архивная")).rows[0].matches, 0);
  const ftsMs = await measure(async () => {
    assert.equal((await search("закладки")).rows[0].matches, 30);
  }, 1);
  const httpRead = async (index: number) => {
    const response = await fetch(`${base}/projects/${bookId}/documents/${encodeURIComponent(`benchmark/${index}`)}`,
      { signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200);
    assert.equal(DocumentRevision.parse(await response.json()).key, `benchmark/${index}`);
  };
  const httpMs = { serial: await measure(httpRead, 1), concurrency4: await measure(httpRead, parallel) };
  const { rows: [size] } = await db.query(`
    SELECT pg_database_size(current_database())::text AS database_bytes,
      pg_total_relation_size('revisions')::text AS revisions_bytes
  `);
  const pids = (await db.query<{ pid: number }>("SELECT pid FROM pg_stat_activity")).rows.map(({ pid }) => pid);
  const rss = process.platform === "linux" ? await Promise.all([postmasterPid, ...pids].map(async (pid) => {
    const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
    const match = /^VmRSS:\s+(\d+) kB$/m.exec(status);
    return match ? Number(match[1]) * 1024 : null;
  })) : [];
  return {
    ...profile.rows[0], revisionsPerDocument: 2, warmup, samples, ftsMatches: 30, ftsMs, httpMs, ...size,
    nodeRssBytes: process.memoryUsage.rss(), postgresPostmasterRssBytes: rss[0] ?? null,
    postgresLargestChildRssBytes: rss.length > 1 ? Math.max(...rss.slice(1).map((value) => value ?? 0)) : null,
    logicalCpus: cpus().length, cpu: cpus()[0]?.model, visibleMemoryBytes: totalmem(),
  };
}
