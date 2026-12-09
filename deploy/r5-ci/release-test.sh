#!/usr/bin/env bash
set -euo pipefail
umask 077
out=$1
sha=$2
state=${R5_RELEASE_STATE:?}
[[ $sha =~ ^[a-f0-9]{40}$ ]]
mkdir -p "$state"
previous=
[[ ! -f $state/active ]] || read -r previous < "$state/active"
[[ -z $previous || $previous =~ ^[a-f0-9]{40}$ ]]
[[ -z $previous || $previous != "$sha" ]] || previous=$(cat "$state/previous" 2>/dev/null || true)

stage=$(mktemp -d "$state/release.XXXXXXXX")
app_pid=
cleanup() {
  if [[ -n $app_pid ]]; then kill "$app_pid" 2>/dev/null || true; wait "$app_pid" 2>/dev/null || true; fi
}
trap cleanup EXIT
(cd "$out" && sha256sum -c "product-$sha.sha256")
tar -xzf "$out/product-$sha.tar.gz" -C "$stage"
[[ $(cat "$stage/SOURCE_SHA") == "$sha" && -s $stage/apps/web/dist/index.html ]]

prepare() {
  local release=$1
  local schema=$2
  (cd "$release/apps/server" && node --input-type=module - "$schema" <<'JS'
import pg from "pg";
const schema = process.argv[2];
if (!/^release_[a-f0-9]{12}_[a-z0-9]+$/u.test(schema)) throw new Error("Invalid release schema");
const client = new pg.Client({ connectionString: process.env.R5_PRODUCT_DB_URL });
await client.connect();
try {
  await client.query(`CREATE SCHEMA ${schema}`);
} finally {
  await client.end();
}
JS
  )
}

check_release() {
  local release=$1 schema=$2 label=$3
  local release_url
  release_url=$(node --input-type=module -e 'const u = new URL(process.env.R5_PRODUCT_DB_URL);
    u.searchParams.set("options", "-c search_path=" + process.argv[1]); console.log(u.href)' "$schema")
  (
    cd "$release/apps/server"
    export DATABASE_URL="$release_url" HOST=127.0.0.1 PORT="${R5_RELEASE_PORT:-30687}"
    export APP_ORIGIN=https://release.example.invalid OIDC_ISSUER=https://identity.example.invalid
    export OIDC_CLIENT_ID=release-check OIDC_CLIENT_SECRET=disposable-placeholder
    export R1_REPOSITORY_FIXTURE_FILE="$release/tools/r1-docker/repositories.json"
    node src/db/migrate-cli.ts
    exec node --import tsx src/main.ts
  ) > "$out/$label-readiness.log" 2>&1 &
  app_pid=$!
  for (( attempt=0; attempt<50; attempt++ )); do
    kill -0 "$app_pid" 2>/dev/null || break
    if [[ $(curl -fsS --noproxy '*' "http://127.0.0.1:${R5_RELEASE_PORT:-30687}/health/ready" 2>/dev/null) == '{"status":"ready"}' ]]; then
      cleanup
      app_pid=
      echo "$label $(cat "$release/SOURCE_SHA") ready"
      return
    fi
    sleep 0.2
  done
  cat "$out/$label-readiness.log"
  return 1
}

schema="release_${sha:0:12}_$(date +%s%N | tr -cd '0-9')"
prepare "$stage" "$schema"
check_release "$stage" "$schema" candidate
printf '%s\n%s\n' "$stage" "$schema" > "$state/$sha"
printf '%s\n' "$sha" > "$state/active.next"
mv -f "$state/active.next" "$state/active"
rollback_verified=false
if [[ -n $previous ]]; then
  if ! { read -r old_release; read -r old_schema; } < "$state/$previous" ||
     [[ $(cat "$old_release/SOURCE_SHA") != "$previous" ]] ||
     ! check_release "$old_release" "$old_schema" rollback; then
    exit 1
  fi
  printf '%s\n' "$previous" > "$state/active.next"
  mv -f "$state/active.next" "$state/active"
  rollback_verified=true
fi
printf '%s\n' "$previous" > "$state/previous"
printf '{"sourceSha":"%s","ready":true,"rollbackVerified":%s,"rollbackSha":"%s"}\n' \
  "$sha" "$rollback_verified" "$previous" > "$out/product-$sha.json"
