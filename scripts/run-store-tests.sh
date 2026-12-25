#!/usr/bin/env bash
# usage: run-store-tests.sh [SUFFIX [FILE...]], or run-store-tests.sh --remove SUFFIX
# STORE_SUITE is store (the default) or contract; FILE is a test file of that suite.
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
suite="${STORE_SUITE:-store}"
network="pharos-store-net-${suffix}"
store="pharos-store-pg-${suffix}"
dbos_store="pharos-store-pg-dbos-${suffix}"
old_store="pharos-store-pg14-${suffix}"
other_store="pharos-store-pg-other-${suffix}"
runner="pharos-store-node-${suffix}"
pickle_check="pharos-store-pickle-${suffix}"
provider="pharos-store-dex-${suffix}"
node_image="node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc"
dex_image="ghcr.io/dexidp/dex:v2.46.1@sha256:65b72ca0f4b0bf6d4ada84ec21da8851782563404ac7b8f926923d27ceced9ab"
password="store-test-${suffix}"

pg_names=()
pg_mounts=()

report_postgres() {
  local status="$1" i name mount
  for i in "${!pg_names[@]}"; do
    name="${pg_names[$i]}"
    mount="${pg_mounts[$i]%%:*}"
    echo "::group::Postgres ${name}: tmpfs use and the largest databases"
    timeout 60 docker exec "$name" df -h "$mount" || true
    timeout 60 docker exec "$name" du -sh "$mount" || true
    timeout 60 docker exec "$name" psql -U postgres -h 127.0.0.1 -X -c \
      "select datname, pg_size_pretty(pg_database_size(datname)) as size from pg_database order by pg_database_size(datname) desc limit 8" || true
    echo "::endgroup::"
    if [ "$status" -ne 0 ]; then
      echo "::group::Postgres ${name}: last 200 log lines"
      timeout 60 docker logs --tail 200 "$name" 2>&1 || true
      echo "::endgroup::"
    fi
  done
}

remove() {
  docker rm -f -v "$runner" "$pickle_check" "$provider" "$store" "$dbos_store" "$old_store" "$other_store" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}

cleanup() {
  local status=$?
  if [ "$remove_only" != 1 ]; then
    report_postgres "$status"
  fi
  remove
}

if [ "$remove_only" = 1 ]; then
  cleanup
  exit 0
fi

: "${STORE_PG_IMAGE:?the Postgres image of the app store, an exact postgres:<major>.<minor>-alpine tag with its digest}"
: "${DBOS_PG_IMAGE:?the Postgres image of the DBOS databases and of the second cluster; the same value as STORE_PG_IMAGE runs both on one server}"
: "${OLD_PG_IMAGE:?the unsupported Postgres 14 image the connection check must refuse}"
: "${STORE_PG_MAJOR:?the Postgres major the store must run on, stated independently of the image tag}"
: "${DBOS_PG_MAJOR:?the Postgres major the DBOS databases must run on, stated independently of the image tag}"


[ "$suite" = store ] || [ "$suite" = contract ] || {
  echo "STORE_SUITE=$suite is neither store nor contract" >&2
  exit 1
}

store_major="$STORE_PG_MAJOR"
dbos_major="$DBOS_PG_MAJOR"

trap cleanup EXIT
# A rerun has the names of the attempt before it, whose containers are left when its machine stopped.
remove

# A Docker call that does not answer must fail the job by name; no retry.
bounded() {
  local what="$1" seconds="$2" rc=0
  shift 2
  timeout "$seconds" "$@" || rc=$?
  if [ "$rc" -eq 124 ]; then
    echo "$what did not finish within $seconds seconds; the Docker daemon is not answering" >&2
    exit 1
  fi
  return "$rc"
}

start_postgres() {
  local tmpfs
  tmpfs="$(ci_pg_tmpfs "$2" "$4")"
  pg_names+=("$1")
  pg_mounts+=("$tmpfs")
  bounded "starting $1" 120 docker run -d --name "$1" --network "$network" --memory "$3" --memory-swap "$3" \
    --tmpfs "$tmpfs" -e POSTGRES_PASSWORD="$password" "$2" postgres "${CI_PG_SETTINGS[@]}" >/dev/null
}

wait_ready() {
  local deadline=$((SECONDS + 60))
  until docker exec "$1" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "the $2 did not become ready within 60 seconds" >&2
      docker logs "$1" >&2
      exit 1
    fi
    sleep 1
  done
}

python_image="python:3.15-slim@sha256:65a65fc7b30b06cb6df4930fd4650697cb23f4c2698ab81fc87e4b031bc36928"
bounded "creating $pickle_check" 120 docker create --name "$pickle_check" --network none --memory 128m --memory-swap 128m \
  "$python_image" python -I /marker/make.py --verify --check /marker/marker.ts >/dev/null
bounded "copying into $pickle_check" 120 docker cp tests/store/pickle-marker "$pickle_check":/marker
bounded "the pickle marker check" 120 docker start -a "$pickle_check"

bounded "creating $network" 120 docker network create "$network" >/dev/null
start_postgres "$store" "$STORE_PG_IMAGE" 3g 2g
start_postgres "$old_store" "$OLD_PG_IMAGE" 512m 256m
start_postgres "$other_store" "$DBOS_PG_IMAGE" 2g 1g
if [ "$DBOS_PG_IMAGE" = "$STORE_PG_IMAGE" ]; then
  dbos_host="$store"
else
  start_postgres "$dbos_store" "$DBOS_PG_IMAGE" 3g 2g
  dbos_host="$dbos_store"
  wait_ready "$dbos_store" "DBOS test database (Postgres ${dbos_major})"
fi
wait_ready "$store" "store test database (Postgres ${store_major})"
wait_ready "$old_store" "Postgres 14 test database"
wait_ready "$other_store" "second cluster (Postgres ${dbos_major})"

bounded "creating $provider" 120 docker create --name "$provider" --network "$network" --memory 256m --memory-swap 256m \
  "$dex_image" dex serve /etc/dex/config.yaml >/dev/null
bounded "copying into $provider" 120 docker cp tests/store/oidc/dex.yaml "$provider":/etc/dex/config.yaml
bounded "starting $provider" 120 docker start "$provider" >/dev/null

bounded "starting $runner" 120 docker run -d --name "$runner" --network "$network" --memory 2g --memory-swap 2g \
  "$node_image" sleep infinity >/dev/null
bounded "preparing $runner" 120 docker exec "$runner" mkdir /work
COPYFILE_DISABLE=1 tar --no-xattrs --exclude='._*' --exclude=node_modules --exclude=.output --exclude=.git -cf - . | bounded "copying the source into $runner" 300 docker cp - "$runner":/work
docker exec -w /work "$runner" npm ci
deadline=$((SECONDS + 60))
until docker exec "$runner" node -e "fetch('http://${provider}:5556/dex/.well-known/openid-configuration').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "the OIDC test provider did not become ready within 60 seconds" >&2
    docker logs "$provider" >&2
    exit 1
  fi
  sleep 1
done
if [ "$suite" = store ]; then docker exec -w /work "$runner" npm run build; fi
echo "store on Postgres ${store_major}, DBOS databases on Postgres ${dbos_major}, refusal test on Postgres 14"
docker exec -w /work -e PHAROS_TEST_OIDC_UPSTREAM="http://${provider}:5556" -e PHAROS_TEST_PG_URL="postgres://postgres:${password}@${store}:5432/postgres" \
  -e PHAROS_TEST_DBOS_PG_URL="postgres://postgres:${password}@${dbos_host}:5432/postgres" \
  -e PHAROS_TEST_OLD_PG_URL="postgres://postgres:${password}@${old_store}:5432/postgres" \
  -e PHAROS_TEST_OTHER_PG_URL="postgres://postgres:${password}@${other_store}:5432/postgres" \
  -e PHAROS_TEST_STORE_PG_MAJOR="$store_major" -e PHAROS_TEST_DBOS_PG_MAJOR="$dbos_major" \
  "$runner" npx vitest run -c "vitest.${suite}.config.ts" "$@"
