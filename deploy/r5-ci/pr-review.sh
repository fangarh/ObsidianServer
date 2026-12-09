#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${R6_GITEA_GIT_URL:?}" "${R6_REPOSITORY_ID:?}" "${R6_PROJECT_ID:?}" "${R6_TARGET_REF:?}"
: "${R6_REGISTER_TOKEN_FILE:?}" "${R5_PLATFORM_URL:?}" "${PR_NUMBER:?}" "${PR_BASE_SHA:?}" "${PR_HEAD_SHA:?}"
: "${JOB_NAME:?}" "${BUILD_NUMBER:?}" "${BUILD_URL:?}" "${WORKSPACE:?}"
[[ $PR_NUMBER =~ ^[1-9][0-9]{0,18}$ && $PR_BASE_SHA =~ ^[0-9a-f]{40}$ && $PR_HEAD_SHA =~ ^[0-9a-f]{40}$ ]]
[[ $R6_TARGET_REF == refs/heads/* ]]
git check-ref-format "$R6_TARGET_REF"
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1
case "$R6_GITEA_GIT_URL" in
  https://*) export GIT_ALLOW_PROTOCOL=https ;;
  http://*) [[ ${R5_DISPOSABLE_HTTP:-} == 1 ]]; export GIT_ALLOW_PROTOCOL=http ;;
  *) exit 2 ;;
esac
mkdir -p "$WORKSPACE/out/review"
rm -f -- "$WORKSPACE/out/review/report.json" "$WORKSPACE/out/review/report.md" "$WORKSPACE/out/review/registration.json"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
git init --quiet --bare "$work/snapshot.git"
git --git-dir="$work/snapshot.git" -c http.followRedirects=false fetch --quiet --no-tags --depth=1 \
  "$R6_GITEA_GIT_URL" "$R6_TARGET_REF:refs/heads/base" "refs/pull/$PR_NUMBER/head:refs/heads/pr"
[[ $(git --git-dir="$work/snapshot.git" rev-parse --verify 'refs/heads/base^{commit}') == "$PR_BASE_SHA" ]]
[[ $(git --git-dir="$work/snapshot.git" rev-parse --verify 'refs/heads/pr^{commit}') == "$PR_HEAD_SHA" ]]

node --input-type=module <<'JS'
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

const env = process.env;
const platform = new URL(env.R5_PLATFORM_URL);
if (platform.protocol !== "https:" && !(env.R5_DISPOSABLE_HTTP === "1" && platform.protocol === "http:")) {
  throw new Error("HTTPS required");
}
const token = (await readFile(env.R6_REGISTER_TOKEN_FILE, "utf8")).trim();
const route = "/api/v1/ci/pr-reviews";
async function request(path, body) {
  const response = await fetch(new URL(path, platform), {
    method: body === undefined ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`PR review request returned HTTP ${response.status}`);
  return response.json();
}
const receipt = await request(route, {
  projectId: env.R6_PROJECT_ID, repository: { provider: "gitea", repositoryId: env.R6_REPOSITORY_ID },
  ref: env.R6_TARGET_REF, profileVersion: "hermes-pr-review.v1", pullRequestId: env.PR_NUMBER,
  baseSha: env.PR_BASE_SHA, headSha: env.PR_HEAD_SHA, mode: "pr-review",
  job: env.JOB_NAME, externalId: env.BUILD_NUMBER, logUrl: env.BUILD_URL,
});
const output = join(env.WORKSPACE, "out", "review");
await writeFile(join(output, "registration.json"), JSON.stringify(receipt, null, 2) + "\n");
console.log(`PR ${env.PR_NUMBER} run ${receipt.id} for ${env.PR_BASE_SHA} -> ${env.PR_HEAD_SHA}`);
const deadline = Date.now() + 720_000;
let run = receipt;
while (run.status === "queued" || run.status === "running") {
  if (Date.now() >= deadline) throw new Error(`Timed out waiting for run ${receipt.id}`);
  await setTimeout(2_000);
  run = await request(`${route}/${receipt.id}`);
}
await writeFile(join(output, "report.json"), JSON.stringify(run, null, 2) + "\n");
await writeFile(join(output, "report.md"), run.result.markdown);
console.log(`PR review ${run.status}, report ${run.result.position}, MCP ${run.result.memory.status}`);
if (run.status === "failed") process.exitCode = 1;
JS
