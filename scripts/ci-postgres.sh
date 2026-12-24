# Sourced by the CI scripts that start a throwaway Postgres: no durability, data in memory.
CI_PG_SETTINGS=(
  -c fsync=off
  -c synchronous_commit=off
  -c full_page_writes=off
  -c wal_level=minimal
  -c max_wal_senders=0
  -c max_wal_size=128MB
  -c min_wal_size=32MB
)

# Prints the tmpfs mount for an image's data directory: Postgres 18 and later keep a
# versioned PGDATA under /var/lib/postgresql, 14 to 17 keep it in /var/lib/postgresql/data.
ci_pg_tmpfs() {
  local image="$1" size="$2" tag major
  tag="${image#postgres:}"
  major="${tag%%[.@-]*}"
  case "$major" in
    '' | *[!0-9]*)
      echo "cannot read the Postgres major from image $image" >&2
      return 1
      ;;
  esac
  if [ "$major" -ge 18 ]; then
    echo "/var/lib/postgresql:rw,size=${size}"
  else
    echo "/var/lib/postgresql/data:rw,size=${size}"
  fi
}
