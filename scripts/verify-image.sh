#!/usr/bin/env bash
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/ci-postgres.sh"

image="${1:?usage: verify-image.sh <image-tag> [run-suffix] [expected-version]}"
suffix="${2:-$$}"
expected_version="${3:-}"
running="pharos-verify-${suffix}"
unconfigured="pharos-verify-unconfigured-${suffix}"
noauth="pharos-verify-noauth-${suffix}"
nokey="pharos-verify-nokey-${suffix}"
store="pharos-verify-store-${suffix}"
network="pharos-verify-net-${suffix}"
postgres_image="postgres:19.0-alpine@sha256:8b0ff4cdf221f0c53d7fcda681d3b461be725c492cd881c5ec9c0ad25023f188"
store_password="verify-$suffix"
store_url="postgres://postgres:${store_password}@${store}:5432/postgres"
encryption_key="MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="

cleanup() {
  docker rm -f "$running" "$unconfigured" "$noauth" "$nokey" "$store" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT
# A rerun has the names of the attempt before it, whose containers are left when its machine stopped.
cleanup

docker network create "$network" >/dev/null
docker run -d --name "$store" --network "$network" --memory 768m --memory-swap 768m \
  --tmpfs "$(ci_pg_tmpfs "$postgres_image" 256m)" \
  -e POSTGRES_PASSWORD="$store_password" "$postgres_image" postgres "${CI_PG_SETTINGS[@]}" >/dev/null
store_deadline=$((SECONDS + 60))
until docker exec "$store" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; do
  if [ "$SECONDS" -ge "$store_deadline" ]; then
    echo "the store database did not become ready within 60 seconds" >&2
    docker logs "$store" >&2
    exit 1
  fi
  sleep 1
done

docker run -d --name "$running" --network "$network" --memory 512m --memory-swap 512m \
  -e PHAROS_STORE_URL="$store_url" -e PHAROS_AUTH_MODE=insecure-no-auth \
  -e PHAROS_ENCRYPTION_KEY="$encryption_key" "$image" >/dev/null

probe() {
  docker exec "$running" node -e "fetch('http://127.0.0.1:3000$1').then(async (r) => { const t = await r.text(); process.stdout.write(r.status + ' ' + t); process.exit(0) }, (e) => { process.stderr.write(String(e)); process.exit(1) })"
}

deadline=$((SECONDS + 60))
if [ -n "$expected_version" ]; then
  health_answer="200 {\"status\":\"ok\",\"version\":\"${expected_version}\"}"
else
  health_answer='200 {"status":"ok"'
fi
until [[ "$(probe /health 2>/dev/null || true)" == "$health_answer"* ]]; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "health route did not answer 200 within 60 seconds" >&2
    docker logs "$running" >&2
    exit 1
  fi
  sleep 1
done
echo "health route answered 200 from the container"

page="$(probe /)"
case "$page" in
  "200 "*"Pharos"*) echo "home page answered 200 from the container" ;;
  *)
    echo "home page did not answer 200 with the app shell" >&2
    exit 1
    ;;
esac

docker run --name "$unconfigured" --memory 512m --memory-swap 512m "$image" >/dev/null 2>&1 && status=0 || status=$?
if [ "$status" -eq 0 ]; then
  echo "container started without PHAROS_STORE_URL; it must exit non-zero" >&2
  exit 1
fi
if ! docker logs "$unconfigured" 2>&1 | grep -q 'PHAROS_STORE_URL is required'; then
  echo "container exited $status without a message naming PHAROS_STORE_URL" >&2
  docker logs "$unconfigured" >&2
  exit 1
fi
echo "container without PHAROS_STORE_URL exited $status naming the setting"

docker run --name "$noauth" --network "$network" --memory 512m --memory-swap 512m \
  -e PHAROS_STORE_URL="$store_url" "$image" >/dev/null 2>&1 && status=0 || status=$?
if [ "$status" -eq 0 ]; then
  echo "container started without PHAROS_AUTH_MODE; it must exit non-zero" >&2
  exit 1
fi
if ! docker logs "$noauth" 2>&1 | grep -q 'PHAROS_AUTH_MODE is required'; then
  echo "container exited $status without a message naming PHAROS_AUTH_MODE" >&2
  docker logs "$noauth" >&2
  exit 1
fi
echo "container without PHAROS_AUTH_MODE exited $status naming the setting"

docker run --name "$nokey" --network "$network" --memory 512m --memory-swap 512m \
  -e PHAROS_STORE_URL="$store_url" -e PHAROS_AUTH_MODE=insecure-no-auth "$image" >/dev/null 2>&1 && status=0 || status=$?
if [ "$status" -eq 0 ]; then
  echo "container started without PHAROS_ENCRYPTION_KEY; it must exit non-zero" >&2
  exit 1
fi
if ! docker logs "$nokey" 2>&1 | grep -q 'PHAROS_ENCRYPTION_KEY is required'; then
  echo "container exited $status without a message naming PHAROS_ENCRYPTION_KEY" >&2
  docker logs "$nokey" >&2
  exit 1
fi
echo "container without PHAROS_ENCRYPTION_KEY exited $status naming the setting"
