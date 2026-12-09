#!/bin/sh
set -eu
IFS= read -r owner
IFS= read -r reader

if gitea admin user list | awk '$2 == "r5-owner" { found = 1 } END { exit !found }'; then
  echo "Gitea already contains the acceptance owner. Use a fresh project or restore the existing state." >&2
  exit 1
fi
gitea admin user create --username r5-owner --email owner@example.invalid \
  --admin --must-change-password=false --password "$owner" >/dev/null
gitea admin user create --username r5-reader --email reader@example.invalid \
  --must-change-password=false --password "$reader" >/dev/null

for name in bookreader2 obsidian-product; do
  case "$name" in
    bookreader2) path=/tmp/r5-seed/bookreader2.git; branch=main ;;
    obsidian-product) path=/tmp/r5-seed/product.git; branch=r5-source ;;
  esac
  metadata=$(curl --silent --show-error --fail-with-body --user "r5-owner:$owner" \
    -H 'Content-Type: application/json' -d "{\"name\":\"$name\",\"private\":true,\"default_branch\":\"$branch\"}" \
    http://127.0.0.1:3000/api/v1/user/repos)
  [ "$name" != bookreader2 ] || printf '%s' "$metadata" | grep -Eq '^\{"id":1,'
  printf '%s' "$metadata" | grep -q '"private":true'
  git -c safe.directory="$path" --git-dir="$path" push --quiet \
    "http://r5-owner:$owner@127.0.0.1:3000/r5-owner/$name.git" "refs/heads/$branch"
  git ls-remote --exit-code "http://r5-owner:$owner@127.0.0.1:3000/r5-owner/$name.git" "refs/heads/$branch" |
    awk -v repo="$name" '{ print repo, $1 }'
done
curl --silent --show-error --fail-with-body --user "r5-owner:$owner" -X PUT \
  -H 'Content-Type: application/json' -d '{"permission":"read"}' \
  http://127.0.0.1:3000/api/v1/repos/r5-owner/bookreader2/collaborators/r5-reader
code=$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  'http://127.0.0.1:3000/r5-owner/bookreader2.git/info/refs?service=git-upload-pack')
case "$code" in 401|404) ;; *) exit 1;; esac
echo "Anonymous checkout refused with HTTP $code"
