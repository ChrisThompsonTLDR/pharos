import { activeFilters, type FilterField, type WorkflowFilters } from './filters'
import { likePattern, type SearchScope, type SortField, type WorkflowSort } from './listOrder'
import type { ExtentField } from './narrowedRange'
import type { ListRange, TimeRange } from './range'

declare const statementBrand: unique symbol

export type Statement = {
  readonly [statementBrand]: true
  readonly text: string
  readonly orderedScan: boolean
}

const forbidden =
  /\b(into|for\s+(no\s+key\s+)?(update|share|key\s+share)|nextval|setval|set_config|pg_notify|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_advisory\w*|txid_current\w*|pg_current_xact_id\w*|pg_stat_reset\w*|pg_read_\w+|pg_ls_\w+|pg_stat_file|lo_\w+|dblink\w*|pg_sleep\w*|pg_switch_wal|pg_create_\w+|pg_drop_\w+|pg_promote|pg_rotate_logfile|pg_logical_\w+|pg_replication_\w+|pg_backup\w*|pg_wal_replay_\w+|pg_import_system_collations|pg_database_size|\w+_to_xml\w*|copy|program)\b/i

export function assertReadOnlyStatement(text: string): void {
  if (!/^select\s/i.test(text)) {
    throw new Error(`a DBOS statement must start with SELECT: ${text.slice(0, 60)}`)
  }
  if (text.includes(';')) {
    throw new Error(`a DBOS statement must be a single statement: ${text.slice(0, 60)}`)
  }
  if (text.includes('--') || text.includes('/*')) {
    throw new Error(`a DBOS statement must not contain a comment: ${text.slice(0, 60)}`)
  }
  const found = forbidden.exec(text)
  if (found !== null) {
    throw new Error(`a DBOS statement must not use "${found[0]}": ${text.slice(0, 60)}`)
  }
}

function select(text: string, orderedScan = false): Statement {
  assertReadOnlyStatement(text)
  return Object.freeze({ text, orderedScan }) as Statement
}

export const serverVersion = select(
  `SELECT current_setting('server_version_num')::int AS version_num,
          current_setting('server_version') AS version,
          current_setting('transaction_read_only') AS read_only`,
)

export const schemaUsage = select(
  `SELECT has_schema_privilege(n.oid, 'USAGE') AS usage
     FROM pg_namespace n
    WHERE n.nspname = $1`,
)

export const tablePrivileges = select(
  `SELECT r.table_name,
          r.privilege,
          c.oid IS NOT NULL AS table_exists,
          COALESCE(has_table_privilege(c.oid, r.privilege), false) AS granted
     FROM unnest($1::text[], $2::text[]) AS r(table_name, privilege)
     LEFT JOIN pg_class c
            ON c.relname = r.table_name
           AND c.relkind IN ('r', 'p')
           AND c.relnamespace = (SELECT n.oid FROM pg_namespace n WHERE n.nspname = $3::text)
    ORDER BY r.table_name, r.privilege`,
)

export const schemaVersion = select('SELECT version::int AS version FROM dbos.dbos_migrations')

export const databaseIdentity = select(
  `SELECT current_database() AS database,
          d.oid::bigint AS database_oid,
          (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier,
          (SELECT n.oid::bigint FROM pg_namespace n WHERE n.nspname = $1::text) AS schema_oid
     FROM pg_database d
    WHERE d.datname = current_database()`,
)

export const roleIsSuperuser = select(
  'SELECT r.rolsuper AS superuser FROM pg_roles r WHERE r.rolname = current_user',
)

export const schemaOwnership = select(
  `SELECT pg_has_role(current_user, n.nspowner, 'MEMBER') AS owned
     FROM pg_namespace n
    WHERE n.nspname = $1::text`,
)

export const ownedTables = select(
  `SELECT c.relname AS table_name
     FROM pg_class c
    WHERE c.relnamespace = (SELECT n.oid FROM pg_namespace n WHERE n.nspname = $1::text)
      AND c.relkind IN ('r', 'p')
      AND pg_has_role(current_user, c.relowner, 'MEMBER')
    ORDER BY c.relname`,
)

export const explicitFunctionGrants = select(
  `SELECT p.proname AS function_name
     FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(p.proacl) a
    WHERE p.pronamespace = (SELECT n.oid FROM pg_namespace n WHERE n.nspname = $1::text)
      AND a.privilege_type = 'EXECUTE'
      AND a.grantee = (SELECT r.oid FROM pg_roles r WHERE r.rolname = current_user)
    ORDER BY p.proname`,
)

export type Cursor = { createdAt: number; workflowId: string }

export type Query = { statement: Statement; values: unknown[] }

const workflowColumns = `workflow_uuid, status, name, queue_name, executor_id, application_version,
          application_name, created_at, started_at_epoch_ms, completed_at,
          recovery_attempts::int AS recovery_attempts`

const filterColumns: Record<FilterField, string> = {
  status: 'status',
  queue: 'queue_name',
  name: 'name',
  applicationVersion: 'application_version',
  executor: 'executor_id',
  user: 'authenticated_user',
  application: 'application_name',
}

function sqlFor<K extends string>(table: Record<K, string>, key: K, what: string): string {
  if (!Object.hasOwn(table, key)) {
    throw new Error(`unknown ${what} ${JSON.stringify(key)}`)
  }
  return table[key]
}

const built = new Map<string, Statement>()

function cached(key: string, text: () => string, orderedScan = false): Statement {
  let statement = built.get(key)
  if (statement === undefined) {
    statement = select(text(), orderedScan)
    built.set(key, statement)
  }
  return statement
}

type Driver = { column: string; placeholder: string; withNull: boolean; plain: string }

type Filtered = { conditions: string[]; values: unknown[]; shape: string; driver: Driver | null }

const driverOrder: readonly FilterField[] = ['name', 'executor', 'applicationVersion', 'user']

function driverOf(filters: WorkflowFilters, skip: FilterField | null): FilterField | null {
  const active = new Map(activeFilters(filters))
  return (
    driverOrder.find(
      (field) => field !== skip && active.get(field)?.some((value) => value !== null) === true,
    ) ?? null
  )
}

function filterConditions(
  filters: WorkflowFilters,
  skip: FilterField | null,
  firstPlaceholder: number,
  lateral = false,
): Filtered {
  const filtered: Filtered = { conditions: [], values: [], shape: '', driver: null }
  const driving = lateral ? driverOf(filters, skip) : null
  for (const [field, chosen] of activeFilters(filters)) {
    if (field === skip) {
      continue
    }
    const column = sqlFor(filterColumns, field, 'filter field')
    const texts = chosen.filter((value): value is string => value !== null)
    const withNull = texts.length < chosen.length
    if (texts.length === 0) {
      filtered.conditions.push(`${column} IS NULL`)
      filtered.shape += `${field}:n,`
      continue
    }
    const placeholder = `$${firstPlaceholder + filtered.values.length}`
    const plain = withNull
      ? `(${column} = ANY(${placeholder}::text[]) OR ${column} IS NULL)`
      : `${column} = ANY(${placeholder}::text[])`
    if (field === driving) {
      filtered.driver = { column, placeholder, withNull, plain }
      filtered.shape += `${field}:d${withNull ? 'n' : ''},`
    } else {
      filtered.conditions.push(plain)
      filtered.shape += `${field}:${withNull ? 'vn' : 'v'},`
    }
    filtered.values.push(texts)
  }
  return filtered
}

type SearchSql = {
  mains: string[]
  exact: string | null
  notExact: string | null
  values: unknown[]
  shape: string
}

/**
 * The trigram index is read only by bitmap scans, which a per-value ordered scan of a filter's recipe
 * index turns off, so a search that index serves leaves the choice between the two to the planner.
 */
function usesTrigram(search: SearchScope | null): boolean {
  return search?.trigram === true
}

const likeEscape = "ESCAPE '\\'"

function searchSql(search: SearchScope | null, first: number, bounded = false): SearchSql {
  if (search === null) {
    return { mains: [], exact: null, notExact: null, values: [], shape: '' }
  }
  const pattern = likePattern(search)
  if (search.mode === 'contains') {
    return {
      mains: [`name ILIKE $${first} ${likeEscape}`],
      exact: null,
      notExact: null,
      values: [pattern],
      shape: 'search:c,',
    }
  }
  const exactRange = search.exactIdRange ?? null
  const exact = `workflow_uuid = $${first + 1} AND created_at >= $${first + 2} AND created_at < $${first + 3}`
  if (bounded) {
    const main = `(name LIKE $${first} ${likeEscape} OR workflow_uuid LIKE $${first} ${likeEscape})`
    if (exactRange === null) {
      return { mains: [main], exact: null, notExact: null, values: [pattern], shape: 'search:pb,' }
    }
    return {
      mains: [main],
      exact,
      notExact: `workflow_uuid <> $${first + 1}`,
      values: [pattern, search.text, exactRange.fromMs, exactRange.toMs],
      shape: 'search:pbe,',
    }
  }
  const byName = `name LIKE $${first} ${likeEscape}`
  const byId = `workflow_uuid LIKE $${first} ${likeEscape} AND (name IS NULL OR name NOT LIKE $${first} ${likeEscape})`
  if (exactRange === null) {
    return {
      mains: [byName, byId],
      exact: null,
      notExact: null,
      values: [pattern],
      shape: 'search:p,',
    }
  }
  const notExact = ` AND workflow_uuid <> $${first + 1}`
  return {
    mains: [`${byName}${notExact}`, `${byId}${notExact}`],
    exact,
    notExact: null,
    values: [pattern, search.text, exactRange.fromMs, exactRange.toMs],
    shape: 'search:pe,',
  }
}

type Arm = { conditions: string[]; driver: Driver | null; timed: boolean; cursor: string | null }

function arms(
  range: string[],
  filtered: Filtered,
  search: SearchSql,
  keyset: string[],
  cursor: string | null = null,
): Arm[] {
  const timed = range.length > 0
  const found = (search.mains.length === 0 ? [null] : search.mains).map(
    (main): Arm => ({
      conditions: [
        ...(filtered.driver === null ? range : []),
        ...filtered.conditions,
        ...(main === null ? [] : [main]),
        ...keyset,
      ],
      driver: filtered.driver,
      timed,
      cursor,
    }),
  )
  if (search.exact === null) {
    return found
  }
  const own = filtered.driver === null ? [] : [filtered.driver.plain]
  return [
    ...found,
    {
      conditions: [search.exact, ...filtered.conditions, ...own, ...keyset],
      driver: null,
      timed,
      cursor,
    },
  ]
}

function whereOf(conditions: string[]): string {
  return conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`
}

const newestFirst = 'ORDER BY created_at DESC, workflow_uuid DESC'

const newestColumns = `workflow_uuid, status, name, queue_name, executor_id, application_version,
          application_name, created_at, started_at_epoch_ms, completed_at, recovery_attempts`

const lowestTime = '-9223372036854775807::bigint'
const highestTime = '9223372036854775807::bigint'

function newestRows(all: Arm[], limit: string, ordered = true): string {
  const order = ordered ? newestFirst : ''
  const scan = (conditions: string[], order = newestFirst) => `SELECT ${workflowColumns}
             FROM dbos.workflow_status${whereOf(conditions)}
            ${order}
            LIMIT ${limit}`
  const arm = ({ conditions, driver, timed, cursor }: Arm) => {
    if (driver === null) {
      return scan(conditions)
    }
    const key = `(${driver.column}, created_at)`
    const end = timed ? [`${key} < (v.val, $2::bigint)`] : [`${key} <= (v.val, ${highestTime})`]
    const upper = cursor === null ? end : [...end, `${key} <= (v.val, ${cursor}::bigint)`]
    const plain = [
      `${driver.column} = v.val`,
      ...(timed ? ['created_at >= $1 AND created_at < $2'] : []),
    ]
    const bounds = [...plain, `${key} >= (v.val, ${timed ? '$1::bigint' : lowestTime})`, ...upper]
    const perValue = `SELECT m.*
             FROM unnest(${driver.placeholder}::text[]) AS v(val)
            CROSS JOIN LATERAL (${scan(
              [...conditions, ...bounds],
              `ORDER BY ${driver.column}, created_at DESC, workflow_uuid DESC`,
            )}) AS m`
    const unset = driver.withNull
      ? [
          `(${scan([
            ...(timed ? ['created_at >= $1 AND created_at < $2'] : []),
            ...conditions,
            `${driver.column} IS NULL`,
          ])})`,
        ]
      : []
    return `SELECT ${newestColumns}
             FROM (${[`(${perValue})`, ...unset].join(' UNION ALL ')}) AS driven
            ${order}
            LIMIT ${limit}`
  }
  const [only, ...rest] = all
  if (only === undefined) {
    throw new Error('a list statement needs at least one arm')
  }
  if (rest.length === 0) {
    return arm(only)
  }
  return `SELECT ${newestColumns}
             FROM (${all.map((each) => `(${arm(each)})`).join(' UNION ALL ')}) AS merged
            ${order}
            LIMIT ${limit}`
}

type Bounded = {
  range: string[]
  filtered: Filtered
  search: SearchSql
  keyset: string[]
  scan: string
  since: string | null
  columns: string
}

function boundedColumns(filters: WorkflowFilters): string {
  const own = [
    'workflow_uuid',
    'status',
    'name',
    'queue_name',
    'executor_id',
    'application_version',
    'application_name',
    'created_at',
    'started_at_epoch_ms',
    'completed_at',
    'recovery_attempts::int AS recovery_attempts',
  ]
  const extra = activeFilters(filters)
    .map(([field]) => sqlFor(filterColumns, field, 'filter field'))
    .filter((column) => !own.includes(column))
  return [...own, ...new Set(extra)].join(', ')
}

function boundedNewest(bounded: Bounded, limit: string): string {
  const { range, filtered, search, keyset, scan, since, columns } = bounded
  const skip = search.notExact === null ? [] : [search.notExact]
  const from = since === null ? [] : [`created_at >= ${since}::bigint`]
  const recent = `SELECT ${columns}
                    FROM dbos.workflow_status${whereOf([...range, ...from, ...skip])}
                   ${newestFirst}
                   LIMIT ${scan}`
  const matching = whereOf([...filtered.conditions, ...search.mains, ...keyset])
  const own = (pinned: string) => `SELECT ${newestColumns}${pinned}
             FROM (${recent}) AS recent${matching}
            ${newestFirst}
            LIMIT ${limit}`
  if (search.exact === null) {
    return own('')
  }
  const shownOnFirstPage = keyset.length > 0 ? ['false'] : []
  const hit = `SELECT ${newestColumns}, 0 AS pinned
             FROM exact${whereOf([...filtered.conditions, ...shownOnFirstPage])}`
  return `SELECT ${newestColumns}
     FROM (WITH exact AS MATERIALIZED (SELECT ${columns}
                    FROM dbos.workflow_status
                   WHERE ${search.exact})
           SELECT ${newestColumns}, pinned
             FROM ((${hit}) UNION ALL (${own(', 1 AS pinned')})) AS merged) AS bounded
    ORDER BY pinned, created_at DESC, workflow_uuid DESC
    LIMIT ${limit}`
}

export const scanWindowSlack = 2

function scanWindow(
  bounded: boolean,
  since: number | null | undefined,
  scanRows: number | null,
  values: unknown[],
): { shape: string; since: (at: number) => string | null } {
  if (!bounded) {
    return { shape: 'open', since: () => null }
  }
  if (since === undefined) {
    values.push(scanRows)
    return { shape: 'rows', since: () => null }
  }
  values.push((scanRows as number) * scanWindowSlack)
  if (since === null) {
    return { shape: 'since-none', since: () => null }
  }
  values.push(since)
  return { shape: 'since', since: (at) => `$${at + 1}` }
}

export function listWorkflowsQuery(
  range: ListRange,
  after: Cursor | null,
  limit: number,
  filters: WorkflowFilters = {},
  search: SearchScope | null = null,
  scanRows: number | null = null,
  since: number | null | undefined = undefined,
): Query {
  const bounds = 'fromMs' in range ? [range.fromMs, range.toMs] : []
  const bounded = scanRows !== null
  const filtered = filterConditions(
    filters,
    null,
    bounds.length + 1,
    !bounded && !usesTrigram(search),
  )
  const position = after === null ? [] : [after.createdAt, after.workflowId]
  const values = [...bounds, ...filtered.values, ...position, limit]
  const found = searchSql(search, values.length + 1, bounded)
  values.push(...found.values)
  const scanAt = values.length + 1
  const window = scanWindow(bounded, since, scanRows, values)
  const key = `list|${bounds.length}|${position.length}|${filtered.shape}|${found.shape}|${bounded}|${window.shape}`
  const statement = cached(
    key,
    () => {
      const range = bounds.length > 0 ? ['created_at >= $1 AND created_at < $2'] : []
      const at = bounds.length + filtered.values.length + 1
      const keyset =
        position.length > 0
          ? [`(created_at, workflow_uuid) < ($${at}::bigint, $${at + 1}::text)`]
          : []
      if (bounded) {
        return boundedNewest(
          {
            range,
            filtered,
            search: found,
            keyset,
            scan: `$${scanAt}`,
            since: window.since(scanAt),
            columns: boundedColumns(filters),
          },
          `$${at + position.length}`,
        )
      }
      return newestRows(
        arms(range, filtered, found, keyset, position.length > 0 ? `$${at}` : null),
        `$${at + position.length}`,
      )
    },
    filtered.driver !== null,
  )
  return { statement, values }
}

const sortExpressions: Record<SortField, string> = {
  status: 'status',
  name: 'name',
  queue: 'queue_name',
  duration: 'completed_at - COALESCE(started_at_epoch_ms, created_at)',
  steps:
    '(SELECT count(*) FROM dbos.operation_outputs o WHERE o.workflow_uuid = newest.workflow_uuid)',
}

export function sortedWorkflowsQuery(
  range: ListRange,
  sort: WorkflowSort,
  cap: number,
  offset: number,
  limit: number,
  filters: WorkflowFilters = {},
  search: SearchScope | null = null,
  scanRows: number | null = null,
  since: number | null | undefined = undefined,
): Query {
  const bounds = 'fromMs' in range ? [range.fromMs, range.toMs] : []
  const bounded = scanRows !== null
  const filtered = filterConditions(
    filters,
    null,
    bounds.length + 1,
    !bounded && !usesTrigram(search),
  )
  const values = [...bounds, ...filtered.values, cap, offset, limit]
  const found = searchSql(search, values.length + 1, bounded)
  values.push(...found.values)
  const scanAt = values.length + 1
  const window = scanWindow(bounded, since, scanRows, values)
  const key = `sorted|${bounds.length}|${sort.field}|${sort.direction}|${filtered.shape}|${found.shape}|${bounded}|${window.shape}`
  const statement = cached(
    key,
    () => {
      const range = bounds.length > 0 ? ['created_at >= $1 AND created_at < $2'] : []
      const next = bounds.length + filtered.values.length + 1
      const direction = sort.direction === 'asc' ? 'ASC' : 'DESC'
      const newest = bounded
        ? boundedNewest(
            {
              range,
              filtered,
              search: found,
              keyset: [],
              scan: `$${scanAt}`,
              since: window.since(scanAt),
              columns: boundedColumns(filters),
            },
            `$${next}`,
          )
        : newestRows(arms(range, filtered, found, []), `$${next}`)
      return `SELECT ${newestColumns}
     FROM (${newest}) AS newest
    ORDER BY ${sqlFor(sortExpressions, sort.field, 'sort field')} ${direction} NULLS LAST, workflow_uuid
    OFFSET $${next + 1}
    LIMIT $${next + 2}`
    },
    filtered.driver !== null,
  )
  return { statement, values }
}

export function scanSinceQuery(range: ListRange, scanRows: number): Query {
  if (!Number.isInteger(scanRows) || scanRows < 1) {
    throw new RangeError('the scan bound must be a positive whole number of rows')
  }
  const bounds = 'fromMs' in range ? [range.fromMs, range.toMs] : []
  const statement = cached(`since|${bounds.length}`, () => {
    const where = bounds.length > 0 ? ' WHERE created_at >= $1 AND created_at < $2' : ''
    return `SELECT created_at
             FROM dbos.workflow_status${where}
            ORDER BY created_at DESC
           OFFSET $${bounds.length + 1}
            LIMIT 2`
  })
  return { statement, values: [...bounds, scanRows - 1] }
}

export function filterExtentQuery(
  range: TimeRange,
  field: ExtentField,
  values: readonly string[],
): Query {
  const column = sqlFor(filterColumns, field, 'filter field')
  const statement = cached(
    `extent|${field}`,
    () => {
      const within = `${column} = v.val AND created_at >= $1 AND created_at < $2
                       AND (${column}, created_at) >= (v.val, $1::bigint)
                       AND (${column}, created_at) < (v.val, $2::bigint)`
      return `SELECT min(m.lo)::bigint AS lo, max(m.hi)::bigint AS hi
             FROM unnest($3::text[]) AS v(val)
            CROSS JOIN LATERAL (
              SELECT (SELECT created_at FROM dbos.workflow_status
                       WHERE ${within}
                       ORDER BY ${column} DESC, created_at ASC
                       LIMIT 1) AS lo,
                     (SELECT created_at FROM dbos.workflow_status
                       WHERE ${within}
                       ORDER BY ${column}, created_at DESC
                       LIMIT 1) AS hi) AS m`
    },
    true,
  )
  return { statement, values: [range.fromMs, range.toMs, [...values]] }
}

export function cappedCountQuery(
  range: TimeRange,
  cap: number,
  filters: WorkflowFilters = {},
  search: SearchScope | null = null,
  scanRows: number | null = null,
  perValue = true,
): Query {
  const bounded = scanRows !== null
  const filtered = filterConditions(filters, null, 4, !bounded && perValue && !usesTrigram(search))
  const found = searchSql(search, 4 + filtered.values.length, bounded)
  const scanAt = 4 + filtered.values.length + found.values.length
  const statement = cached(
    `count|${filtered.shape}|${found.shape}|${bounded}`,
    () => {
      if (bounded) {
        const columns = [
          ...new Set([
            'name',
            'workflow_uuid',
            ...activeFilters(filters).map(([field]) =>
              sqlFor(filterColumns, field, 'filter field'),
            ),
          ]),
        ].join(', ')
        const skip = found.notExact === null ? '' : ` AND ${found.notExact}`
        const recent = `SELECT ${columns}
                         FROM dbos.workflow_status
                        WHERE created_at >= $1 AND created_at < $2${skip}
                        ${newestFirst}
                        LIMIT $${scanAt}`
        const own = `SELECT 1 FROM (${recent}) AS recent${whereOf([...filtered.conditions, ...found.mains])}`
        if (found.exact === null) {
          return `SELECT count(*)::int AS total FROM (${own} LIMIT $3) AS capped`
        }
        return `SELECT count(*)::int AS total
     FROM (WITH exact AS MATERIALIZED (SELECT ${columns} FROM dbos.workflow_status WHERE ${found.exact})
           (SELECT 1 FROM exact${whereOf(filtered.conditions)}) UNION ALL (${own})
            LIMIT $3) AS capped`
      }
      const all = arms(['created_at >= $1 AND created_at < $2'], filtered, found, [])
      if (filtered.driver !== null) {
        return `SELECT count(*)::int AS total
     FROM (${newestRows(all, '$3', false)}) AS capped`
      }
      const rows = all.map(
        ({ conditions }) => `SELECT 1 FROM dbos.workflow_status${whereOf(conditions)}`,
      )
      const source =
        rows.length === 1
          ? (rows[0] ?? '')
          : `SELECT 1 FROM (${rows.map((row) => `(${row} LIMIT $3)`).join(' UNION ALL ')}) AS merged`
      return `SELECT count(*)::int AS total
     FROM (${source}
            LIMIT $3) AS capped`
    },
    filtered.driver !== null,
  )
  return {
    statement,
    values: [
      range.fromMs,
      range.toMs,
      cap + 1,
      ...filtered.values,
      ...found.values,
      ...(bounded ? [scanRows] : []),
    ],
  }
}

export type FacetRequest = { field: FilterField; shown: number }

export type FacetSummary = 'scanned' | 'beyond' | 'matched'

export function facetsQuery(
  requests: readonly FacetRequest[],
  range: TimeRange,
  filters: WorkflowFilters,
  cap: number,
  scanCap: number,
  search: SearchScope | null = null,
): Query {
  const fields = requests.map((request) => request.field)
  if (fields.length === 0 || new Set(fields).size !== fields.length) {
    throw new RangeError('a facet statement counts one or more fields, each once')
  }
  const columns = fields.map((field) => sqlFor(filterColumns, field, 'filter field'))
  const active = activeFilters(filters)
  const filtered = filterConditions(filters, null, 5)
  const found = searchSql(search, 5 + filtered.values.length, true)
  const perFacet = 5 + filtered.values.length + found.values.length
  const key = `facets|${fields.join(',')}|${filtered.shape}|${found.shape}`
  const statement = cached(key, () => {
    const passes = filtered.conditions.map(
      (condition, k) => `COALESCE(${condition}, false) AS pass_${k}`,
    )
    const searched = found.mains.length > 0
    const hit = found.mains.map((main) => `(${main})`).join(' OR ')
    const sampled = (n: string, flag: string, where: string) =>
      `SELECT ${[...columns, ...passes, ...(searched ? [`${flag} AS hit`] : []), `${n} AS n`].join(', ')}
                FROM dbos.workflow_status
               WHERE ${where}`
    const skip = found.notExact === null ? '' : ` AND ${found.notExact}`
    const newest = `(${sampled(
      `row_number() OVER (${newestFirst})`,
      `COALESCE(${hit}, false)`,
      `created_at >= $1 AND created_at < $2${skip}`,
    )}
               ${newestFirst}
               LIMIT $4)`
    const recent = found.exact === null ? newest : `(SELECT * FROM exact) UNION ALL ${newest}`
    const exactCte =
      found.exact === null
        ? ''
        : `exact AS MATERIALIZED (${sampled('0::bigint', 'true', found.exact)}), `
    const every = [...active.map((_, k) => `pass_${k}`), ...(searched ? ['hit'] : [])]
    const summaries = (
      [
        ['scanned', 'n > 0 AND n < $4'],
        ['beyond', 'n >= $4'],
        ['matched', ['n < $4', ...every].join(' AND ')],
      ] satisfies [FacetSummary, string][]
    ).map(
      ([label, condition]) =>
        `(SELECT NULL::text AS facet, '${label}'::text AS value, count(*) FILTER (WHERE ${condition})::int AS total, 0::bigint AS rank FROM recent)`,
    )
    const counted = fields.map((field, f) => {
      const column = columns[f] as string
      const others = [
        'n < $4',
        ...active.flatMap(([other], k) => (other === field ? [] : [`pass_${k}`])),
        ...(searched ? ['hit'] : []),
      ]
      const at = perFacet + f * 3
      return `(SELECT '${field}'::text AS facet, value, total, rank
               FROM (SELECT ${column} AS value,
                            LEAST(count(*), $3)::int AS total,
                            row_number() OVER (ORDER BY count(*) DESC, ${column}) AS rank
                       FROM recent${whereOf(others)}
                      GROUP BY ${column}) AS ranked
              WHERE rank <= $${at} OR value = ANY($${at + 1}::text[]) OR (value IS NULL AND $${at + 2}::boolean))`
    })
    return `SELECT facet, value, total, rank::int AS rank
     FROM (WITH ${exactCte}recent AS MATERIALIZED (${recent})
           ${[...summaries, ...counted].join(' UNION ALL ')}) AS facets
    ORDER BY facet NULLS FIRST, rank`
  })
  return {
    statement,
    values: [
      range.fromMs,
      range.toMs,
      cap + 1,
      scanCap + 1,
      ...filtered.values,
      ...found.values,
      ...requests.flatMap((request) => {
        const chosen = filters[request.field] ?? []
        const texts = chosen.filter((value): value is string => value !== null)
        return [request.shown + chosen.length + 1, texts, texts.length < chosen.length]
      }),
    ],
  }
}

const applicationNames = select(
  `SELECT value, total, scanned, beyond
     FROM (SELECT application_name AS value,
                  LEAST(count(*) FILTER (WHERE n < $4), $3)::int AS total,
                  count(*) FILTER (WHERE n < $4) AS counted,
                  (sum(count(*) FILTER (WHERE n < $4)) OVER ())::int AS scanned,
                  (sum(count(*) FILTER (WHERE n >= $4)) OVER ())::int AS beyond
             FROM (SELECT application_name, row_number() OVER (${newestFirst}) AS n
                     FROM dbos.workflow_status
                    WHERE created_at >= $1 AND created_at < $2
                    ${newestFirst}
                    LIMIT $4) AS newest
            GROUP BY application_name) AS named
    WHERE counted > 0
    ORDER BY counted DESC, value
    LIMIT $5`,
)

export function applicationsQuery(
  range: TimeRange,
  shown: number,
  cap: number,
  scanCap: number,
): Query {
  return {
    statement: applicationNames,
    values: [range.fromMs, range.toMs, cap + 1, scanCap + 1, shown + 1],
  }
}

const unreadableColumns = select(
  `SELECT c.column_name
     FROM unnest($1::text[]) AS c(column_name)
    WHERE NOT has_column_privilege('dbos.workflow_status'::regclass, c.column_name, 'SELECT')`,
)

export function unreadableColumnsQuery<F extends FilterField>(
  fields: readonly F[],
): { query: Query; fieldOf: (column: string) => F } {
  const columns = fields.map((field) => sqlFor(filterColumns, field, 'filter field'))
  return {
    query: { statement: unreadableColumns, values: [columns] },
    fieldOf: (column) => {
      const field = fields[columns.indexOf(column)]
      if (field === undefined) {
        throw new Error(`the privilege check returned a column it was not asked about: ${column}`)
      }
      return field
    },
  }
}

export const stepBarBuckets = 24

const stepBars = select(
  `SELECT workflow_uuid,
          bucket,
          count(*)::int AS steps,
          sum(duration_ms)::bigint AS duration_ms,
          bool_or(failed) AS failed,
          bool_or(running) AS running
     FROM (SELECT workflow_uuid,
                  ((row_number() OVER (PARTITION BY workflow_uuid ORDER BY function_id) - 1)
                    * ${stepBarBuckets}
                    / count(*) OVER (PARTITION BY workflow_uuid))::int AS bucket,
                  CASE WHEN completed_at_epoch_ms IS NOT NULL AND started_at_epoch_ms IS NOT NULL
                       THEN completed_at_epoch_ms - started_at_epoch_ms
                       ELSE 0 END AS duration_ms,
                  error IS NOT NULL AS failed,
                  error IS NULL AND completed_at_epoch_ms IS NULL AS running
             FROM dbos.operation_outputs
            WHERE workflow_uuid = ANY($1::text[])) AS ordered
    GROUP BY workflow_uuid, bucket
    ORDER BY workflow_uuid, bucket`,
)

export function stepBarsQuery(workflowIds: readonly string[]): Query {
  return { statement: stepBars, values: [[...workflowIds]] }
}

export const scheduleCap = 1000

const superjsonTail = '"__dbos_serializer":"superjson"}'

const scheduleColumns = `schedule_name,
          workflow_name,
          schedule,
          status,
          queue_name,
          application_name,
          cron_timezone,
          automatic_backfill,
          last_fired_at,
          octet_length(context)::int AS context_bytes,
          left(context, 8) AS context_head,
          right(context, ${superjsonTail.length}) = '${superjsonTail}' AS context_marker`

const schedules = select(
  `SELECT ${scheduleColumns}
     FROM dbos.workflow_schedules
    ORDER BY schedule_name
    LIMIT $1`,
)

export function schedulesQuery(): Query {
  return { statement: schedules, values: [scheduleCap + 1] }
}

const scheduleByName = select(
  `SELECT ${scheduleColumns},
          md5(context) AS context_digest
     FROM dbos.workflow_schedules
    WHERE schedule_name = $1`,
)

export function scheduleByNameQuery(name: string): Query {
  return { statement: scheduleByName, values: [name] }
}

export const applicationSampleSize = 5000

const applicationLanguages = select(
  `SELECT application_name, serialization, count(*)::int AS workflows
     FROM (SELECT application_name, serialization
             FROM dbos.workflow_status
            ORDER BY created_at DESC
            LIMIT $1) AS recent
    WHERE application_name IS NOT NULL
    GROUP BY application_name, serialization
    ORDER BY application_name, serialization`,
)

export function applicationLanguagesQuery(): Query {
  return { statement: applicationLanguages, values: [applicationSampleSize] }
}

export const stepPageSize = 200

const stepColumns = `function_id,
          function_name,
          started_at_epoch_ms,
          completed_at_epoch_ms,
          error IS NOT NULL AS failed,
          child_workflow_id`

const firstStepsPage = select(
  `SELECT ${stepColumns}
     FROM dbos.operation_outputs
    WHERE workflow_uuid = $1
    ORDER BY function_id
    LIMIT $2`,
)

const nextStepsPage = select(
  `SELECT ${stepColumns}
     FROM dbos.operation_outputs
    WHERE workflow_uuid = $1
      AND function_id > $2::int
    ORDER BY function_id
    LIMIT $3`,
)

export function workflowStepsQuery(workflowId: string, afterStep: number | null): Query {
  if (afterStep === null) {
    return { statement: firstStepsPage, values: [workflowId, stepPageSize + 1] }
  }
  return { statement: nextStepsPage, values: [workflowId, afterStep, stepPageSize + 1] }
}

const workflowStepTotals = select(
  `SELECT count(*)::int AS total,
          min(function_id)::int AS first_step
     FROM dbos.operation_outputs
    WHERE workflow_uuid = $1`,
)

export function workflowStepTotalsQuery(workflowId: string): Query {
  return { statement: workflowStepTotals, values: [workflowId] }
}

export const inlinePayloadLimitBytes = 262_144

const workflowDetail = select(
  `SELECT w.workflow_uuid, w.status, w.name, w.queue_name, w.executor_id,
          w.application_version, w.application_name, w.created_at, w.started_at_epoch_ms,
          w.completed_at, w.recovery_attempts::int AS recovery_attempts, w.serialization,
          octet_length(COALESCE(o.error, w.error)) AS error_bytes,
          CASE WHEN octet_length(COALESCE(o.error, w.error)) <= $2
               THEN COALESCE(o.error, w.error) END AS error
     FROM dbos.workflow_status w
     LEFT JOIN dbos.workflow_output o ON o.workflow_uuid = w.workflow_uuid
    WHERE w.workflow_uuid = $1`,
)

export function workflowDetailQuery(workflowId: string): Query {
  return { statement: workflowDetail, values: [workflowId, inlinePayloadLimitBytes] }
}

const storedInput = 'COALESCE(wi.inputs, w.inputs)'
const storedOutput = 'COALESCE(wo.output, w.output)'

function payloadColumns(expression: string, name: string): string {
  return `octet_length(${expression}) AS ${name}_bytes,
          CASE WHEN w.serialization = ANY($3::text[]) AND octet_length(${expression}) <= $2
               THEN ${expression} END AS ${name}`
}

const workflowPayloads = select(
  `SELECT w.status, w.serialization,
          ${payloadColumns(storedInput, 'input')},
          ${payloadColumns(storedOutput, 'output')}
     FROM dbos.workflow_status w
     LEFT JOIN dbos.workflow_input wi ON wi.workflow_uuid = w.workflow_uuid
     LEFT JOIN dbos.workflow_output wo ON wo.workflow_uuid = w.workflow_uuid
    WHERE w.workflow_uuid = $1`,
)

export function workflowPayloadsQuery(workflowId: string, jsonFormats: readonly string[]): Query {
  return {
    statement: workflowPayloads,
    values: [workflowId, inlinePayloadLimitBytes, [...jsonFormats]],
  }
}

const payloadBodies = {
  input: select(
    `SELECT w.status, w.serialization,
          ${payloadColumns(storedInput, 'body')}
     FROM dbos.workflow_status w
     LEFT JOIN dbos.workflow_input wi ON wi.workflow_uuid = w.workflow_uuid
    WHERE w.workflow_uuid = $1`,
  ),
  output: select(
    `SELECT w.status, w.serialization,
          ${payloadColumns(storedOutput, 'body')}
     FROM dbos.workflow_status w
     LEFT JOIN dbos.workflow_output wo ON wo.workflow_uuid = w.workflow_uuid
    WHERE w.workflow_uuid = $1`,
  ),
}

export type PayloadSide = keyof typeof payloadBodies

export function payloadBodyQuery(
  workflowId: string,
  side: PayloadSide,
  ceilingBytes: number,
  jsonFormats: readonly string[],
): Query {
  return {
    statement: payloadBodies[side],
    values: [workflowId, ceilingBytes, [...jsonFormats]],
  }
}

const executorColumns = `workflow_uuid, executor_id, application_name, application_version, updated_at, status`

const executorStatuses = `('PENDING', 'SUCCESS', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED')`

const recentExecutors = select(
  `SELECT executor_id,
          application_name,
          application_version,
          (max(updated_at) FILTER (WHERE ordinal <= $2::bigint))::bigint AS last_activity,
          (count(*) FILTER (WHERE status = 'PENDING' AND ordinal <= $2::bigint))::int AS active,
          bool_or(ordinal > $2::bigint) AS beyond_cap
     FROM (SELECT executor_id,
                  application_name,
                  application_version,
                  updated_at,
                  status,
                  row_number() OVER (ORDER BY updated_at DESC, workflow_uuid) AS ordinal
             FROM ((SELECT ${executorColumns}
                      FROM dbos.workflow_status
                     WHERE created_at >= $1
                       AND executor_id IS NOT NULL
                       AND status IN ${executorStatuses}
                     ORDER BY created_at DESC
                     LIMIT $3)
                   UNION
                   (SELECT ${executorColumns}
                      FROM dbos.workflow_status
                     WHERE started_at_epoch_ms >= $1
                       AND executor_id IS NOT NULL
                       AND status IN ${executorStatuses}
                     ORDER BY started_at_epoch_ms DESC
                     LIMIT $3)) AS touched
            ORDER BY updated_at DESC, workflow_uuid
            LIMIT $3) AS recent
    GROUP BY executor_id, application_name, application_version
    ORDER BY last_activity DESC NULLS LAST, executor_id, application_name, application_version`,
)

export function recentExecutorsQuery(sinceMs: number, cap: number): Query {
  return { statement: recentExecutors, values: [sinceMs, cap, cap + 1] }
}

const workflowStatusOf = select(
  'SELECT workflow_uuid, status FROM dbos.workflow_status WHERE workflow_uuid = $1',
)

export function workflowStatusQuery(workflowId: string): Query {
  return { statement: workflowStatusOf, values: [workflowId] }
}

const workflowForRestart = select(
  'SELECT workflow_uuid, status, updated_at FROM dbos.workflow_status WHERE workflow_uuid = $1',
)

export function workflowForRestartQuery(workflowId: string): Query {
  return { statement: workflowForRestart, values: [workflowId] }
}

const workflowForDelete = select(
  `SELECT w.workflow_uuid, w.status, w.updated_at, w.parent_workflow_id, p.status AS parent_status
     FROM dbos.workflow_status w
     LEFT JOIN dbos.workflow_status p ON p.workflow_uuid = w.parent_workflow_id
    WHERE w.workflow_uuid = $1`,
)

export function workflowForDeleteQuery(workflowId: string): Query {
  return { statement: workflowForDelete, values: [workflowId] }
}

const existingWorkflows = select(
  'SELECT workflow_uuid FROM dbos.workflow_status WHERE workflow_uuid = ANY($1::text[]) LIMIT $2',
)

export function existingWorkflowsQuery(workflowIds: readonly string[]): Query {
  return { statement: existingWorkflows, values: [[...workflowIds], workflowIds.length] }
}

const bulkTargets = select(
  `SELECT w.workflow_uuid, w.status, p.status AS parent_status
     FROM dbos.workflow_status w
     LEFT JOIN dbos.workflow_status p ON p.workflow_uuid = w.parent_workflow_id
    WHERE w.workflow_uuid = ANY($1::text[])
    LIMIT $2`,
)

export function bulkTargetsQuery(workflowIds: readonly string[]): Query {
  return { statement: bulkTargets, values: [[...workflowIds], workflowIds.length] }
}

const workflowForFork = select(
  `SELECT workflow_uuid, status, updated_at, name, queue_name, application_name, application_version
     FROM dbos.workflow_status
    WHERE workflow_uuid = $1`,
)

export function workflowForForkQuery(workflowId: string): Query {
  return { statement: workflowForFork, values: [workflowId] }
}

export const forkQueueCap = 500

const registeredQueues = select('SELECT name FROM dbos.queues ORDER BY name LIMIT $1')

export function registeredQueuesQuery(limit: number): Query {
  return { statement: registeredQueues, values: [limit] }
}

export const queueCap = 1000
export const queueDepthScanCap = 100_000

const queueColumns = `name,
          concurrency,
          worker_concurrency,
          rate_limit_max,
          rate_limit_period_sec,
          partition_queue,
          partition_concurrency,
          partition_worker_concurrency,
          partition_rate_limit_max,
          partition_rate_limit_period_sec,
          polling_interval_sec,
          application_name`

const queues = select(
  `SELECT ${queueColumns}
     FROM dbos.queues
    ORDER BY name
    LIMIT $1`,
)

function positiveWhole(what: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${what} must be a positive whole number`)
  }
}

export function queuesQuery(limit: number): Query {
  positiveWhole('the queue limit', limit)
  return { statement: queues, values: [limit] }
}

const queuesByName = select(
  `SELECT ${queueColumns}
     FROM dbos.queues
    WHERE name = ANY($1::text[])
    ORDER BY name
    LIMIT $2`,
)

export function queuesByNameQuery(names: readonly string[], limit: number): Query {
  positiveWhole('the queue limit', limit)
  return { statement: queuesByName, values: [[...names], limit] }
}

const queueConfig = select(
  `SELECT ${queueColumns}
     FROM dbos.queues
    WHERE name = $1`,
)

export function queueConfigQuery(name: string): Query {
  return { statement: queueConfig, values: [name] }
}

const queueDepth = select(
  `SELECT queue_name, status, count(*)::int AS total
     FROM (SELECT queue_name, status
             FROM dbos.workflow_status
            WHERE status IN ('ENQUEUED', 'PENDING')
              AND queue_name IS NOT NULL
            LIMIT $1) AS active
    GROUP BY queue_name, status
    ORDER BY queue_name, status`,
)

export function queueDepthQuery(scanCap: number = queueDepthScanCap): Query {
  positiveWhole('the depth scan cap', scanCap)
  return { statement: queueDepth, values: [scanCap + 1] }
}

const queueWaiting = select(
  `SELECT status, count(*)::int AS total
     FROM (SELECT status
             FROM dbos.workflow_status
            WHERE queue_name = $1
              AND status IN ('ENQUEUED', 'PENDING')
            LIMIT $2) AS active
    GROUP BY status
    ORDER BY status`,
)

export function queueWaitingQuery(name: string, cap: number): Query {
  positiveWhole('the waiting-workflow cap', cap)
  return { statement: queueWaiting, values: [name, cap + 1] }
}

const storedSteps = select(
  `SELECT function_id, function_name
     FROM dbos.operation_outputs
    WHERE workflow_uuid = $1
    ORDER BY function_id
    LIMIT $2`,
)

export function storedStepsQuery(workflowId: string, limit: number): Query {
  return { statement: storedSteps, values: [workflowId, limit] }
}

const storedStepExists = select(
  `SELECT function_id
     FROM dbos.operation_outputs
    WHERE workflow_uuid = $1 AND function_id = $2`,
)

export function storedStepExistsQuery(workflowId: string, step: number): Query {
  return { statement: storedStepExists, values: [workflowId, step] }
}

export const descendantDepthCap = 1_000

const descendantsOf = select(
  `SELECT t.workflow_uuid, t.status, t.depth
     FROM (WITH RECURSIVE tree(workflow_uuid, status, depth) AS (
             SELECT workflow_uuid, status, 1
               FROM dbos.workflow_status
              WHERE parent_workflow_id = $1
             UNION ALL
             SELECT c.workflow_uuid, c.status, tree.depth + 1
               FROM dbos.workflow_status c
               JOIN tree ON c.parent_workflow_id = tree.workflow_uuid
              WHERE tree.depth < $3)
           SELECT workflow_uuid, status, depth FROM tree LIMIT $2) AS t`,
)

export function descendantsQuery(workflowId: string, limit: number): Query {
  return { statement: descendantsOf, values: [workflowId, limit, descendantDepthCap + 1] }
}

export const relatedPageSize = 200

export const lineageDepthCap = 50

type RelationColumn = 'parent_workflow_id' | 'forked_from'

function lineageOf(column: RelationColumn): Statement {
  return select(
    `SELECT t.ref_id, t.is_cycle, w.workflow_uuid IS NOT NULL AS found, w.name, w.status, w.created_at
     FROM (WITH RECURSIVE chain(ref_id, depth, path, is_cycle) AS (
             SELECT s.${column}, 1, ARRAY[s.${column}], false
               FROM dbos.workflow_status s
              WHERE s.workflow_uuid = $1 AND s.${column} IS NOT NULL
             UNION ALL
             SELECT p.${column}, chain.depth + 1, chain.path || p.${column},
                    p.${column} = ANY(chain.path)
               FROM chain
               JOIN dbos.workflow_status p ON p.workflow_uuid = chain.ref_id
              WHERE p.${column} IS NOT NULL AND NOT chain.is_cycle AND chain.depth < $2::int)
           SELECT ref_id, depth, is_cycle FROM chain) AS t
     LEFT JOIN dbos.workflow_status w ON w.workflow_uuid = t.ref_id
    ORDER BY t.depth
    LIMIT $2::int`,
  )
}

const parentLineage = lineageOf('parent_workflow_id')
const forkSourceLineage = lineageOf('forked_from')

export type LineageKind = 'parent' | 'fork-source'

export function lineageQuery(kind: LineageKind, workflowId: string): Query {
  return {
    statement: kind === 'parent' ? parentLineage : forkSourceLineage,
    values: [workflowId, lineageDepthCap + 1],
  }
}

function relatedPageOf(column: RelationColumn, after: boolean): Statement {
  return select(
    `SELECT workflow_uuid, name, status, created_at
     FROM dbos.workflow_status
    WHERE ${column} = $1${after ? ' AND (created_at, workflow_uuid) > ($2::bigint, $3::text)' : ''}
    ORDER BY created_at, workflow_uuid
    LIMIT $${after ? 4 : 2}`,
  )
}

function relatedCountOf(column: RelationColumn): Statement {
  return select(
    `SELECT count(*)::int AS total
     FROM dbos.workflow_status
    WHERE ${column} = $1`,
  )
}

export type RelatedKind = 'children' | 'forks'

const relatedStatements = {
  children: {
    first: relatedPageOf('parent_workflow_id', false),
    next: relatedPageOf('parent_workflow_id', true),
    count: relatedCountOf('parent_workflow_id'),
  },
  forks: {
    first: relatedPageOf('forked_from', false),
    next: relatedPageOf('forked_from', true),
    count: relatedCountOf('forked_from'),
  },
} satisfies Record<RelatedKind, { first: Statement; next: Statement; count: Statement }>

export function relatedPageQuery(
  kind: RelatedKind,
  workflowId: string,
  after: Cursor | null,
): Query {
  const statements = relatedStatements[kind]
  if (after === null) {
    return { statement: statements.first, values: [workflowId, relatedPageSize + 1] }
  }
  return {
    statement: statements.next,
    values: [workflowId, after.createdAt, after.workflowId, relatedPageSize + 1],
  }
}

export function relatedCountQuery(kind: RelatedKind, workflowId: string): Query {
  return { statement: relatedStatements[kind].count, values: [workflowId] }
}

export const rateBucketCount = 30

function scanBound(scanRows: number): number {
  if (!Number.isInteger(scanRows) || scanRows < 1) {
    throw new RangeError('the scan bound must be a positive whole number of rows')
  }
  return scanRows
}

function newestInRange(columns: string, scan: string): string {
  return `(SELECT ${columns}
             FROM dbos.workflow_status
            WHERE created_at >= $1 AND created_at < $2
            ${newestFirst}
            LIMIT ${scan}) AS recent`
}

const overviewCounts = select(
  `SELECT kind, label, total
     FROM (SELECT kind, label, total,
                  row_number() OVER (PARTITION BY kind ORDER BY total DESC, label) AS place
             FROM (SELECT CASE WHEN GROUPING(status) = 0 THEN 'status' ELSE 'queue' END AS kind,
                          COALESCE(status, queue_name) AS label,
                          count(*)::int AS total
                     FROM ${newestInRange('status, queue_name', '$4')}
                    GROUP BY GROUPING SETS ((status), (queue_name))) AS grouped
            WHERE kind = 'status' OR label IS NOT NULL) AS ranked
    WHERE kind = 'status' OR place <= $3
    ORDER BY kind DESC, CASE WHEN kind = 'queue' THEN -total ELSE 0 END, label`,
)

export function overviewCountsQuery(range: TimeRange, limit: number, scanRows: number): Query {
  return {
    statement: overviewCounts,
    values: [range.fromMs, range.toMs, limit, scanBound(scanRows)],
  }
}

const rateBuckets = select(
  `SELECT ((e.moment - $1::bigint) / $3::bigint)::int AS bucket, e.kind, count(*)::int AS total
     FROM ${newestInRange('status, queue_name, created_at, started_at_epoch_ms, completed_at', '$4')}
    CROSS JOIN LATERAL (VALUES
            ('started', COALESCE(recent.started_at_epoch_ms,
                                 CASE WHEN recent.queue_name IS NULL THEN recent.created_at END)),
            ('succeeded', CASE WHEN recent.status = 'SUCCESS' THEN recent.completed_at END),
            ('failed', CASE WHEN recent.status IN ('ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED')
                            THEN recent.completed_at END)
          ) AS e(kind, moment)
    WHERE e.moment >= $1 AND e.moment < $2
    GROUP BY 1, 2
    ORDER BY 1, 2`,
)

export function rateBucketsQuery(range: TimeRange, bucketMs: number, scanRows: number): Query {
  return {
    statement: rateBuckets,
    values: [range.fromMs, range.toMs, bucketMs, scanBound(scanRows)],
  }
}

const queueWait = select(
  `SELECT queue_name,
          count(*)::int AS samples,
          percentile_disc(0.5) WITHIN GROUP (ORDER BY wait)::bigint AS p50_ms,
          percentile_disc(0.95) WITHIN GROUP (ORDER BY wait)::bigint AS p95_ms,
          max(wait)::bigint AS max_ms
     FROM (SELECT queue_name, started_at_epoch_ms - created_at AS wait
             FROM ${newestInRange('queue_name, created_at, started_at_epoch_ms', '$4')}
            WHERE queue_name IS NOT NULL
              AND started_at_epoch_ms IS NOT NULL
              AND started_at_epoch_ms >= created_at) AS waits
    GROUP BY queue_name
    ORDER BY samples DESC, queue_name
    LIMIT $3`,
)

export function queueWaitQuery(range: TimeRange, limit: number, scanRows: number): Query {
  return {
    statement: queueWait,
    values: [range.fromMs, range.toMs, limit, scanBound(scanRows)],
  }
}

const oldestEnqueued = select(
  `SELECT workflow_uuid, name, queue_name, created_at
     FROM dbos.workflow_status
    WHERE status = 'ENQUEUED'
    ORDER BY created_at, workflow_uuid
    LIMIT 1`,
)

export function oldestEnqueuedQuery(): Query {
  return { statement: oldestEnqueued, values: [] }
}

const durationsByName = select(
  `SELECT name,
          count(*)::int AS samples,
          percentile_disc(0.5) WITHIN GROUP (ORDER BY took)::bigint AS p50_ms,
          percentile_disc(0.95) WITHIN GROUP (ORDER BY took)::bigint AS p95_ms,
          percentile_disc(0.99) WITHIN GROUP (ORDER BY took)::bigint AS p99_ms,
          max(took)::bigint AS max_ms
     FROM (SELECT name, completed_at - COALESCE(started_at_epoch_ms, created_at) AS took
             FROM ${newestInRange('name, status, created_at, started_at_epoch_ms, completed_at', '$4')}
            WHERE status IN ('SUCCESS', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED')
              AND completed_at IS NOT NULL
              AND completed_at >= COALESCE(started_at_epoch_ms, created_at)) AS finished
    GROUP BY name
    ORDER BY samples DESC, name
    LIMIT $3`,
)

export function durationsByNameQuery(range: TimeRange, limit: number, scanRows: number): Query {
  return {
    statement: durationsByName,
    values: [range.fromMs, range.toMs, limit, scanBound(scanRows)],
  }
}

export const communicationPageSize = 200
export const communicationPageBudgetBytes = 1_048_576

const closedMarkers = `('"__DBOS_STREAM_CLOSED__"', '__DBOS_STREAM_CLOSED__')`

function communicationValue(column: string, formats: number, limit: number): string {
  return `serialization,
          octet_length(${column}) AS value_bytes,
          CASE WHEN serialization = ANY($${formats}::text[]) AND octet_length(${column}) <= $${limit}
               THEN ${column} END AS value_text`
}

type PagedShape = {
  columns: string
  outerColumns?: string
  extraAs?: string
  extra?: string
  table: string
  where: string
  order: string
  outerOrder?: string
  value: string
  limit: number
}

// $1 is the workflow id, $2 the readable formats, $3 the per-value limit and $4 the byte budget of
// the page. Text is kept only for the first rows of the page whose running size fits the budget, so
// a page of large values stays small, and never for the extra row that only proves a next page.
function pagedValues(shape: PagedShape): string {
  const eligible = `(serialization = ANY($2::text[]) AND octet_length(${shape.value}) <= $3)`
  const inner = shape.extra === undefined ? '' : `${shape.extra} AS ${shape.extraAs}, `
  const outer = shape.extraAs === undefined ? '' : `${shape.extraAs}, `
  return `SELECT ${shape.outerColumns ?? shape.columns}, ${outer}serialization,
          octet_length(${shape.value}) AS value_bytes,
          CASE WHEN eligible AND running <= $4 AND ordinal < $${shape.limit}
               THEN ${shape.value} END AS value_text
     FROM (SELECT ${shape.columns}, ${inner}serialization, ${shape.value},
                  ${eligible} AS eligible,
                  sum(CASE WHEN ${eligible} THEN octet_length(${shape.value}) ELSE 0 END)
                    OVER (ORDER BY ${shape.order} ROWS UNBOUNDED PRECEDING) AS running,
                  row_number() OVER (ORDER BY ${shape.order}) AS ordinal
             FROM ${shape.table}
            WHERE ${shape.where}
            ORDER BY ${shape.order}
            LIMIT $${shape.limit}) AS page
    ORDER BY ${shape.outerOrder ?? shape.order}`
}

const communicationTotals = select(
  `SELECT (SELECT count(*)::int FROM dbos.workflow_events WHERE workflow_uuid = $1) AS events,
          (SELECT count(*)::int FROM dbos.workflow_events_history WHERE workflow_uuid = $1) AS history,
          (SELECT count(DISTINCT key)::int FROM dbos.streams WHERE workflow_uuid = $1) AS streams,
          (SELECT count(*)::int FROM dbos.notifications WHERE destination_uuid = $1) AS notifications`,
)

export function communicationTotalsQuery(workflowId: string): Query {
  return { statement: communicationTotals, values: [workflowId] }
}

export type ValueLimits = { formats: readonly string[]; limitBytes: number }

function pagedValuesOf(workflowId: string, limits: ValueLimits): unknown[] {
  return [workflowId, [...limits.formats], limits.limitBytes, communicationPageBudgetBytes]
}

function singleValueOf(workflowId: string, limits: ValueLimits): unknown[] {
  return [workflowId, [...limits.formats], limits.limitBytes]
}

const eventsFirst = select(
  pagedValues({
    columns: 'key',
    table: 'dbos.workflow_events',
    where: 'workflow_uuid = $1',
    order: 'key',
    value: 'value',
    limit: 5,
  }),
)

const eventsAfter = select(
  pagedValues({
    columns: 'key',
    table: 'dbos.workflow_events',
    where: 'workflow_uuid = $1 AND key > $5::text',
    order: 'key',
    value: 'value',
    limit: 6,
  }),
)

export function eventsQuery(
  workflowId: string,
  afterKey: string | null,
  limits: ValueLimits,
): Query {
  const values = pagedValuesOf(workflowId, limits)
  return afterKey === null
    ? { statement: eventsFirst, values: [...values, communicationPageSize + 1] }
    : { statement: eventsAfter, values: [...values, afterKey, communicationPageSize + 1] }
}

export type HistoryPosition = { step: number; key: string }

const historyFirst = select(
  pagedValues({
    columns: 'function_id, key',
    table: 'dbos.workflow_events_history',
    where: 'workflow_uuid = $1',
    order: 'function_id, key',
    value: 'value',
    limit: 5,
  }),
)

const historyAfter = select(
  pagedValues({
    columns: 'function_id, key',
    table: 'dbos.workflow_events_history',
    where: 'workflow_uuid = $1 AND (function_id, key) > ($5::int, $6::text)',
    order: 'function_id, key',
    value: 'value',
    limit: 7,
  }),
)

export function historyQuery(
  workflowId: string,
  after: HistoryPosition | null,
  limits: ValueLimits,
): Query {
  const values = pagedValuesOf(workflowId, limits)
  return after === null
    ? { statement: historyFirst, values: [...values, communicationPageSize + 1] }
    : {
        statement: historyAfter,
        values: [...values, after.step, after.key, communicationPageSize + 1],
      }
}

const streamKeysFirst = select(
  `SELECT key,
          (count(*) FILTER (WHERE value NOT IN ${closedMarkers}))::int AS value_count,
          bool_or(value IN ${closedMarkers}) AS closed
     FROM dbos.streams
    WHERE workflow_uuid = $1
    GROUP BY key
    ORDER BY key
    LIMIT $2`,
)

const streamKeysAfter = select(
  `SELECT key,
          (count(*) FILTER (WHERE value NOT IN ${closedMarkers}))::int AS value_count,
          bool_or(value IN ${closedMarkers}) AS closed
     FROM dbos.streams
    WHERE workflow_uuid = $1 AND key > $2::text
    GROUP BY key
    ORDER BY key
    LIMIT $3`,
)

export function streamKeysQuery(workflowId: string, afterKey: string | null): Query {
  return afterKey === null
    ? { statement: streamKeysFirst, values: [workflowId, communicationPageSize + 1] }
    : { statement: streamKeysAfter, values: [workflowId, afterKey, communicationPageSize + 1] }
}

const streamValues = select(
  pagedValues({
    columns: '"offset" AS value_offset',
    outerColumns: 'value_offset',
    extra: `(value IN ${closedMarkers})`,
    extraAs: 'closing',
    table: 'dbos.streams',
    where: 'workflow_uuid = $1 AND key = $5::text AND "offset" > $6::int',
    order: '"offset"',
    outerOrder: 'value_offset',
    value: 'value',
    limit: 7,
  }),
)

export function streamValuesQuery(
  workflowId: string,
  key: string,
  afterOffset: number,
  limits: ValueLimits,
): Query {
  return {
    statement: streamValues,
    values: [...pagedValuesOf(workflowId, limits), key, afterOffset, communicationPageSize + 1],
  }
}

export type NotificationPosition = { createdAt: number; id: string }

const notificationColumns =
  'message_uuid, topic, consumed, consumed_by_function_id, created_at_epoch_ms'

const notificationsFirst = select(
  pagedValues({
    columns: notificationColumns,
    table: 'dbos.notifications',
    where: 'destination_uuid = $1',
    order: 'created_at_epoch_ms, message_uuid',
    value: 'message',
    limit: 5,
  }),
)

const notificationsAfter = select(
  pagedValues({
    columns: notificationColumns,
    table: 'dbos.notifications',
    where: 'destination_uuid = $1 AND (created_at_epoch_ms, message_uuid) > ($5::bigint, $6::text)',
    order: 'created_at_epoch_ms, message_uuid',
    value: 'message',
    limit: 7,
  }),
)

export function notificationsQuery(
  workflowId: string,
  after: NotificationPosition | null,
  limits: ValueLimits,
): Query {
  const values = pagedValuesOf(workflowId, limits)
  return after === null
    ? { statement: notificationsFirst, values: [...values, communicationPageSize + 1] }
    : {
        statement: notificationsAfter,
        values: [...values, after.createdAt, after.id, communicationPageSize + 1],
      }
}

export type ValueTarget =
  | { kind: 'event'; key: string }
  | { kind: 'history'; step: number; key: string }
  | { kind: 'stream'; key: string; offset: number }
  | { kind: 'notification'; id: string }

const valueBodies = {
  event: select(
    `SELECT ${communicationValue('value', 2, 3)}
       FROM dbos.workflow_events
      WHERE workflow_uuid = $1 AND key = $4::text`,
  ),
  history: select(
    `SELECT ${communicationValue('value', 2, 3)}
       FROM dbos.workflow_events_history
      WHERE workflow_uuid = $1 AND function_id = $4::int AND key = $5::text`,
  ),
  stream: select(
    `SELECT ${communicationValue('value', 2, 3)}
       FROM dbos.streams
      WHERE workflow_uuid = $1 AND key = $4::text AND "offset" = $5::int`,
  ),
  notification: select(
    `SELECT ${communicationValue('message', 2, 3)}
       FROM dbos.notifications
      WHERE destination_uuid = $1 AND message_uuid = $4::text`,
  ),
}

export function valueBodyQuery(
  workflowId: string,
  target: ValueTarget,
  limits: ValueLimits,
): Query {
  const values = singleValueOf(workflowId, limits)
  switch (target.kind) {
    case 'event':
      return { statement: valueBodies.event, values: [...values, target.key] }
    case 'history':
      return { statement: valueBodies.history, values: [...values, target.step, target.key] }
    case 'stream':
      return { statement: valueBodies.stream, values: [...values, target.key, target.offset] }
    case 'notification':
      return { statement: valueBodies.notification, values: [...values, target.id] }
  }
}

const workflowIndexes = select(
  `SELECT keys.key_columns,
          keys.key_defaults,
          keys.key_prefix,
          keys.key_trigram,
          pg_get_expr(i.indpred, i.indrelid) AS predicate,
          am.amname::text AS access_method,
          i.indisvalid AS valid,
          i.indisready AS ready,
          i.indislive AS live
     FROM pg_index i
     JOIN pg_class t ON t.oid = i.indrelid
     JOIN pg_class ic ON ic.oid = i.indexrelid
     JOIN pg_am am ON am.oid = ic.relam
    CROSS JOIN LATERAL (
          SELECT array_agg(a.attname::text ORDER BY k.ord) AS key_columns,
                 array_agg(COALESCE(i.indcollation[k.ord - 1] = a.attcollation, false)
                           AND COALESCE(oc.opcdefault
                                OR (k.ord = 1 AND oc.opcname IN ('text_pattern_ops', 'varchar_pattern_ops')),
                                false) ORDER BY k.ord) AS key_defaults,
                 array_agg(COALESCE(oc.opcname IN ('text_pattern_ops', 'varchar_pattern_ops')
                           OR (oc.opcdefault AND col.collname IN ('C', 'POSIX')),
                                false) ORDER BY k.ord) AS key_prefix,
                 array_agg(COALESCE(oc.opcname = 'gin_trgm_ops'
                           AND i.indcollation[k.ord - 1] = a.attcollation, false)
                           ORDER BY k.ord) AS key_trigram
            FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
            LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
            LEFT JOIN pg_opclass oc ON oc.oid = i.indclass[k.ord - 1]
            LEFT JOIN pg_collation col ON col.oid = i.indcollation[k.ord - 1]
           WHERE k.ord <= i.indnkeyatts) AS keys
    WHERE t.relnamespace = (SELECT n.oid FROM pg_namespace n WHERE n.nspname = $1::text)
      AND t.relname = $2::text`,
)

export function workflowIndexesQuery(schema: string, table: string): Query {
  return { statement: workflowIndexes, values: [schema, table] }
}
