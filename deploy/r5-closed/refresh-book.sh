#!/usr/bin/env bash
set -euo pipefail
umask 077

profile=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
state=${R5_CLOSED_STATE:-"$HOME/.local/state/obsidian-r55"}
git_dir="$state/catalog/bookreader2.git"
base=$(cat "$state/book.sha")
[[ $base == 280c19156d61cbf05eb63d806710af953c8b2491 ]]
[[ $(git -C "$git_dir" rev-parse refs/heads/main) == "$base" ]]
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
git clone --quiet --branch main --no-local "$git_dir" "$stage/book"
printf '\n## Acceptance fixture\n\nThe isolated test keeps the last page number across launches.\n' >> "$stage/book/docs/PRODUCT.md"
git -C "$stage/book" add docs/PRODUCT.md
date=2026-12-10T00:00:00Z
GIT_AUTHOR_DATE=$date GIT_COMMITTER_DATE=$date git -C "$stage/book" \
  -c user.name='R5 acceptance' -c user.email=acceptance@example.invalid commit --quiet -m 'Add isolated acceptance evidence'
git -C "$stage/book" bundle create "$stage/book.bundle" refs/heads/main
chmod 644 "$stage/book.bundle"
r5=(bash "$profile/r5")
"${r5[@]}" cp "$stage/book.bundle" gitea:/tmp/obsidian-r5-refresh.bundle
remote=$(cat "$state/gitea-owner.pass" | "${r5[@]}" exec -T gitea sh -ec '
  IFS= read -r password
  stage=$(mktemp -d)
  trap '\''rm -rf "$stage"; rm -f /tmp/obsidian-r5-refresh.bundle'\'' EXIT
  git clone -q --bare /tmp/obsidian-r5-refresh.bundle "$stage/book.git"
  url="http://r5-owner:$password@127.0.0.1:3000/r5-owner/bookreader2.git"
  git --git-dir="$stage/book.git" push -q "$url" refs/heads/main
  git ls-remote --exit-code "$url" refs/heads/main | cut -f1
')
sha=$(git -C "$stage/book" rev-parse HEAD)
[[ $remote == "$sha" ]]
git -C "$git_dir" fetch --quiet "$stage/book.bundle" refs/heads/main:refs/heads/main
chmod -R a+rX "$git_dir"
printf '%s\n' "$sha"
