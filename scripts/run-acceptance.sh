#!/usr/bin/env bash
set -euo pipefail

stage="${1:?the stage: limits, postgres, data, sweep, verdict or cleanup}"

work=/work
data="$work/pgdata"
out="${ACCEPT_OUT:-$PWD/acceptance-out}"
pg_major="${PG_MAJOR:?the Postgres major to install from the PostgreSQL apt repository}"
bin="/usr/lib/postgresql/$pg_major/bin"
pgdg_key_sha256="0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76"
admin_url="postgresql://postgres@127.0.0.1:5432"
database=dbosload

rows="${ROWS:?ROWS is the number of workflow_status rows}"
thin="${THIN:?THIN is 1 for every detail row, or N for one detail row in N}"

fail() {
  echo "::error::$*" >&2
  exit 1
}

case "$stage" in
limits)
  [ "$rows" -ge 1000000 ] || fail "$rows rows is below the 1000000 the sweep needs to find five distinct rare workflow names"
  [ -f /.dockerenv ] || fail "this job is not inside a container: nothing here may run on a host"
  if [ -S /var/run/docker.sock ] || [ -S /run/docker.sock ] || [ -n "${DOCKER_HOST:-}" ]; then
    fail "the job can reach a Docker daemon, so it is not the sandboxed job this workflow was written for"
  fi
  memory="$(cat /sys/fs/cgroup/memory.max)"
  cpus="$(cat /sys/fs/cgroup/cpu.max)"
  [ "$memory" != max ] || fail "the job container has no memory limit (cgroup memory.max is max); the heavy job refuses to run unbounded"
  case "${cpus%% *}" in max) fail "the job container has no CPU limit (cgroup cpu.max is max); the heavy job refuses to run unbounded" ;; esac
  [ "$memory" -ge 5800000000 ] || fail "the job container memory limit is $memory bytes, below the 5.8 GB the Postgres settings were sized for"
  mkdir -p "$work"
  available_gb="$(df -BG --output=avail "$work" | tail -1 | tr -dc 0-9)"
  need_gb="$(awk -v rows="$rows" -v thin="$thin" 'BEGIN { printf "%d", rows / 1e6 * (0.4 + 3.1 / thin) * 1.4 + 25 }')"
  echo "memory.max=$memory cpu.max=$cpus free_disk_gb=$available_gb need_disk_gb=$need_gb rows=$rows thin=$thin"
  [ "$available_gb" -ge "$need_gb" ] || fail "only $available_gb GB free for $rows rows, which needs about $need_gb GB"
  major="$(node -p "process.versions.node.split('.')[0]")"
  minor="$(node -p "process.versions.node.split('.')[1]")"
  if [ "$major" -lt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 22 ]; }; then
    fail "node $(node -v) is older than 22.22, the minimum in package.json"
  fi
  ;;
postgres)
  mkdir -p "$work"
  export DEBIAN_FRONTEND=noninteractive
  timeout 600 apt-get update -qq
  timeout 600 apt-get install -y -qq curl ca-certificates util-linux >/dev/null
  . /etc/os-release
  key=/usr/share/keyrings/pgdg.asc
  curl --fail --silent --show-error --max-time 60 -o "$key" https://www.postgresql.org/media/keys/ACCC4CF8.asc
  echo "$pgdg_key_sha256  $key" | sha256sum --check --status || fail "the PostgreSQL apt repository key does not match the pinned sha256"
  echo "deb [signed-by=$key] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main $pg_major" >/etc/apt/sources.list.d/pgdg.list
  timeout 600 apt-get update -qq
  timeout 1200 apt-get install -y -qq "postgresql-$pg_major" "postgresql-client-$pg_major" >/dev/null
  for cluster in $(pg_lsclusters -h | awk '{print $1 "/" $2}'); do
    pg_dropcluster --stop "${cluster%/*}" "${cluster#*/}"
  done
  echo "postgres package: $(dpkg -s "postgresql-$pg_major" | grep '^Version')"
  mkdir -p "$data"
  chown postgres:postgres "$data"
  chmod 700 "$data"
  touch "$work/pg.log"
  chown postgres:postgres "$work/pg.log"
  runuser -u postgres -- "$bin/initdb" -D "$data" -A trust -E UTF8 --locale=C.UTF-8 >/dev/null
  cat >>"$data/postgresql.conf" <<CONF
listen_addresses = '127.0.0.1'
port = 5432
shared_buffers = 1536MB
effective_cache_size = 4GB
work_mem = 32MB
maintenance_work_mem = 768MB
max_wal_size = 32GB
wal_level = minimal
max_wal_senders = 0
checkpoint_timeout = 30min
dynamic_shared_memory_type = mmap
unix_socket_directories = '/tmp'
max_connections = 50
CONF
  echo "host all all 127.0.0.1/32 trust" >>"$data/pg_hba.conf"
  runuser -u postgres -- "$bin/pg_ctl" -D "$data" -l "$work/pg.log" -w -t 120 start >/dev/null
  "$bin/psql" -h 127.0.0.1 -U postgres -Atc "select version()"
  ;;
data)
  mkdir -p "$out"
  ACCEPT_TIMELINE_FILE="$out/timeline.json" ACCEPT_BUILD_SESSIONS=3 ACCEPT_ADMIN_URL="$admin_url" \
    ACCEPT_DB="$database" ACCEPT_ROWS="$rows" ACCEPT_THIN="$thin" \
    ACCEPT_CHUNK=500000 ACCEPT_WORKERS=3 ACCEPT_PG_DUMP="$bin/pg_dump" ACCEPT_LOAD_FILE="$work/load.json" \
    node tests/acceptance/generate.ts &
  child=$!
  trap 'kill -TERM "$child"; wait "$child"' TERM INT
  wait "$child"
  ;;
sweep)
  mkdir -p "$out"
  ACCEPT_ADMIN_URL="$admin_url" ACCEPT_DB="$database" ACCEPT_LOAD_FILE="$work/load.json" \
    ACCEPT_RESULTS="$out/results.json" ACCEPT_DATA_DIR="$data" ACCEPT_FILTER="${SHAPES:-}" \
    ACCEPT_PHASE="${ACCEPT_PHASE:?ACCEPT_PHASE is sdk, recipes or both}" \
    ACCEPT_TIMELINE_FILE="$out/timeline.json" ACCEPT_SWEEP_MINUTES="${ACCEPT_SWEEP_MINUTES:?the minutes the sweep may measure before it stops and reports}" \
    npx vitest run -c vitest.acceptance.config.ts
  ;;
measure)
  mkdir -p "$out"
  ACCEPT_ADMIN_URL="$admin_url" ACCEPT_DB="$database" ACCEPT_LOAD_FILE="$work/load.json" MEASURE_OUT="$out" \
    MEASURE_WORKFLOWS="${MEASURE_WORKFLOWS:-20000}" MEASURE_WRITERS="${MEASURE_WRITERS:-4}" \
    MEASURE_ROUNDS="${MEASURE_ROUNDS:-3}" MEASURE_REPS="${MEASURE_REPS:-5}" \
    MEASURE_BUDGET_MINUTES="${MEASURE_BUDGET_MINUTES:-18}" node tests/acceptance/measure.ts
  ;;
verdict)
  mkdir -p "$out"
  ACCEPT_PHASE="${ACCEPT_PHASE:?ACCEPT_PHASE is sdk, recipes or both}" \
    ACCEPT_MODE="${ACCEPT_MODE:?ACCEPT_MODE is gate, informational or custom}" \
    ACCEPT_RESULTS="$out/results.json" ACCEPT_MARKDOWN="$out/results.md" ACCEPT_REQUIRED_ROWS="$rows" \
    ACCEPT_KEYS_FILE=tests/acceptance/expected-keys.json ACCEPT_TIMELINE_FILE="$out/timeline.json" \
    node tests/acceptance/verdict-cli.ts
  ;;
cleanup)
  if [ -f "$data/postmaster.pid" ]; then
    runuser -u postgres -- "$bin/pg_ctl" -D "$data" -m fast -w -t 120 stop
  fi
  rm -rf "$data"
  ;;
*)
  fail "unknown stage $stage"
  ;;
esac
