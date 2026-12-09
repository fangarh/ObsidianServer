#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${R5_ANALYSIS_GIT_URL:?}" "${R5_ANALYSIS_REPOSITORY_ID:?}" "${R5_ANALYSIS_REF:?}" "${R5_ANALYSIS_PROFILE:?}"
: "${R5_ANALYSIS_PROJECT_ID:?}" "${R5_REGISTER_TOKEN_FILE:?}" "${R5_PLATFORM_URL:?}"
: "${JOB_NAME:?}" "${BUILD_NUMBER:?}" "${BUILD_URL:?}" "${ANALYSIS_SHA:?}" "${ANALYSIS_MODE:?}"
[[ $ANALYSIS_SHA =~ ^[0-9a-f]{40}$ ]]
[[ $ANALYSIS_MODE == bootstrap || $ANALYSIS_MODE == refresh ]]
git check-ref-format "$R5_ANALYSIS_REF"
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1
case "$R5_ANALYSIS_GIT_URL" in
  https://*) export GIT_ALLOW_PROTOCOL=https ;;
  http://*) [[ ${R5_DISPOSABLE_HTTP:-} == 1 ]]; export GIT_ALLOW_PROTOCOL=http ;;
  *) exit 2 ;;
esac
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
git init --quiet --bare "$work/snapshot.git"
git --git-dir="$work/snapshot.git" -c http.followRedirects=false fetch --quiet --no-tags --depth=1 \
  "$R5_ANALYSIS_GIT_URL" "$R5_ANALYSIS_REF"
[[ $(git --git-dir="$work/snapshot.git" rev-parse --verify 'FETCH_HEAD^{commit}') == "$ANALYSIS_SHA" ]]
git --git-dir="$work/snapshot.git" cat-file -e "$ANALYSIS_SHA^{tree}"
mkdir -p "${WORKSPACE:?}/out"
rm -f -- "$WORKSPACE/out/registration.json"
node --input-type=module <<'JS'
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
const env = process.env;
const platform = new URL(env.R5_PLATFORM_URL);
if (platform.protocol !== "https:" && !(env.R5_DISPOSABLE_HTTP === "1" && platform.protocol === "http:")) {
  throw new Error("HTTPS required");
}
const request = {
  projectId: env.R5_ANALYSIS_PROJECT_ID, repository: { provider: "gitea", repositoryId: env.R5_ANALYSIS_REPOSITORY_ID },
  ref: env.R5_ANALYSIS_REF, profileVersion: env.R5_ANALYSIS_PROFILE, commitSha: env.ANALYSIS_SHA,
  mode: env.ANALYSIS_MODE, job: env.JOB_NAME, externalId: env.BUILD_NUMBER, logUrl: env.BUILD_URL,
};
const token = (await readFile(env.R5_REGISTER_TOKEN_FILE, "utf8")).trim();
const result = await fetch(new URL("/api/v1/ci/runs", platform), {
  method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify(request),
});
if (!result.ok) throw new Error(`CI registration returned HTTP ${result.status}`);
const receipt = await result.json();
await writeFile(join(env.WORKSPACE, "out", "registration.json"), JSON.stringify(receipt, null, 2) + "\n");
console.log(`Run ${receipt.id} ${receipt.status} at ${receipt.request.commitSha}`);
JS
