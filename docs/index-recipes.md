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

**The write cost of these indexes on your application's inserts and updates was not measured.** Every new workflow and every status change now updates more indexes. Try them on a copy under your own write load before you build them in production.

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

Contains-search inside a name (`match=contains`) is always limited to the last hour; no index helps it.

## After you build one

The app reads the catalog when a connection is saved and again lazily: the first request that filters on one of the four columns after `PHAROS_INDEX_RECHECK_SECONDS` (300 by default) reads it again. The "Recheck indexes" button next to the limit notice reads it at once. The reading is kept in each app process, so with several instances each picks the change up when its own reading expires. If the index is not recognized, check that it is valid: `SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE indrelid = 'dbos.workflow_status'::regclass;`. An invalid index is dropped with `DROP INDEX CONCURRENTLY` and built again.

## What was rejected

A covering index `(created_at) INCLUDE (status, name, queue_name, executor_id, application_version, application_name, completed_at, updated_at)` (1,074 MB) was never chosen by the planner in any of the 108 measured query shapes and is not recommended.

## Limits of the evidence

One hardware class (4 CPUs, 6 GiB, including the page cache), synthetic data, Postgres 18.6, two samples per cold query, DBOS schema 132 only. At 50 million rows the recipes were not built or measured, and a time range alone no longer bounds the cost of an unindexed scan. A trigram index for contains-search was not measured. The source is the load-test research (branch `research/loadtest`, `docs/research/query-load-test-10m.md`).
