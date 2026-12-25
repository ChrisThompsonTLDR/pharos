import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { loadResearchGrants, readTablesFor } from '../e2e/research/grants.ts'
import { adminUrl, type Cluster, createDatabase, type TestDatabase } from './postgres'

const research = loadResearchGrants()

export const contractReadTables = research.readTables
export const contractWriteGrants = research.write

export function contractReadFor(version: number): string[] {
  return readTablesFor(research, version)
}

export type Grants = 'read' | 'write' | 'both' | 'none'

export type TestRole = { name: string; password: string; url: string }

function urlFor(cluster: Cluster, user: string, password: string, database: string): string {
  const url = adminUrl(cluster)
  url.username = user
  url.password = password
  url.pathname = `/${database}`
  return url.toString()
}

export async function withAdmin<T>(url: string, work: (client: pg.Client) => Promise<T>) {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

export class DbosDatabase {
  readonly database: TestDatabase
  readonly name: string
  readonly adminDatabaseUrl: string
  readonly version: number
  readonly cluster: Cluster
  readonly roles: TestRole[] = []

  constructor(database: TestDatabase, name: string, version: number, cluster: Cluster) {
    this.database = database
    this.name = name
    this.adminDatabaseUrl = database.url
    this.version = version
    this.cluster = cluster
  }

  admin<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
    return withAdmin(this.adminDatabaseUrl, work)
  }

  async makeRole(grants: Grants, version = this.version): Promise<TestRole> {
    const name = `pharos_t_${randomBytes(6).toString('hex')}`
    const password = `pw-${randomBytes(9).toString('hex')}`
    await this.admin(async (client) => {
      await client.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}'`)
      await client.query(`GRANT CONNECT ON DATABASE ${this.name} TO ${name}`)
      if (grants === 'none') {
        return
      }
      await client.query(`GRANT USAGE ON SCHEMA dbos TO ${name}`)
      if (grants === 'read' || grants === 'both') {
        const tables = contractReadFor(version).map((t) => `dbos.${t}`)
        await client.query(`GRANT SELECT ON ${tables.join(', ')} TO ${name}`)
      }
      if (grants === 'write' || grants === 'both') {
        for (const [table, privileges] of contractWriteGrants) {
          await client.query(`GRANT ${privileges.join(', ')} ON dbos.${table} TO ${name}`)
        }
      }
    })
    const role = { name, password, url: urlFor(this.cluster, name, password, this.name) }
    this.roles.push(role)
    return role
  }

  async makeSuperuser(): Promise<TestRole> {
    const name = `pharos_t_${randomBytes(6).toString('hex')}`
    const password = `pw-${randomBytes(9).toString('hex')}`
    await this.admin((client) =>
      client.query(`CREATE ROLE ${name} LOGIN SUPERUSER PASSWORD '${password}'`),
    )
    const role = { name, password, url: urlFor(this.cluster, name, password, this.name) }
    this.roles.push(role)
    return role
  }

  async setSchemaVersion(version: number): Promise<void> {
    await this.admin((client) =>
      client.query('UPDATE dbos.dbos_migrations SET version = $1', [version]),
    )
  }

  async fingerprint(): Promise<string> {
    return this.admin(async (client) => {
      const tables = await client.query<{ relname: string }>(
        `SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'dbos'::regnamespace AND c.relkind = 'r' ORDER BY 1`,
      )
      const parts: string[] = []
      for (const { relname } of tables.rows) {
        const hash = await client.query<{ h: string }>(
          `SELECT md5(COALESCE(string_agg(t::text || '/' || t.xmin::text || '/' || t.xmax::text, '|' ORDER BY t::text), '')) AS h FROM dbos."${relname}" t`,
        )
        parts.push(`${relname}=${hash.rows[0]?.h}`)
      }
      const catalog = await client.query<{ h: string }>(
        `SELECT md5(string_agg(c.oid::text || c.relname || COALESCE(c.relacl::text, ''), ',' ORDER BY c.oid)) AS h
           FROM pg_class c WHERE c.relnamespace = 'dbos'::regnamespace`,
      )
      const roles = await client.query<{ h: string }>(
        `SELECT md5(string_agg(rolname || rolsuper::text, ',' ORDER BY rolname)) AS h FROM pg_roles`,
      )
      return `${parts.join(';')};catalog=${catalog.rows[0]?.h};roles=${roles.rows[0]?.h}`
    })
  }

  async drop(): Promise<void> {
    await this.database.drop()
    const admin = new pg.Client({ connectionString: adminUrl(this.cluster).toString() })
    await admin.connect()
    try {
      for (const role of this.roles) {
        await admin.query(`DROP ROLE IF EXISTS ${role.name}`)
      }
    } finally {
      await admin.end()
    }
  }
}

const workflowStatusColumns = `
  workflow_uuid text NOT NULL PRIMARY KEY,
  status text,
  name text,
  authenticated_user text,
  assumed_role text,
  authenticated_roles text,
  request text,
  output text,
  error text,
  executor_id text,
  created_at bigint NOT NULL DEFAULT ((EXTRACT(epoch FROM clock_timestamp()) * 1000.0))::bigint,
  updated_at bigint NOT NULL DEFAULT ((EXTRACT(epoch FROM clock_timestamp()) * 1000.0))::bigint,
  application_version text,
  application_id text,
  class_name varchar(255),
  config_name varchar(255),
  recovery_attempts bigint DEFAULT 0,
  queue_name text,
  workflow_timeout_ms bigint,
  workflow_deadline_epoch_ms bigint,
  inputs text,
  started_at_epoch_ms bigint,
  deduplication_id text,
  priority integer NOT NULL DEFAULT 0,
  queue_partition_key text,
  forked_from text,
  owner_xid text,
  parent_workflow_id text,
  serialization text,
  delay_until_epoch_ms bigint,
  was_forked_from boolean NOT NULL DEFAULT false,
  rate_limited boolean NOT NULL DEFAULT false,
  completed_at bigint,
  attributes jsonb,
  schedule_name text,
  debounce_deadline_epoch_ms bigint,
  is_debounced boolean NOT NULL DEFAULT false,
  application_name text,
  creator_xid text`

const operationOutputsColumns = `
  workflow_uuid text NOT NULL,
  function_id integer NOT NULL,
  function_name text NOT NULL DEFAULT '',
  output text,
  error text,
  child_workflow_id text,
  started_at_epoch_ms bigint,
  completed_at_epoch_ms bigint,
  serialization text,
  application_name text,
  retention_timestamp bigint NOT NULL DEFAULT ((EXTRACT(epoch FROM now()) * 1000.0))::bigint,
  PRIMARY KEY (workflow_uuid, function_id)`

const workflowSchedulesColumns = `
  schedule_id text PRIMARY KEY,
  schedule_name text NOT NULL UNIQUE,
  workflow_name text NOT NULL,
  workflow_class_name text,
  schedule text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  context text NOT NULL,
  last_fired_at text DEFAULT NULL,
  automatic_backfill boolean NOT NULL DEFAULT false,
  cron_timezone text DEFAULT NULL,
  queue_name text DEFAULT NULL,
  application_name text DEFAULT NULL`

const queuesColumns = `
  queue_id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name text NOT NULL UNIQUE,
  concurrency int4,
  worker_concurrency int4,
  rate_limit_max int4,
  rate_limit_period_sec double precision,
  priority_enabled boolean NOT NULL DEFAULT false,
  partition_queue boolean NOT NULL DEFAULT false,
  polling_interval_sec double precision NOT NULL DEFAULT 1.0,
  created_at bigint NOT NULL DEFAULT ((EXTRACT(epoch FROM now()) * 1000.0))::bigint,
  updated_at bigint NOT NULL DEFAULT ((EXTRACT(epoch FROM now()) * 1000.0))::bigint,
  application_name text DEFAULT NULL,
  partition_concurrency int4 DEFAULT NULL,
  partition_worker_concurrency int4 DEFAULT NULL,
  partition_rate_limit_max int4 DEFAULT NULL,
  partition_rate_limit_period_sec double precision DEFAULT NULL`

export type NewQueue = {
  name: string
  concurrency?: number | null
  workerConcurrency?: number | null
  rateLimit?: { limit: number; periodSec: number } | null
  partitionConcurrency?: number | null
  partitionWorkerConcurrency?: number | null
  partitionRateLimit?: { limit: number; periodSec: number } | null
  pollingIntervalSec?: number
  application?: string | null
}

export async function insertQueues(client: pg.Client, queues: readonly NewQueue[]): Promise<void> {
  for (const q of queues) {
    await client.query(
      `INSERT INTO dbos.queues
         (name, concurrency, worker_concurrency, rate_limit_max, rate_limit_period_sec,
          partition_queue, partition_concurrency, partition_worker_concurrency,
          partition_rate_limit_max, partition_rate_limit_period_sec, polling_interval_sec,
          application_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        q.name,
        q.concurrency ?? null,
        q.workerConcurrency ?? null,
        q.rateLimit?.limit ?? null,
        q.rateLimit?.periodSec ?? null,
        q.partitionConcurrency != null ||
          q.partitionWorkerConcurrency != null ||
          q.partitionRateLimit != null,
        q.partitionConcurrency ?? null,
        q.partitionWorkerConcurrency ?? null,
        q.partitionRateLimit?.limit ?? null,
        q.partitionRateLimit?.periodSec ?? null,
        q.pollingIntervalSec ?? 1,
        q.application ?? null,
      ],
    )
  }
}

const communicationTableColumns: Record<string, string> = {
  workflow_events: `
    workflow_uuid text NOT NULL,
    key text NOT NULL,
    value text NOT NULL,
    serialization text,
    PRIMARY KEY (workflow_uuid, key)`,
  workflow_events_history: `
    workflow_uuid text NOT NULL,
    function_id integer NOT NULL,
    key text NOT NULL,
    value text NOT NULL,
    serialization text,
    PRIMARY KEY (workflow_uuid, function_id, key)`,
  streams: `
    workflow_uuid text NOT NULL,
    key text NOT NULL,
    value text NOT NULL,
    "offset" integer NOT NULL,
    function_id integer NOT NULL DEFAULT 0,
    serialization text,
    PRIMARY KEY (workflow_uuid, key, "offset")`,
  notifications: `
    message_uuid text NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    destination_uuid text NOT NULL,
    topic text,
    message text NOT NULL,
    created_at_epoch_ms bigint NOT NULL DEFAULT ((EXTRACT(epoch FROM now()) * 1000.0))::bigint,
    serialization text,
    consumed boolean NOT NULL DEFAULT false,
    consumed_by_function_id integer`,
}

export type NewSchedule = {
  name: string
  context: string
  workflow?: string
  cron?: string
  status?: string
  queue?: string | null
  application?: string | null
  timezone?: string | null
}

export async function insertSchedules(
  client: pg.Client,
  schedules: readonly NewSchedule[],
): Promise<void> {
  for (const s of schedules) {
    await client.query(
      `INSERT INTO dbos.workflow_schedules
         (schedule_id, schedule_name, workflow_name, workflow_class_name, schedule, status, context,
          queue_name, application_name, cron_timezone)
       VALUES ($1, $1, $2, '', $3, $4, $5, $6, $7, $8)`,
      [
        s.name,
        s.workflow ?? 'nightly_report',
        s.cron ?? '0 3 * * *',
        s.status ?? 'ACTIVE',
        s.context,
        s.queue ?? null,
        s.application ?? null,
        s.timezone ?? null,
      ],
    )
  }
}

export type NewWorkflow = {
  id: string
  createdAt: number
  status?: string
  name?: string
  queue?: string | null
  version?: string
  application?: string
  executor?: string
  user?: string | null
  startedAt?: number | null
  completedAt?: number | null
  parentId?: string | null
  forkedFrom?: string | null
}

export type NewStep = {
  workflowId: string
  functionId: number
  name?: string
  startedAt: number | null
  completedAt: number | null
  error?: string | null
}

export async function insertWorkflows(
  client: pg.Client,
  workflows: readonly NewWorkflow[],
): Promise<void> {
  for (const w of workflows) {
    await client.query(
      `INSERT INTO dbos.workflow_status
         (workflow_uuid, status, name, queue_name, application_version, application_name,
          executor_id, created_at, updated_at, started_at_epoch_ms, completed_at, authenticated_user,
          parent_workflow_id, forked_from)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10, $11, $12, $13)`,
      [
        w.id,
        w.status ?? 'SUCCESS',
        w.name ?? 'checkout',
        w.queue ?? null,
        w.version ?? 'v1',
        w.application ?? 'shop',
        w.executor ?? 'exec-1',
        w.createdAt,
        w.startedAt ?? null,
        w.completedAt ?? null,
        w.user ?? null,
        w.parentId ?? null,
        w.forkedFrom ?? null,
      ],
    )
  }
}

export async function insertSteps(client: pg.Client, steps: readonly NewStep[]): Promise<void> {
  for (const s of steps) {
    await client.query(
      `INSERT INTO dbos.operation_outputs
         (workflow_uuid, function_id, function_name, started_at_epoch_ms, completed_at_epoch_ms, error)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        s.workflowId,
        s.functionId,
        s.name ?? `step_${s.functionId}`,
        s.startedAt,
        s.completedAt,
        s.error ?? null,
      ],
    )
  }
}

export async function createDbosDatabase(
  version = 132,
  options: {
    cluster?: Cluster
    name?: string
    workflowTables?: boolean
    scheduleTable?: boolean
    queueTable?: boolean
    communicationTables?: boolean
  } = {},
): Promise<DbosDatabase> {
  const cluster = options.cluster ?? 'PHAROS_TEST_DBOS_PG_URL'
  const database = await createDatabase(cluster, options.name)
  const name = new URL(database.url).pathname.slice(1)
  const dbos = new DbosDatabase(database, name, version, cluster)
  await dbos.admin(async (client) => {
    await client.query('CREATE SCHEMA dbos')
    const tables = [...contractReadFor(version), 'event_dispatch_kv']
    for (const table of tables) {
      if (options.workflowTables === true && table === 'workflow_status') {
        await client.query(
          `CREATE TABLE dbos.workflow_status (${workflowStatusColumns}${version >= 126 ? ', suspend_key text' : ''})`,
        )
        await client.query(
          'CREATE INDEX idx_workflow_status_created_at ON dbos.workflow_status (created_at)',
        )
      } else if (options.workflowTables === true && table === 'operation_outputs') {
        await client.query(`CREATE TABLE dbos.operation_outputs (${operationOutputsColumns})`)
      } else if (options.queueTable === true && table === 'queues') {
        await client.query(`CREATE TABLE dbos.queues (${queuesColumns})`)
      } else if (options.scheduleTable === true && table === 'workflow_schedules') {
        await client.query(`CREATE TABLE dbos.workflow_schedules (${workflowSchedulesColumns})`)
      } else if (options.workflowTables === true && table === 'workflow_output') {
        await client.query(
          `CREATE TABLE dbos.workflow_output (
             workflow_uuid text NOT NULL PRIMARY KEY,
             output text,
             error text,
             retention_timestamp bigint NOT NULL DEFAULT ((EXTRACT(epoch FROM now()) * 1000.0))::bigint
           )`,
        )
      } else if (options.workflowTables === true && table === 'workflow_input') {
        await client.query(
          `CREATE TABLE dbos.workflow_input (
             workflow_uuid text NOT NULL PRIMARY KEY,
             inputs text,
             retention_timestamp bigint NOT NULL DEFAULT ((EXTRACT(epoch FROM now()) * 1000.0))::bigint
           )`,
        )
      } else if (options.communicationTables === true && table in communicationTableColumns) {
        await client.query(`CREATE TABLE dbos."${table}" (${communicationTableColumns[table]})`)
      } else if (table === 'dbos_migrations') {
        await client.query('CREATE TABLE dbos.dbos_migrations (version bigint PRIMARY KEY)')
        await client.query('INSERT INTO dbos.dbos_migrations (version) VALUES ($1)', [version])
      } else {
        await client.query(`CREATE TABLE dbos."${table}" (id int PRIMARY KEY, note text)`)
        await client.query(`INSERT INTO dbos."${table}" VALUES (1, 'row')`)
      }
    }
    await client.query(
      "CREATE FUNCTION dbos.enqueue_workflow() RETURNS int LANGUAGE sql AS 'SELECT 1'",
    )
    await client.query("CREATE FUNCTION dbos.send_message() RETURNS int LANGUAGE sql AS 'SELECT 1'")
    await client.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`)
  })
  return dbos
}
