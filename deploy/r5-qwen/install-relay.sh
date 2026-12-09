#!/bin/sh
set -eu

deployment=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
socket_dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/obsidian-r5-qwen"
network=obsidian-r5-qwen
subnet=10.245.86.0/29
container=obsidian-r5-qwen-relay
image=node@sha256:39859378a4e87a6e23bc950c3c4dc9e13d3892e744d1810e77e79f41863d0b80
label=org.obsidian.deployment=r5-qwen

docker info --format '{{join .SecurityOptions " "}}' | grep -qw 'name=rootless' || {
    echo 'The selected Docker daemon must be rootless.' >&2
    exit 1
}
docker image inspect "$image" >/dev/null
systemctl --user link "$deployment/obsidian-r5-qwen@.service"
systemctl --user enable --now "$deployment/obsidian-r5-qwen.socket"
test -S "$socket_dir/api.sock"

if ! docker network inspect "$network" >/dev/null 2>&1; then
    docker network create --internal --subnet "$subnet" --label "$label" "$network"
fi
network_config=$(docker network inspect --format '{{.Internal}} {{index .Labels "org.obsidian.deployment"}}' "$network")
if [ "$network_config" != 'true r5-qwen' ]; then
    echo 'The selected network must belong to R5 Qwen and be internal.' >&2
    exit 1
fi

if docker container inspect "$container" >/dev/null 2>&1; then
    container_label=$(docker container inspect --format '{{index .Config.Labels "org.obsidian.deployment"}}' "$container")
    if [ "$container_label" != r5-qwen ]; then
        echo 'The existing relay container does not belong to R5 Qwen.' >&2
        exit 1
    fi
    docker start "$container"
    exit 0
fi

docker run -d --name "$container" --label "$label" --pull never --restart unless-stopped \
    --network "$network" --network-alias qwen-relay --user 0:0 --cap-drop ALL \
    --security-opt no-new-privileges=true --read-only \
    --mount "type=bind,src=$socket_dir,dst=/run/qwen,readonly" \
    --mount "type=bind,src=$deployment/relay.mjs,dst=/relay.mjs,readonly" \
    "$image" node /relay.mjs
