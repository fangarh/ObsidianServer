#!/usr/bin/env bash
set -euo pipefail
umask 077

profile=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
state=${R5_CLOSED_STATE:-"$HOME/.local/state/obsidian-r55"}
out=${1:?Set a private evidence directory}
baseline=${2:?Set a distinct baseline product SHA}
product=$(cat "$state/product.sha")
book=$(cat "$state/book.sha")
route=${R5_QWEN_URL:-http://qwen-relay:18086/v1}
key_file=${R5_QWEN_KEY_FILE:-/dev/null}
[[ $baseline =~ ^[0-9a-f]{40}$ && $baseline != "$product" ]]
mkdir -p "$out"
r5=(bash "$profile/r5")
job=(bash "$profile/jenkins-run.sh")
run_value() { python3 -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1"; }

"${r5[@]}" acceptance seed
"${r5[@]}" up -d --wait --pull never --no-build worker
"${job[@]}" obsidian-analysis "$book" "$out/bootstrap"
bootstrap=$(run_value id < "$out/bootstrap/registration.json")

(
  "${job[@]}" obsidian-product "$baseline" "$out/baseline"
  "${job[@]}" obsidian-product "$product" "$out/release"
  python3 -c 'import json,sys; x=json.load(sys.stdin); assert x["ready"] and x["rollbackVerified"] and x["rollbackSha"] == sys.argv[1]' \
    "$baseline" < "$out/release/product-$product.json"
) &
release_job=$!
trap 'wait "$release_job" || true' EXIT
"${r5[@]}" acceptance analysis "$bootstrap" > "$out/analysis-bootstrap.json"
"${r5[@]}" acceptance section proposed > "$out/section.json"
section=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["finished"]["runId"])' < "$out/section.json")

"${job[@]}" obsidian-analysis "$book" "$out/replay"
[[ $(run_value id < "$out/replay/registration.json") == "$bootstrap" ]]
refresh=$(bash "$profile/refresh-book.sh")
printf '%s\n' "$refresh" > "$out/refresh.sha"
"${job[@]}" obsidian-analysis "$refresh" "$out/refresh" refresh
"${r5[@]}" acceptance analysis "$(run_value id < "$out/refresh/registration.json")" > "$out/analysis-refresh.json"

trap '"${r5[@]}" hermes-config "$route" "$key_file"; wait "$release_job" || true' EXIT
"${r5[@]}" --profile acceptance up -d --pull never --no-build model-refusal
"${r5[@]}" hermes-config http://model-refusal:18086/v1 /dev/null
"${r5[@]}" acceptance section failed > "$out/model-refusal.json"
"${r5[@]}" --profile acceptance logs --no-color model-refusal > "$out/model-refusal.log"
grep -q '404 model_not_found' "$out/model-refusal.log"
"${r5[@]}" hermes-config http://127.0.0.1:18087/v1 /dev/null
"${r5[@]}" acceptance section failed > "$out/route-refusal.json"
"${r5[@]}" hermes-config "$route" "$key_file"
trap 'wait "$release_job" || true' EXIT
"${r5[@]}" acceptance publish-section "$section" > "$out/section-published-mcp.json"
wait "$release_job"
trap - EXIT
