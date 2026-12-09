#!/usr/bin/env bash
set -euo pipefail
umask 077

profile=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
job=${1:?Set obsidian-product or obsidian-analysis}
sha=${2:?Set the exact SHA}
out=${3:?Set an output directory}
mode=${4:-bootstrap}
[[ $sha =~ ^[0-9a-f]{40}$ ]]
case "$job" in
  obsidian-product) params=(--data-urlencode "PRODUCT_SHA=$sha");;
  obsidian-analysis) [[ $mode == bootstrap || $mode == refresh ]]
    params=(--data-urlencode "ANALYSIS_SHA=$sha" --data-urlencode "ANALYSIS_MODE=$mode");;
  *) exit 2;;
esac
mkdir -p "$out"
root=http://127.0.0.1:8080
r5=(bash "$profile/r5")
cookie=$("${r5[@]}" exec -T jenkins mktemp)
trap '"${r5[@]}" exec -T jenkins rm -f "$cookie" >/dev/null' EXIT
call() {
  "${r5[@]}" exec -T jenkins sh -c 'exec curl --noproxy "*" -fsS -u "r5-admin:$R5_JENKINS_ADMIN_PASSWORD" "$@"' sh "$@"
}
crumb=$(call -c "$cookie" "$root/crumbIssuer/api/json" |
  python3 -c 'import json,sys; x=json.load(sys.stdin); print(x["crumbRequestField"]+":"+x["crumb"])')
queue=$(call -D - -b "$cookie" -H "$crumb" -X POST "${params[@]}" "$root/job/$job/buildWithParameters" |
  awk 'tolower($1)=="location:" { sub("\r$", "", $2); print $2 }')
[[ $queue =~ /queue/item/[0-9]+/$ ]]
queue=${queue#*://}
queue=/${queue#*/}
number=
for (( attempt=0; attempt<90; attempt++ )); do
  number=$(call "$root${queue}api/json" |
    python3 -c 'import json,sys; x=json.load(sys.stdin); print(x.get("executable", {}).get("number", ""))')
  [[ -z $number ]] || break
  sleep 2
done
[[ $number =~ ^[0-9]+$ ]]
build="$root/job/$job/$number"
echo "Jenkins $job #$number scheduled for $sha"
for (( attempt=0; attempt<300; attempt++ )); do
  call "$build/api/json" > "$out/build.json"
  result=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["result"] or "")' < "$out/build.json")
  if [[ -n $result ]]; then
    call "$build/consoleText" > "$out/console.log"
    echo "Jenkins $job #$number $result"
    [[ $result == SUCCESS ]] || exit 1
    if [[ $job == obsidian-product ]]; then
      for kind in json sha256 tar.gz; do
        call "$build/artifact/out/product-$sha.$kind" > "$out/product-$sha.$kind"
      done
      (cd "$out" && sha256sum -c "product-$sha.sha256")
    else
      call "$build/artifact/out/registration.json" > "$out/registration.json"
    fi
    exit 0
  fi
  sleep 2
done
call "$build/consoleText" > "$out/console.log"
exit 1
