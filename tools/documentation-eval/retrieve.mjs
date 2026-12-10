import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { RepositorySnapshot } from "../../apps/server/src/ci/RepositorySnapshot.ts";
import { buildRepositoryResearch, repositoryResearchBudget } from "../../apps/server/src/ci/RepositoryResearch.ts";
import { planDocumentationSteps } from "../../apps/server/src/ci/DocumentationSteps.ts";

const { positionals: [selector, runDir, ...extra], values } = parseArgs({
  allowPositionals: true, options: { budget: { type: "string" }, out: { type: "string" } },
});
assert.ok(["v2", "index", "index-topic", "checkpoint"].includes(selector) && runDir && values.out && !extra.length,
  "Usage: node tools/documentation-eval/retrieve.mjs v2|index|index-topic|checkpoint RUN_DIR --out FILE [--budget BYTES]");
const budget = Number(values.budget ?? repositoryResearchBudget);
assert.ok(Number.isInteger(budget) && budget >= 4_000 && budget <= repositoryResearchBudget,
  "Expected an integer budget from 4000 through 24000 bytes");
const { schemaVersion, sources, cases } = JSON.parse(await readFile(join(runDir, "queries.json"), "utf8"));
assert.equal(schemaVersion, 1);
const snapshots = new RepositorySnapshot(Object.entries(sources).map(([name, { gitDir, allowlist }]) =>
  ({ provider: "gitea", repositoryId: name, gitDir, paths: allowlist, reviewPlanPaths: [], publishKeys: [] })));
const repositoryIndex = selector !== "v2"
  ? new (await import("../../apps/server/src/ci/RepositoryResearchIndex.ts")).RepositoryResearchIndex(snapshots)
  : null;

async function retrieve(query) {
  const { id, repository, commitSha, baseSha, question, entrypoints } = query;
  const source = snapshots.source({ provider: "gitea", repositoryId: repository });
  const queries = selector === "index-topic" ? [question] : [question, ...entrypoints.flatMap(({ path, symbol }) => [path, symbol])];
  const started = performance.now();
  const selected = repositoryIndex
    ? await repositoryIndex.select(repository, source, commitSha, queries)
    : await snapshots.index(source, commitSha).then(async (tree) => {
      const files = await snapshots.files(source, commitSha, tree);
      return { files, limited: tree.size > files.length, statistics: { allowedFiles: tree.size, selectedFiles: files.length } };
    });
  const selectedAt = performance.now();
  const selectedPaths = selected.files.map(({ path }) => path);
  const key = selector === "checkpoint" ? "documentation/workflows" : "architecture";
  const research = await buildRepositoryResearch(snapshots, source, commitSha, selected.files,
    baseSha ? [{ key, baseSha }] : [], budget, repositoryIndex ? selectedPaths : []);
  const steps = selector === "checkpoint" ? planDocumentationSteps({
    commitSha, mode: baseSha ? "refresh" : "bootstrap", profileVersion: "hermes-documentation-workflows.v2", research,
    targets: [{ key, kind: "documentation", expectedRevisionId: null, changedPaths: [], removedPaths: [] }],
  }, [...queries, ...question.match(/\b[A-Za-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+\b/gu) ?? []]) : undefined;
  const hits = steps ? steps.flatMap(({ passages }) => passages.map(({ path, startLine, lines, commitSha: base }) =>
    ({ commitSha: base ?? commitSha, path, startLine, endLine: startLine + lines.length - 1 }))) :
    research.fragments.map(({ path, startLine, lines }) =>
    ({ commitSha, path, startLine, endLine: startLine + lines.length - 1 }));
  for (const comparison of steps ? [] : research.comparisons) {
    for (const { path, side, line } of comparison.changes) {
      hits.push({ commitSha: side === "base" ? comparison.baseSha : commitSha, path, startLine: line, endLine: line });
    }
  }
  return {
    id, hits, selectedPaths,
    researchBytes: Buffer.byteLength(JSON.stringify(research)), limited: selected.limited || research.limited,
    selectMs: Math.round(selectedAt - started), fragmentsMs: Math.round(performance.now() - selectedAt),
    statistics: selected.statistics, ...(steps ? { steps: steps.map(({ goal, passages }) => ({
      goal, sourceBytes: passages.reduce((sum, { lines }) => sum + Buffer.byteLength(lines.join("\n")), 0),
    })) } : {}),
  };
}

const observations = [];
for (const query of cases) {
  try {
    const result = await retrieve(query);
    if (!query.baseSha && repositoryIndex) {
      const repeat = await retrieve(query);
      result.warm = { selectMs: repeat.selectMs, fragmentsMs: repeat.fragmentsMs, statistics: repeat.statistics };
      result.warm.sameHits = JSON.stringify(repeat.hits) === JSON.stringify(result.hits);
    }
    observations.push(result);
  } catch (error) {
    observations.push({ id: query.id, error: error.message });
  }
}
const result = {
  schemaVersion, selector, budgetBytes: budget, processPeakRssKiB: process.resourceUsage().maxRSS, cases: observations,
};
await writeFile(values.out, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify({ selector, cases: observations.length, failed: observations.filter(({ error }) => error).length,
  output: values.out }));
