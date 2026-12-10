import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { repositories, scenarios } from "./corpus.mjs";
import { generateFixture, gitText, scaleFileCount, sourceLines } from "./fixtures.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const workspace = await realpath(join(here, "../.."));
const snapshotRoot = join(workspace, ".r8-local/git-quality/inputs");
const evidenceRoot = join(workspace, ".r8-local/qwen-research/evidence");
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const writeJson = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const isAllowed = (allowlist, path) => allowlist.some((prefix) => path === prefix || path.startsWith(prefix + "/"));
const schemaVersion = 1;

function assertUnique(elements, description) {
  const found = new Set(elements);
  assert.equal(found.size, elements.length, `Duplicate ${description}`);
  return found;
}

function gitDirFor(repository, runDir) {
  return repository.localFixture
    ? join(snapshotRoot, repository.localFixture, ".git")
    : join(runDir, repository.generator + ".git");
}

function trackedFiles(gitDir, sha) {
  const listing = gitText(gitDir, "ls-tree", "-r", "-z", "--full-tree", sha);
  return new Map(listing.split("\0").filter(Boolean).map((record) => {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/su.exec(record);
    assert.ok(match, `Non-source entry at ${sha}`);
    return [match[3], match[2]];
  }));
}

function verifyRepository(name, repository, gitDir) {
  const snapshots = {};
  const deltas = {};
  const verification = {};
  let baseSha;
  for (const [revision, commitSha] of Object.entries(repository.commits)) {
    assert.match(commitSha, /^[a-f0-9]{40}$/u);
    assert.equal(gitText(gitDir, "rev-list", "--parents", "-1", commitSha).trim(),
      baseSha ? `${commitSha} ${baseSha}` : commitSha, `Unexpected ancestry for ${name}/${revision}`);
    const files = trackedFiles(gitDir, commitSha);
    assert.ok([...files.keys()].every((path) => isAllowed(repository.allowlist, path)),
      `Unexpected tracked path in ${name}/${revision}`);
    if (repository.localFixture) assert.deepEqual([...files.keys()].sort(), [...repository.allowlist].sort());
    if (name === "Scale") {
      assert.equal(files.size, scaleFileCount - Number(revision === "before"));
      assert.ok([...files.keys()].every((path) => path.endsWith(".ts")));
    }
    if (baseSha) {
      const diff = gitText(gitDir, "diff-tree", "-r", "--no-commit-id", "--no-renames", "--name-only", "-z", baseSha, commitSha);
      deltas[revision] = diff.split("\0").filter(Boolean).sort();
      assert.deepEqual(deltas[revision], [...repository.expectedChanges[revision]].sort(),
        `Unexpected changed files for ${name}/${revision}`);
    }
    snapshots[commitSha] = files;
    verification[revision] = { commitSha, trackedFiles: files.size };
    baseSha = commitSha;
  }
  if (name === "Scale") {
    const paths = [...snapshots[repository.commits.after].keys()];
    const entryFileOrdinal = paths.indexOf("src/api/reservation.ts") + 1;
    assert.ok(entryFileOrdinal > 100, "Scale entry point must be past the first 100 tracked paths");
    verification.after.entryFileOrdinal = entryFileOrdinal;
  }
  return { snapshots, deltas, verification };
}

function verifyRange(gitDir, snapshots, query, evidence) {
  const { id, path, startLine, endLine, anchor, side, symbol } = evidence;
  const commitSha = side === "base" ? query.baseSha : query.commitSha;
  const blobSha = snapshots[commitSha]?.get(path);
  assert.ok(blobSha, `Missing ${query.id}/${id}: ${commitSha}:${path}`);
  const lines = sourceLines(gitDir, commitSha, path);
  assert.ok(Number.isInteger(startLine) && startLine > 0 && Number.isInteger(endLine) &&
    endLine >= startLine && endLine <= lines.length, `Invalid range for ${query.id}/${id}`);
  const text = lines.slice(startLine - 1, endLine).join("\n");
  assert.ok(anchor && text.includes(anchor), `Anchor drift in ${query.id}/${id}`);
  return { id, commitSha, path, startLine, endLine, blobSha, textSha256: sha256(text), ...(symbol ? { symbol } : {}) };
}

async function verifyLiveBaseline() {
  const baseline = await readJson(join(here, "baseline-v2-live.json"));
  for (const [name, run] of Object.entries(baseline.runs)) {
    const evidence = await readFile(join(evidenceRoot, name, "bootstrap-evidence.json"));
    assert.equal(sha256(evidence), run.evidenceSha256, `Evidence drift for ${name}`);
    const saved = JSON.parse(evidence);
    for (const field of ["commitSha", "observedAt", "status", "failure"]) assert.equal(saved[field], run[field]);
    assert.equal(saved.mode, baseline.mode);
    assert.equal(saved.headUnchanged, true);
    assert.equal(saved.completion, null);
    assert.equal(saved.proposal, null);
    assert.equal(saved.markdown, null);
    assert.deepEqual(saved.citations, []);
    const { run: inspection } = await readJson(join(evidenceRoot, name, "bootstrap-inspection.json"));
    assert.equal(inspection.request.profileVersion, baseline.profileVersion);
    assert.equal(inspection.result.reason, run.failure);
  }
  return { evidenceVerified: Object.keys(baseline.runs).length, profileVersion: baseline.profileVersion, completed: 0 };
}

async function verify(scale) {
  const tempRoot = await realpath(tmpdir());
  const fromWorkspace = relative(workspace, tempRoot);
  assert.ok(fromWorkspace === ".." || fromWorkspace.startsWith(".." + sep) || isAbsolute(fromWorkspace),
    "Set the system temporary directory outside the workspace");
  const runDir = await mkdtemp(join(tempRoot, "documentation-eval-"));
  const fixtures = {};
  const queryCases = [];
  const judgeCases = [];
  const fixtureReports = {};
  const baseline = await verifyLiveBaseline();

  for (const [name, repository] of Object.entries(repositories)) {
    if (name === "Scale" && !scale) continue;
    const gitDir = gitDirFor(repository, runDir);
    const started = performance.now();
    if (repository.generator) {
      assert.deepEqual(await generateFixture(gitDir, repository.generator), Object.values(repository.commits),
        `Generated SHA drift for ${name}`);
    }
    const verified = verifyRepository(name, repository, gitDir);
    fixtures[name] = { gitDir, allowlist: repository.allowlist, ...verified };
    fixtureReports[name] = {
      revisions: verified.verification,
      changedPaths: verified.deltas,
      prepareAndVerifyMs: Math.round(performance.now() - started),
    };
  }

  for (const scenario of scenarios) {
    const { repository, id, question } = scenario;
    const fixture = fixtures[repository];
    if (!fixture) continue;
    const { commits } = repositories[repository];
    for (const [revision, specimen] of Object.entries(scenario.revisions)) {
      const query = {
        id: `${id}/${revision}`, repository, commitSha: commits[revision],
        baseSha: { before: null, after: commits.before, unrelated: commits.after }[revision],
        question, entrypoints: specimen.entrypoints,
      };
      for (const { path, line, symbol } of query.entrypoints) {
        verifyRange(fixture.gitDir, fixture.snapshots, query, {
          id: symbol, path, startLine: line, endLine: line, anchor: symbol, side: "head",
        });
      }
      const checkRange = (evidence) => verifyRange(fixture.gitDir, fixture.snapshots, query, evidence);
      const evidence = specimen.evidence.map(checkRange);
      const decoys = (specimen.decoys ?? []).map(checkRange);
      const evidenceIds = assertUnique(evidence.map(({ id }) => id), `range ID in ${query.id}`);
      assertUnique([...evidence, ...decoys].map(({ id }) => id), `range or decoy ID in ${query.id}`);
      assertUnique(specimen.claims.map(({ id }) => id), `claim ID in ${query.id}`);
      assert.ok(specimen.requiredChain.length > 1 && specimen.requiredChain.every((id) => evidenceIds.has(id)),
        `Invalid required chain in ${query.id}`);
      assert.ok(specimen.claims.some(({ critical }) => critical) && specimen.claims.every(({ text, evidence }) =>
        text && evidence.length && evidence.every((id) => evidenceIds.has(id))), `Invalid claim references in ${query.id}`);
      queryCases.push(query);
      judgeCases.push({
        ...query, requiredChain: specimen.requiredChain, evidence, decoys, claims: specimen.claims,
        expectedProposal: revision === "unrelated" ? "none" : "behavior",
      });
    }
  }

  const sources = Object.fromEntries(Object.entries(fixtures).map(([name, { gitDir, allowlist }]) =>
    [name, { gitDir, allowlist }]));
  const retrievalQueries = join(runDir, "queries.json");
  const judgeInputs = join(runDir, "judge-inputs.json");
  const verification = join(runDir, "verification.json");
  await writeJson(retrievalQueries, { schemaVersion, sources, cases: queryCases });
  await writeJson(judgeInputs, { schemaVersion, sources, cases: judgeCases });
  const result = {
    schemaVersion, status: "verified", runDir, retrievalQueries, judgeInputs, verification, liveBaseline: baseline,
    fixtures: fixtureReports, cases: judgeCases.length,
    ranges: judgeCases.reduce((sum, { evidence, decoys }) => sum + evidence.length + decoys.length, 0),
    claims: judgeCases.reduce((sum, { claims }) => sum + claims.length, 0),
  };
  await writeJson(verification, result);
  return result;
}

function covers(hits, range) {
  let nextLine = range.startLine;
  for (const hit of hits.filter(({ commitSha, path }) => commitSha === range.commitSha && path === range.path)
    .sort((a, b) => a.startLine - b.startLine)) {
    if (hit.startLine > nextLine) break;
    nextLine = Math.max(nextLine, hit.endLine + 1);
    if (nextLine > range.endLine) return true;
  }
  return false;
}

async function judge(runDir, retrievalFile) {
  const inputs = await readJson(join(runDir, "judge-inputs.json"));
  const retrieval = await readJson(retrievalFile);
  assert.equal(inputs.schemaVersion, schemaVersion);
  assert.equal(retrieval.schemaVersion, schemaVersion);
  const supplied = assertUnique(retrieval.cases.map(({ id }) => id), "retrieval case ID");
  const known = new Set(inputs.cases.map(({ id }) => id));
  assert.ok([...supplied].every((id) => known.has(id)), "Unknown retrieval case");
  const cases = [];
  const lineCounts = new Map();
  for (const input of inputs.cases) {
    const observation = retrieval.cases.find(({ id }) => id === input.id);
    if (!observation || observation.error) {
      cases.push({ id: input.id, status: observation ? "failed" : "missing", error: observation?.error ?? null });
      continue;
    }
    const { gitDir, allowlist } = inputs.sources[input.repository];
    const { hits } = observation;
    assert.ok(Array.isArray(hits), `Missing hit array for ${input.id}`);
    for (const { commitSha, path, startLine, endLine } of hits) {
      assert.ok(commitSha === input.commitSha || (input.baseSha && commitSha === input.baseSha),
        `Unexpected hit SHA in ${input.id}`);
      assert.ok(typeof path === "string" && !path.includes("\0") && !path.split("/").some((part) =>
        !part || part === "." || part === "..") && isAllowed(allowlist, path), `Unexpected hit path in ${input.id}`);
      const cacheKey = JSON.stringify([gitDir, commitSha, path]);
      if (!lineCounts.has(cacheKey)) lineCounts.set(cacheKey, sourceLines(gitDir, commitSha, path).length);
      assert.ok(Number.isInteger(startLine) && startLine > 0 && Number.isInteger(endLine) &&
        endLine >= startLine && endLine <= lineCounts.get(cacheKey), `Invalid hit range in ${input.id}`);
    }
    const covered = new Set(input.evidence.filter((range) => covers(hits, range)).map(({ id }) => id));
    const missing = input.requiredChain.filter((id) => !covered.has(id));
    const evidenceReady = (claim) => claim.evidence.every((id) => covered.has(id));
    cases.push({
      id: input.id, status: "scored", hitCount: hits.length,
      submittedLines: hits.reduce((sum, { startLine, endLine }) => sum + endLine - startLine + 1, 0),
      rangesCovered: covered.size, rangesExpected: input.evidence.length,
      chainComplete: missing.length === 0, missingChainRanges: missing,
      missingCriticalClaimEvidence: input.claims.filter((claim) => claim.critical && !evidenceReady(claim)).map(({ id }) => id),
      optionalClaimEvidence: {
        covered: input.claims.filter((claim) => !claim.critical && evidenceReady(claim)).length,
        expected: input.claims.filter((claim) => !claim.critical).length,
      },
      irrelevantHits: input.decoys.filter((range) => hits.some((hit) => hit.commitSha === range.commitSha &&
        hit.path === range.path && hit.startLine <= range.endLine && hit.endLine >= range.startLine)).map(({ id }) => id),
    });
  }
  return { schemaVersion, caseCount: cases.length, completeChains: cases.filter(({ chainComplete }) => chainComplete).length, cases };
}

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: { scale: { type: "boolean" }, out: { type: "string" } },
  });
  const [command, runDir, retrievalFile] = positionals;
  let result;
  if (command === "verify" && positionals.length === 1 && !values.out) {
    result = await verify(values.scale);
  } else if (command === "judge-retrieval" && positionals.length === 3 && !values.scale) {
    result = await judge(resolve(runDir), resolve(retrievalFile));
    if (values.out) await writeJson(resolve(values.out), result);
  } else {
    throw new Error("Usage: node tools/documentation-eval/eval.mjs verify [--scale] | judge-retrieval RUN_DIR RETRIEVAL_JSON [--out REPORT_JSON]");
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.log(JSON.stringify({ schemaVersion, status: "error", error: error.message }));
  process.exitCode = 1;
}
