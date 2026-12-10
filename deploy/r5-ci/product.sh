#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${R5_PRODUCT_MIRROR:?}" "${R5_PRODUCT_REF:?}" "${PRODUCT_SHA:?}" "${R5_PRODUCT_DB_URL:?}" "${R5_RELEASE_STATE:?}"
out="${WORKSPACE:?}/out"
mkdir -p "$out"
rm -f -- "$out"/product-*.tar.gz "$out"/product-*.sha256 "$out"/product-*.json "$out"/*-readiness.log
[[ $PRODUCT_SHA =~ ^[0-9a-f]{40}$ ]]
[[ $R5_PRODUCT_MIRROR = /* && $R5_RELEASE_STATE = /* ]]
unset R5_ANALYSIS_SOURCES_FILE

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
if [[ -n ${R5_OFFLINE_NPM_CACHE:-} ]]; then
  export npm_config_cache="$work/npm"
  mkdir "$npm_config_cache"
  cp -R "$R5_OFFLINE_NPM_CACHE" "$npm_config_cache/_cacache"
  chmod -R u+rwX "$npm_config_cache"
fi
mirror=$R5_PRODUCT_MIRROR
if [[ $PRODUCT_SHA == "${R5_BASELINE_SHA:-}" && -n ${R5_BASELINE_MIRROR:-} ]]; then mirror=$R5_BASELINE_MIRROR; fi
git --git-dir="$mirror" merge-base --is-ancestor "$PRODUCT_SHA" "$R5_PRODUCT_REF"
git --git-dir="$mirror" archive "$PRODUCT_SHA" > "$work/source.tar"
mkdir "$work/source"
tar -xf "$work/source.tar" -C "$work/source"
cd "$work/source"
if [[ ! -e tools/r1-docker/repositories.json ]]; then printf '[]\n' > tools/r1-docker/repositories.json; fi
for package in . tools/r0-identity apps/server apps/worker apps/web; do
  (cd "$package" && npm ci --offline --ignore-scripts --no-audit --no-fund && npm run typecheck)
done

for suite in R1_IDENTITY R1_PROJECTS R2_DOCUMENTS R23_COMMENTS R24_SECTIONS R25_PROMPTS R26_GENERATION \
  R31_ARCHITECTURE R32_CODE_LINKS R41_ACCESS R41_MCP R41_WRITE_DOMAIN R5_CI R6; do
  export "${suite}_TEST_DATABASE_URL=$R5_PRODUCT_DB_URL"
done
npm run test:memory
npm run r0:check
npm run r0:permalink
(cd apps/server && node --import tsx --test test/*.test.ts)
(cd apps/worker && npm test)
(cd apps/web && node --import ../server/node_modules/tsx/dist/loader.mjs --test test/*.test.ts && npm run build)

mkdir "$work/release"
tar -xf "$work/source.tar" -C "$work/release"
if [[ ! -e $work/release/tools/r1-docker/repositories.json ]]; then
  printf '[]\n' > "$work/release/tools/r1-docker/repositories.json"
fi
mkdir "$work/release/apps/web/dist"
cp -a apps/web/dist/. "$work/release/apps/web/dist/"
mkdir -p "$work/release/apps/server/node_modules"
(cd "$work/release/apps/server" && npm ci --offline --omit=dev --ignore-scripts --no-audit --no-fund)
ln -s apps/server/node_modules "$work/release/node_modules"
printf '%s\n' "$PRODUCT_SHA" > "$work/release/SOURCE_SHA"
artifact="product-$PRODUCT_SHA.tar.gz"
tar -czf "$out/$artifact" -C "$work/release" .
(cd "$out" && sha256sum "$artifact" > "product-$PRODUCT_SHA.sha256")

bash "${R5_JOB_SCRIPTS:?}/release-test.sh" "$out" "$PRODUCT_SHA"
