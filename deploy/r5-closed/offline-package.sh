#!/usr/bin/env bash
set -euo pipefail
umask 077

profile=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
state=${R5_CLOSED_STATE:-"$HOME/.local/state/obsidian-r55"}
action=${1:?Use export or import}
package=${2:?Set a local package directory}

if [[ $action == export ]]; then
  mkdir "$package"
  package=$(realpath "$package")
  git -C "$state/product.git" bundle create "$package/product.bundle" refs/heads/r5-source
  stage=$(mktemp -d)
  trap 'rm -rf -- "$stage"' EXIT
  git init --quiet --bare "$stage/book.git"
  git -C "$stage/book.git" fetch --quiet "$state/catalog/bookreader2.git" "$(cat "$state/book.sha"):refs/heads/main"
  git -C "$stage/book.git" bundle create "$package/bookreader2.bundle" refs/heads/main
  cp "$state/"{product.sha,book.sha} "$package/"
  tar -czf "$package/npm-cache.tar.gz" -C "$state/npm" _cacache
  mapfile -t compose_refs < <(bash "$profile/r5" --profile acceptance config --images | sort -u)
  refs=(node:24.18.0-bookworm@sha256:4ab1b5cdc3a6351cff441a65db3f54ed8b45923ae539555e02aed6d66fb6ef77
    jenkins/jenkins:2.580.3-alpine-jdk21@sha256:00521712eac554271fbeb21d718b8dca6f194f2b5337f055e288ec5ac54cf90e
    "${compose_refs[@]}")
  for ref in "${refs[@]}"; do
    id=$(docker image inspect --format '{{.Id}}' "$ref")
    printf '%s %s\n' "${ref%%@*}" "$id"
  done > "$package/image-ids.txt"
  docker save "${refs[@]%%@*}" | gzip -1 > "$package/images.tar.gz"
  (cd "$package" && sha256sum book.sha product.sha product.bundle bookreader2.bundle image-ids.txt npm-cache.tar.gz images.tar.gz > SHA256SUMS)
elif [[ $action == import ]]; then
  package=$(realpath "$package")
  (cd "$package" && sha256sum -c SHA256SUMS)
  docker load -i "$package/images.tar.gz"
  while read -r ref id; do
    [[ $(docker image inspect --format '{{.Id}}' "$ref") == "$id" ]]
  done < "$package/image-ids.txt"
  stage=$(mktemp -d)
  trap 'rm -rf -- "$stage"' EXIT
  git clone --quiet --branch r5-source "$package/product.bundle" "$stage/product"
  git clone --quiet --branch main "$package/bookreader2.bundle" "$stage/book"
  [[ $(git -C "$stage/product" rev-parse HEAD) == "$(cat "$package/product.sha")" ]]
  [[ $(git -C "$stage/book" rev-parse HEAD) == "$(cat "$package/book.sha")" ]]
  tar -xzf "$package/npm-cache.tar.gz" -C "$stage"
  bash "$profile/r5" prepare "$stage/product" "$(cat "$package/product.sha")" "$stage/book" "$stage/_cacache"
  cp "$package/image-ids.txt" "$state/image-ids.txt"
  cat > "$state/images.env" <<'ENV'
R5_CLOSED_POSTGRES_IMAGE=postgres:19.0-bookworm
R5_CLOSED_GITEA_IMAGE=gitea/gitea:1.26.3-rootless
R5_CLOSED_RELAY_IMAGE=node:24.18.0-bookworm-slim
R5_CLOSED_HERMES_IMAGE=nousresearch/hermes-agent:v1.0.0
ENV
  bash "$profile/r5" --profile acceptance config --quiet
else
  echo "Use export or import" >&2
  exit 2
fi
