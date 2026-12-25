#!/usr/bin/env bash
set -euo pipefail

image="${1:?usage: verify-quick-start.sh <image-tag> <run-suffix>}"
suffix="${2:?usage: verify-quick-start.sh <image-tag> <run-suffix>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

project="pharos-qs-${suffix}"
export COMPOSE_PROJECT_NAME="$project"
export PHAROS_IMAGE="$image"
export PHAROS_PUBLISH="127.0.0.1:"
export PHAROS_PROXY_PUBLISH="127.0.0.1:"
files=(-f compose.example.yaml -f compose.proxy.example.yaml)

leftovers() {
  docker ps -a --filter "label=com.docker.compose.project=${project}" -q
  docker volume ls --filter "label=com.docker.compose.project=${project}" -q
  docker network ls --filter "label=com.docker.compose.project=${project}" -q
}

# A rerun has the project name of the attempt before it, whose containers are left when its machine stopped.
if [ -n "$(leftovers)" ]; then
  docker compose -p "$project" down --volumes --remove-orphans
fi
if [ -n "$(leftovers)" ]; then
  echo "the compose project ${project} already has containers, volumes or networks; remove it first" >&2
  exit 1
fi
if [ -e "$root/.env" ]; then
  echo ".env already exists; the quick start must run from an empty checkout" >&2
  exit 1
fi

steps="$(mktemp)"
cleanup() {
  docker compose -p "$project" down --volumes --remove-orphans
  rm -f "$root/.env" "$steps"
  if [ -n "$(leftovers)" ]; then
    echo "the compose project ${project} left containers, volumes or networks behind" >&2
    exit 1
  fi
}
trap cleanup EXIT

awk '/<!-- quick-start:begin -->/{open=1; next} /<!-- quick-start:end -->/{open=0} open && /^```/{fence=!fence; next} open && fence{print}' README.md > "$steps"
if ! grep -q 'docker compose -f compose.example.yaml up' "$steps"; then
  echo "the README quick start block holds no docker compose command" >&2
  exit 1
fi
echo "running the README quick start:"
cat "$steps"
bash -euo pipefail "$steps"

rendered="$(docker compose "${files[@]}" config)"
if printf '%s\n' "$rendered" | grep -Eq '^[[:space:]]+(type: bind|file:)'; then
  echo "the compose files bind-mount a host path; that does not work on the CI runner, which talks to a separate Docker daemon" >&2
  exit 1
fi

probe() {
  docker compose "${files[@]}" exec -T \
    -e PROBE_BASE="$1" -e PROBE_USERNAME=admin -e PROBE_PASSWORD_FILE=/run/secrets/admin_password \
    ${2:+-e PROBE_ORIGIN="$2"} \
    app node --input-type=module - < scripts/probe-app.mjs
}

echo "the app, directly:"
probe "http://127.0.0.1:3000"

echo "the app behind the documented nginx configuration:"
docker compose "${files[@]}" up -d --wait --wait-timeout 300
probe "http://proxy" "http://proxy"
echo "quick start and reverse proxy verified"
