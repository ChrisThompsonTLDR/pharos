#!/usr/bin/env bash
# usage: run-shell-browser-tests.sh [SUFFIX [PLAYWRIGHT ARGUMENT...]], or run-shell-browser-tests.sh --remove SUFFIX
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/ci-postgres.sh"

remove_only=0
if [ "${1:-}" = "--remove" ]; then
  remove_only=1
  shift
  : "${1:?the run suffix whose containers to remove}"
fi

suffix="${1:-$$}"
[ "$#" -eq 0 ] || shift
network="pharos-shell-net-${suffix}"
store="pharos-shell-pg-${suffix}"
runner="pharos-shell-run-${suffix}"
postgres_image="postgres:19.0-alpine@sha256:8b0ff4cdf221f0c53d7fcda681d3b461be725c492cd881c5ec9c0ad25023f188"
playwright_image="mcr.microsoft.com/playwright:v1.65.1-noble@sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579"
password="shell-test-${suffix}"

cleanup() {
  docker rm -f "$runner" "$store" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
if [ "$remove_only" = 1 ]; then
  cleanup
  exit 0
fi
trap cleanup EXIT
# A rerun has the names of the attempt before it, whose containers are left when its machine stopped.
cleanup

docker network create "$network" >/dev/null
docker run -d --name "$store" --network "$network" --memory 768m --memory-swap 768m \
  --tmpfs "$(ci_pg_tmpfs "$postgres_image" 256m)" \
  -e POSTGRES_PASSWORD="$password" "$postgres_image" postgres "${CI_PG_SETTINGS[@]}" >/dev/null
deadline=$((SECONDS + 60))
until docker exec "$store" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "the shell test database did not become ready within 60 seconds" >&2
    docker logs "$store" >&2
    exit 1
  fi
  sleep 1
done

docker run -d --name "$runner" --network "$network" --ipc=host --memory 2g --memory-swap 2g \
  "$playwright_image" sleep infinity >/dev/null
docker exec "$runner" mkdir /work
COPYFILE_DISABLE=1 tar --no-xattrs --exclude='._*' --exclude=node_modules --exclude=.output --exclude=.git -cf - . | docker cp - "$runner":/work
docker exec -w /work "$runner" npm ci
docker exec -w /work "$runner" npm run build
docker exec -w /work -e PHAROS_STORE_URL="postgres://postgres:${password}@${store}:5432/postgres" \
  "$runner" npx playwright test --config tests/shell/playwright.config.ts "$@"
