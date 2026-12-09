#!/usr/bin/env bash
set -euo pipefail

profile=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
state="$HOME/.local/state/obsidian-r5-environment"
curl_local=(curl --disable --noproxy '*' --silent --show-error --max-time 10)

check_user() {
  local password=$1 endpoint=$2 field=$3
  printf 'user = "r5-admin:%s"\n' "$password" |
    "${curl_local[@]}" --fail --config - "$endpoint" |
    python3 -c 'import json, sys; assert json.load(sys.stdin)[sys.argv[1]] == "r5-admin"' "$field"
}

"${curl_local[@]}" --fail http://127.0.0.1:40504/api/healthz >/dev/null
check_user "$(< "$state/gitea-admin.pass")" http://127.0.0.1:40504/api/v1/user login
[[ $("${curl_local[@]}" --output /dev/null --write-out '%{http_code}' http://127.0.0.1:40504/api/v1/user) == 403 ]]
printf 'Gitea: health, PostgreSQL-backed login and anonymous denial OK\n'

"${curl_local[@]}" --fail http://127.0.0.1:40505/login >/dev/null
jenkins_password=$(sed -n 's/^R5_JENKINS_ADMIN_PASSWORD=//p' "$state/jenkins.env")
check_user "$jenkins_password" http://127.0.0.1:40505/whoAmI/api/json name
[[ $("${curl_local[@]}" --output /dev/null --write-out '%{http_code}' http://127.0.0.1:40505/api/json) == 403 ]]
printf 'Jenkins: health, login and anonymous denial OK\n'

bash "$profile/r5" exec -T jenkins "${curl_local[@]}" --fail http://gitea:3000/api/healthz >/dev/null
bash "$profile/r5" exec -T jenkins "${curl_local[@]}" --fail --cacert /r5/platform-ca.pem \
  --connect-to 127.0.0.1:40416:platform-route:40416 https://127.0.0.1:40416/health/ready |
  python3 -c 'import json, sys; assert json.load(sys.stdin)["status"] == "ready"'
printf 'Jenkins: internal Gitea and CA-verified platform readiness OK\n'
