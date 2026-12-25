# Optional index recipes for large DBOS databases

The app never creates an index; it cannot, and the read-only role may not. This page is for the operator of a large DBOS database who wants wider searches than the defaults allow.

## Why the defaults are narrow

Filtering `dbos.workflow_status` by workflow name, executor, application version or user walks the SDK's `created_at` index through the whole time range when nothing matches. In the load test (10,003,037 workflows, 2,502,924 of them in the last 24 hours; Postgres 18.6, 4 CPUs, 6 GiB, synthetic data) a filter with no match took 381 to 419 ms for 24 hours, 0.64 to 1.3 s for 7 days and 2.5 s up to the 10 second timeout for 365 days, at the 95th percentile with a warm cache. So without a matching index the app reads only the newest 50,000 workflows of the range for such a filter, tells you when and why, and leaves every range selectable. The bound is on rows, not hours: the acceptance run on a host about three times slower took 1.0 to 1.8 s at 24 hours, and at a 1 hour range of 800,000 rows, where an hour window narrows nothing, it still took 0.8 to 1.5 s. The speed of the row bound is inferred from scanning about a third of that hour and a tenth of the 24 hours (for the old default of 250,000 rows), and has not been measured; the default is now 50,000 rows because a 250,000 row window of a filter that matches few rows took 1 to 3.7 s in the acceptance run, only the 10 million row acceptance run can prove it. With the matching index the load test took 0.3 to 2 ms for every one of those cases at every range tested, up to the whole table, but it measured an equality filter, and the app used to send `column = ANY(array)`, which Postgres plans as a walk of the `created_at` index instead of the recipe index (the acceptance run of the index recipes took 1.0 to 3.7 s for rare, missing and old values). The app now reads each value of an indexed filter with its own ordered scan of the recipe index and merges the pages, so the cost depends on the page size and the number of values, not on the range or on how rare the value is; that is measured at 3 million rows on a faster host, and only the acceptance run of the index recipes at 10 million rows can prove it.

## The six recipes

Plain btree indexes, built with `CREATE INDEX CONCURRENTLY` so the application is not blocked. Run them as the owner of the DBOS tables (the role that runs the DBOS migrations), not as the app's roles. The names are only labels: the app recognizes an index by its columns, never by its name.

```sql
CREATE INDEX CONCURRENTLY pharos_ws_name_created ON dbos.workflow_status (name, created_at DESC);
CREATE INDEX CONCURRENTLY pharos_ws_executor_created ON dbos.workflow_status (executor_id, created_at DESC);
CREATE INDEX CONCURRENTLY pharos_ws_version_created ON dbos.workflow_status (application_version, created_at DESC);
CREATE INDEX CONCURRENTLY pharos_ws_status_created ON dbos.workflow_status (status, created_at DESC);
CREATE INDEX CONCURRENTLY pharos_ws_queue_created ON dbos.workflow_status (queue_name, created_at DESC) WHERE queue_name IS NOT NULL;
CREATE INDEX CONCURRENTLY pharos_ws_user_created ON dbos.workflow_status (authenticated_user, created_at DESC) WHERE authenticated_user IS NOT NULL;
```

| Recipe | Filter column | Creation-time column | Build time | Size | What the app does with it |
| ------ | ------------- | -------------------- | ---------- | ---- | ------------------------- |
| name | `name` | `created_at` | 15 s | 301 MB | Lifts the 50,000 workflow bound for a filter on workflow name |
| executor | `executor_id` | `created_at` | 12 s | 387 MB | Lifts it for executor |
| application version | `application_version` | `created_at` | 9.5 s | 387 MB | Lifts it for application version |
| status | `status` | `created_at` | 9.7 s | 303 MB | Nothing: see below |
| queue | `queue_name` (partial: `WHERE queue_name IS NOT NULL`) | `created_at` | 4.6 s | 93 MB | Nothing: see below |
| user | `authenticated_user` (partial: `WHERE authenticated_user IS NOT NULL`) | `created_at` | 4.1 s | 74 MB | Lifts it for a filter on users that are set |

Measured sizes and build times are from the 10 million row load test, with `maintenance_work_mem` 768 MB and two parallel maintenance workers. Together the six add 1,545 MB to the 1,164 MB of indexes the DBOS SDK creates on `workflow_status` (the table itself is 2,675 MB at that size).

### What they cost your application's writes

Every new workflow and every status change also updates these indexes. Measured on 1,000,000 workflows, with 4 writers that each insert a workflow, start it and finish it (one insert and two updates):

| Indexes | WAL per workflow | Added WAL | Workflows per second | Insert, p95 | Update, p95 |
| ------- | ---------------- | --------- | -------------------- | ----------- | ----------- |
| The SDK's only | 1,880 bytes | | 796 (601 to 817) | 2.58 ms (2.52 to 4.39) | 2.59 ms (2.56 to 4.41) |
| With user | 1,950 bytes | 4% | 816 (809 to 834) | 2.48 ms (2.45 to 2.53) | 2.53 ms (2.50 to 2.56) |
| With queue | 2,008 bytes | 7% | 801 (792 to 846) | 2.58 ms (2.43 to 2.78) | 2.59 ms (2.46 to 2.83) |
| With name | 2,167 bytes | 15% | 802 (678 to 814) | 2.56 ms (2.51 to 3.68) | 2.61 ms (2.57 to 3.68) |
| With status | 2,183 bytes | 16% | 827 (788 to 834) | 2.52 ms (2.44 to 2.70) | 2.54 ms (2.46 to 2.74) |
| With application version | 2,193 bytes | 17% | 795 (753 to 804) | 2.56 ms (2.55 to 3.15) | 2.61 ms (2.59 to 3.16) |
| With executor | 2,208 bytes | 17% | 780 (630 to 851) | 2.71 ms (2.43 to 4.15) | 2.75 ms (2.44 to 4.22) |
| With all six | 3,276 bytes | 74% | 744 (744 to 768) | 2.73 ms (2.63 to 2.75) | 2.85 ms (2.76 to 2.86) |

Each value is the median of three rounds of 20,000 workflows, with the lowest and highest round in brackets. The WAL figures differ by less than 1% between rounds, and by less than 2% from the same measurement with 1 writer and with 16 writers. The speed differences between single recipes are smaller than the difference between rounds, so compare the recipes by WAL: user and queue cost least, because in this data only one workflow in five has a user and one in two has a queue.

With all six indexes the speed was 7% lower with 4 writers (744 against 796 workflows per second) and 8% lower with 1 writer (176 against 191). With 16 writers the rounds of one configuration differed by up to a factor of three on the shared machine, so that run says nothing about speed.

These numbers are from Postgres 19.0 with 4 CPUs and 6 GiB on one shared machine, with synthetic data and one insert and two updates per workflow. They leave out the writes to the other DBOS tables (steps, inputs, outputs), which these indexes do not touch, so the share of your application's whole WAL is smaller. The cost at 10 million rows and on slower disks is not known. Build only the recipes whose filters you use, and try them on a copy under your own write load first.

### What the app recognizes, and what it does not

The recognized definitions are one list in `src/server/dbos/indexRecipes.ts` (`indexRecipes`), and a test (`scripts/docs.test.ts`) compares this page with it: **name, executor, application version and user**. For each, the app lifts the 6 hour limit when it finds a btree on `dbos.workflow_status` that is valid, ready and live, whose first key column is the filter column and whose second key column is `created_at`, in any sort order, with any name and with more key columns after those two. It reads the index catalog (`pg_index`), which every role can read, so the read-only role needs no grant for it.

- A partial index counts only in the recipe form `WHERE <column> IS NOT NULL`, and then only for filters on values that are set; a filter that includes "(not set)" keeps the limit. Any other condition does not count.
- Not recognized: an expression index, `(created_at, column)`, an index on the column alone, an invalid index (for example one left by an interrupted `CREATE INDEX CONCURRENTLY`), an index whose keys use a collation other than the column's own, and an index whose `created_at` key uses a non-default operator class. On the filter column the default operator class is accepted, and so are `text_pattern_ops` and `varchar_pattern_ops`, which still serve equality.
- **Status and queue are not lifted, with or without their recipes.** The SDK already has partial indexes on them (failed, pending and in-flight queue rows), and the catalog cannot tell a rare status or a retired queue from a common one, so filters on them keep every range and are bounded by the statement timeout. The status recipe made status counts index-only scans in the load test (7 and 30 day status counts passed with it) and the queue recipe sped up counts by queue (698 to 77 ms), so they help the database, but the app does not change its limits for them.
- **Application name** has no recipe and its limit is never lifted.

### Searching by the start of a name or an id

A prefix search (`LIKE 'text%'`) can use a btree only with the `text_pattern_ops` class (or the C collation). Without both of these indexes the app reads only the newest 50,000 workflows of the range for a prefix search (the two scans of a 24 hour window took more than 1 second in the 10 million row run, and an hour window still held 800,000 rows); a complete workflow id is looked up by its primary key first and found at any range either way, and when it hits, the prefix scan is skipped. These two are not part of the measured recipes, and their size, write cost and the speed of a prefix search with them were not measured (the whole range is searched with both on the reasoning that a btree serves `LIKE 'text%'`, not on a load test):

```sql
CREATE INDEX CONCURRENTLY pharos_ws_name_prefix ON dbos.workflow_status (name text_pattern_ops, created_at);
CREATE INDEX CONCURRENTLY pharos_ws_id_prefix ON dbos.workflow_status (workflow_uuid text_pattern_ops);
```

### Searching for text inside a name

This is the seventh recipe. Contains-search (`match=contains`, `name ILIKE '%text%'`) cannot use a btree, so without this index the app refuses it for a range over 1 hour. A GIN trigram index from the `pg_trgm` extension serves it. Install the extension once in the DBOS database, then build the index:

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
```

```sql
CREATE INDEX CONCURRENTLY pharos_ws_name_trgm ON dbos.workflow_status USING gin (name gin_trgm_ops);
```

- **Privileges.** `pg_trgm` is a trusted extension, so a role that is not a superuser can install it when it has the `CREATE` privilege on the database. Build the index as the owner of the DBOS tables. The app never does either, and its read-only role needs no new grant.
- **Schema.** `CREATE EXTENSION` puts the operator class in the current default schema. When you build the index, that schema must be on your `search_path` and you need `USAGE` on it; if it is not on the path, write the schema in the name, for example `extensions.gin_trgm_ops`.
- **What the app recognizes.** A GIN index on `dbos.workflow_status` that is valid, ready and live, whose first key column is `name` with the operator class `gin_trgm_ops` and the column's own collation, with no condition or with `WHERE name IS NOT NULL`. The name of the index does not matter. A GiST index, another GIN operator class, an expression such as `lower(name)` and any other condition do not count.
- **What it lifts.** The 1 hour limit, for the list, its count, its sorts, the facets and a bulk action by filter. The row bounds stay: the facets still count the newest 50,000 workflows, and a filter with no index of its own still bounds the search to them.
- **The text must hold at least 3 letters (a to z) or digits in a row.** The index stores groups of three characters and `pg_trgm` ignores everything that is not a letter or a digit, so a text such as `ab` or `--` gives it nothing to look up and would read the whole index. Such a search keeps the 1 hour limit and says so. The rule is stricter than `pg_trgm`: `f_00` and text in other alphabets can yield a trigram, but whether they do depends on where the separators are or on the locale of the database, so the app does not count on it.

Measured with 1,000,000 workflows on Postgres 19.0 (4 CPUs, 6 GiB, synthetic data; the median of 3 rounds of 20,000 workflows each, with 4 writers):

| | Only the SDK's indexes | With the trigram index |
| --- | --- | --- |
| Build time | | 2.3 s |
| Size | | 14 MB |
| Write-ahead log per workflow | 1,880 bytes | 2,730 bytes (45% more) |
| Workflows written per second | 796 | 828 (the difference is noise) |
| Insert, 95th percentile | 2.58 ms | 2.48 ms (the difference is noise) |

| Contains-search | Range | Without the index, p50 / p95 | With it, p50 / p95 |
| --- | --- | --- | --- |
| Frequent text | 1 hour | 1.2 / 6.1 ms | 0.8 / 1.1 ms |
| Frequent text | 24 hours | 1.1 / 2.0 ms | 1.1 / 3.4 ms |
| Frequent text | 7 days | 1.0 / 2.2 ms | 0.9 / 2.4 ms |
| Rare text | 1 hour | 90.2 / 128.2 ms | 2.4 / 4.8 ms |
| Rare text | 24 hours | 180.9 / 251.3 ms | 2.1 / 6.6 ms |
| Rare text | 7 days | 295.5 / 391.7 ms | 3.0 / 5.4 ms |
| No match | 1 hour | 93.9 / 137.3 ms | 1.0 / 1.3 ms |
| No match | 24 hours | 111.5 / 162.1 ms | 0.9 / 1.3 ms |
| No match | 7 days | 222.6 / 319.7 ms | 0.8 / 1.3 ms |

10 million rows were not measured, nor were ranges over 7 days. The frequent text was `f_00`, which the app itself now holds to 1 hour by the rule above. The extra write-ahead log is real: every new workflow adds the trigrams of its name to the index. Try it on a copy under your own write load first.

## After you build one

The app reads the catalog when a connection is saved and again lazily: the first request for the workflow list, or that filters on one of the four columns or searches, after `PHAROS_INDEX_RECHECK_SECONDS` (300 by default) reads it again. The "Recheck indexes" button next to the limit notice reads it at once. The reading is kept in each app process, so with several instances each picks the change up when its own reading expires. If the index is not recognized, check that it is valid: `SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE indrelid = 'dbos.workflow_status'::regclass;`. An invalid index is dropped with `DROP INDEX CONCURRENTLY` and built again.

## What was rejected

A covering index `(created_at) INCLUDE (status, name, queue_name, executor_id, application_version, application_name, completed_at, updated_at)` (1,074 MB) was never chosen by the planner in any of the 108 measured query shapes and is not recommended.

## Limits of the evidence

One hardware class (4 CPUs, 6 GiB, including the page cache), synthetic data, Postgres 18.6, two samples per cold query, DBOS schema 132 only. At 50 million rows the recipes were not built or measured, and a time range alone no longer bounds the cost of an unindexed scan. The trigram index was measured apart from the other recipes, at 1 million rows on Postgres 19.0 only; its limits are stated with its numbers. The source of the other figures is the load-test research (branch `research/loadtest`, `docs/research/query-load-test-10m.md`).
