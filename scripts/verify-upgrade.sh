#!/usr/bin/env bash
set -euo pipefail

image="${1:?usage: verify-upgrade.sh <image-tag> <run-suffix>}"
suffix="${2:?usage: verify-upgrade.sh <image-tag> <run-suffix>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

previous="$(git tag --list 'v[0-9]*.[0-9]*.[0-9]*' --sort=-v:refname | head -n 1)"
if [ -z "$previous" ]; then
  echo "the repository has no vX.Y.Z tag to upgrade from" >&2
  exit 1
fi

project="pharos-up-${suffix}"
old_image="pharos:upgrade-from-${suffix}"
export COMPOSE_PROJECT_NAME="$project"
export PHAROS_PUBLISH="127.0.0.1:"
file=(-f compose.example.yaml)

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

old="$(mktemp -d)"
cleanup() {
  docker compose -p "$project" down --volumes --remove-orphans
  docker image rm "$old_image" >/dev/null 2>&1 || true
  rm -rf "$old"
  if [ -n "$(leftovers)" ]; then
    echo "the compose project ${project} left containers, volumes or networks behind" >&2
    exit 1
  fi
}
trap cleanup EXIT

db_password="$(openssl rand -hex 24)"
export PHAROS_SECRET_DB_PASSWORD="$db_password"
export PHAROS_SECRET_ENCRYPTION_KEY="$(openssl rand -base64 32)"
export PHAROS_SECRET_ADMIN_PASSWORD="$(openssl rand -base64 18)"

health() {
  docker compose "${file[@]}" exec -T app node --input-type=module -e '
    const response = await fetch("http://127.0.0.1:3000/health")
    const body = await response.json()
    if (response.status !== 200 || body.status !== "ok") {
      console.error("GET /health answered " + response.status)
      process.exit(1)
    }
  '
}

echo "the previous release is ${previous}; building its image from its own files"
git archive "$previous" | tar -x -C "$old"
old_user="$(sed -n 's/^ *POSTGRES_USER: //p' "$old/compose.example.yaml")"
old_database="$(sed -n 's/^ *POSTGRES_DB: //p' "$old/compose.example.yaml")"
if [ -z "$old_user" ] || [ -z "$old_database" ]; then
  echo "the compose example of ${previous} names no Postgres user or database" >&2
  exit 1
fi
export PHAROS_SECRET_STORE_URL="postgres://${old_user}:$db_password@db:5432/${old_database}"
docker build -t "$old_image" "$old"

echo "starting ${previous} with its own compose example"
# A release made before the rename reads DBOS_UI_ variables; a later one reads PHAROS_.
old_prefix=PHAROS_
if grep -q 'DBOS_UI_' "$old/compose.example.yaml"; then
  old_prefix=DBOS_UI_
fi
old_env=(
  "${old_prefix}IMAGE=$old_image"
  "${old_prefix}PUBLISH=$PHAROS_PUBLISH"
  "${old_prefix}SECRET_DB_PASSWORD=$PHAROS_SECRET_DB_PASSWORD"
  "${old_prefix}SECRET_STORE_URL=$PHAROS_SECRET_STORE_URL"
  "${old_prefix}SECRET_ENCRYPTION_KEY=$PHAROS_SECRET_ENCRYPTION_KEY"
  "${old_prefix}SECRET_ADMIN_PASSWORD=$PHAROS_SECRET_ADMIN_PASSWORD"
)
(cd "$old" && env "${old_env[@]}" docker compose -p "$project" -f compose.example.yaml up -d --pull never --wait --wait-timeout 300)
PHAROS_IMAGE="$old_image" health

echo "upgrading the same store to ${image}"
PHAROS_IMAGE="$image" docker compose -p "$project" "${file[@]}" up -d --pull never --wait --wait-timeout 300
PHAROS_IMAGE="$image" health
docker compose "${file[@]}" exec -T \
  -e PROBE_BASE="http://127.0.0.1:3000" -e PROBE_USERNAME=admin -e PROBE_PASSWORD_FILE=/run/secrets/admin_password \
  app node --input-type=module - < scripts/probe-app.mjs
echo "upgrade from ${previous} verified"
