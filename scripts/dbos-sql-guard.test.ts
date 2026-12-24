import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  scanActionSource,
  scanActionsDirectory,
  scanDirectory,
  scanImporters,
  scanSource,
  statementRun,
} from './dbos-sql-guard'

const interpolate = (name: string) => `$${'{'}${name}}`
const known = new Set(['session.ts', 'check.ts', 'gate.ts', 'statements.ts', 'errors.ts'])

function scan(source: string, file = 'src/server/dbos/check.ts') {
  return scanSource(file, source, known)
}

describe('the DBOS connection modules as they are', () => {
  it('contain no statement that changes a database and import nothing outside their directory', () => {
    expect(scanDirectory(join(import.meta.dirname, '..', 'src', 'server', 'dbos'))).toEqual([])
  })

  it('has real modules to scan', () => {
    const dir = join(import.meta.dirname, '..', 'src', 'server', 'dbos')
    const sources = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    expect(sources).toEqual(
      expect.arrayContaining(['session.ts', 'check.ts', 'gate.ts', 'statements.ts']),
    )
  })
})

describe('statements that change a database are refused', () => {
  it.each([
    ['CREATE TABLE dbos.evil (id int)'],
    ['create or replace function dbos.f() returns int as $$ select 1 $$ language sql'],
    ['ALTER TABLE dbos.workflow_status ADD COLUMN x int'],
    ['DROP TABLE dbos.workflow_status'],
    ['DROP SCHEMA dbos CASCADE'],
    ['TRUNCATE dbos.workflow_status'],
    ['TRUNCATE TABLE dbos.workflow_status'],
    ['GRANT SELECT ON dbos.workflow_status TO someone'],
    ['REVOKE ALL ON dbos.workflow_status FROM someone'],
    ['INSERT INTO dbos.dbos_migrations VALUES (1)'],
    ['UPDATE dbos.dbos_migrations SET version = 1'],
    ['DELETE FROM dbos.workflow_status'],
    ['MERGE INTO dbos.queues q USING x ON true WHEN MATCHED THEN DELETE'],
    ['COPY dbos.queues FROM STDIN'],
    ['SELECT * INTO dbos.copy FROM dbos.workflow_status'],
    ['SELECT 1 FROM dbos.workflow_status FOR UPDATE'],
    ['SELECT 1 FROM dbos.workflow_status FOR NO KEY UPDATE'],
    ['VACUUM dbos.workflow_status'],
    ['REINDEX TABLE dbos.workflow_status'],
    ['COMMIT'],
    ['BEGIN'],
    ['BEGIN READ WRITE'],
    ['START TRANSACTION READ WRITE'],
    ['SET TRANSACTION READ WRITE'],
    ['SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE'],
    ['SET default_transaction_read_only = off'],
    ['SET ROLE postgres'],
    ['SET LOCAL role = postgres'],
    ['SET LOCAL enable_bitmapscan = off, role = postgres'],
    ['SET enable_bitmapscan = off'],
    ['SET LOCAL enable_seqscan = off'],
    ["SELECT nextval('dbos.s')"],
    ["SELECT set_config('transaction_read_only', 'off', true)"],
    ['SELECT pg_terminate_backend(1)'],
    ['SELECT pg_advisory_lock(1)'],
    ['SELECT lo_create(0)'],
    ['ALTER SYSTEM SET max_connections = 1'],
    ['COMMENT ON TABLE dbos.queues IS x'],
    ['CALL dbos.procedure()'],
    ['DO $$ BEGIN END $$'],
    ['SET search_path = evil'],
    ['SET SESSION AUTHORIZATION postgres'],
    ['RESET ALL'],
    ['DISCARD ALL'],
    ["COPY dbos.queues TO PROGRAM 'x'"],
    ["COPY (SELECT 1) TO '/tmp/x'"],
    ["SELECT pg_notify('a', 'b')"],
    ['SELECT txid_current()'],
    ['SELECT pg_stat_reset()'],
    ["SELECT pg_read_file('/etc/passwd')"],
    ['SELECT lo_unlink(1)'],
    ['UPDATE ONLY dbos.queues SET a = 1'],
    ['UPDATE dbos.queues AS q SET a = 1'],
    ['UPDATE dbos.queues q SET a = 1'],
    ['DELETE FROM ONLY dbos.queues'],
    ['LISTEN dbos_notifications_channel'],
    ['NOTIFY dbos_notifications_channel'],
  ])('refuses %s in a string', (sql) => {
    for (const quote of ["'", '"', '`']) {
      const literal = sql.includes(quote)
        ? `\`${sql.replaceAll('`', '')}\``
        : `${quote}${sql}${quote}`
      const violations = scan(`export const s = ${literal}\n`)
      expect(
        violations.map((v) => v.rule),
        `${sql} in ${quote}`,
      ).toContain('statement')
    }
  })

  it('refuses it split over lines and in a template with a value', () => {
    const drop = ['export const s = `DROP', '   TABLE ', interpolate('name'), '`', ''].join('\n')
    expect(scan(drop).map((v) => v.rule)).toContain('statement')
    const del = ['export const s = `delete', 'from ', interpolate('t'), '`', ''].join('\n')
    expect(scan(del).map((v) => v.rule)).toContain('statement')
  })

  it('allows what the modules really use', () => {
    expect(scan("export const a = 'BEGIN READ ONLY'\nexport const b = 'ROLLBACK'\n")).toEqual([])
    const timeout = `export const c = \`SET LOCAL statement_timeout = ${interpolate('ms')}\`\n`
    expect(scan(timeout)).toEqual([])
    const memory = `export const g = \`SET LOCAL work_mem = '${interpolate('megabytes')}MB'\`\n`
    expect(scan(memory)).toEqual([])
    expect(scan("export const h = 'SET LOCAL enable_bitmapscan = off'\n")).toEqual([])
    expect(scan("export const i = 'SET LOCAL enable_bitmapscan = on'\n")).toEqual([])
    expect(
      scan("export const d = 'SELECT version::int AS version FROM dbos.dbos_migrations'\n"),
    ).toEqual([])
    expect(scan("export const e = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']\n")).toEqual(
      [],
    )
    const message = `export const f = \`lacks ${interpolate('privilege')} on ${interpolate('object')}\`\n`
    expect(scan(message)).toEqual([])
  })

  it('does not read a comment as a statement, but does read one that hides after code', () => {
    expect(scan('// DROP TABLE x\nexport const a = 1\n')).toEqual([])
    expect(
      scan("export const a = 'x' // fine\nexport const b = 'DROP TABLE y'\n").length,
    ).toBeGreaterThan(0)
  })
})

describe('index names and the index catalog', () => {
  it.each([
    ["SELECT 1 FROM dbos.workflow_status USING INDEX 'idx_workflow_status_failed'"],
    ["export const i = 'workflow_status_created_at_index'"],
    ["export const i = 'uq_workflow_status_queue_name_dedup_idx'"],
  ])('refuses a string that names an index: %s', (text) => {
    const source = text.startsWith('export') ? `${text}\n` : `export const s = "${text}"\n`
    expect(scan(source, 'src/server/dbos/statements.ts').map((v) => v.rule)).toContain('index name')
    expect(scan(source).map((v) => v.rule)).toContain('index name')
  })

  it.each([
    'pg_index',
    'pg_indexes',
    'pg_stat_user_indexes',
    'pg_get_indexdef(i.indexrelid)',
    'i.indexrelid',
    "pg_class c WHERE c.relkind = 'i'",
    "pg_class c WHERE c.relkind IN ('r', 'i')",
  ])('lets only statements.ts read the index catalog: %s', (word) => {
    const source = [
      'export const s = ',
      String.fromCharCode(96),
      `SELECT 1 FROM ${word}`,
      String.fromCharCode(96),
      '\n',
    ].join('')
    expect(scan(source, 'src/server/dbos/statements.ts').map((v) => v.rule)).not.toContain(
      'index catalog',
    )
    for (const other of ['check.ts', 'read.ts', 'filters.ts', 'indexRecipes.ts']) {
      expect(scan(source, `src/server/dbos/${other}`).map((v) => v.rule)).toContain('index catalog')
    }
  })

  it('lets statements.ts read the index catalog in one statement only', () => {
    const one = "export const a = 'SELECT 1 FROM pg_index'\n"
    const two = `${one}export const b = "SELECT 1 FROM pg_class WHERE relkind = 'i'"\n`
    expect(scan(one, 'src/server/dbos/statements.ts')).toEqual([])
    expect(scan(two, 'src/server/dbos/statements.ts').map((v) => v.rule)).toContain('index catalog')
  })

  it('does not take the table kinds the other statements read as the index catalog', () => {
    const tables = "export const a = \"SELECT 1 FROM pg_class c WHERE c.relkind IN ('r', 'p')\"\n"
    expect(scan(tables, 'src/server/dbos/check.ts').map((v) => v.rule)).not.toContain(
      'index catalog',
    )
  })

  it('does not take ordinary words as an index name', () => {
    expect(
      scan("export const a = 'index of the first step'\nexport const b = 'created_at'\n"),
    ).toEqual([])
  })
})

describe('imports stay inside the DBOS directory', () => {
  it.each([
    ["import { x } from '../connections/repository'", 'a sibling directory'],
    ["import { x } from './unknown'", 'a file that is not there'],
    ["import { x } from '../../server/store'", 'the store'],
    ["import fs from 'node:fs'", 'a built-in'],
    ["import { Pool } from 'pg-pool'", 'another database package'],
    ["import postgres from 'postgres'", 'another database client'],
    ["import { x } from '@tanstack/react-start'", 'the framework'],
    ["export { x } from '../other'", 'a re-export'],
    ["const x = await import('../other')", 'a dynamic import'],
    ['const x = await import(path)', 'a computed import'],
    ["const x = require('../other')", 'require'],
    ["import '../side-effect'", 'a bare import'],
  ])('refuses %s (%s)', (statement) => {
    expect(scan(`${statement}\n`).map((v) => v.rule)).toContain('import')
  })

  it('allows a sibling module, and "pg" only in the two files that need it', () => {
    expect(scan("import { a } from './session'\nimport type { b } from './errors'\n")).toEqual([])
    expect(scan("import pg from 'pg'\n", 'src/server/dbos/session.ts')).toEqual([])
    expect(scan("import pg from 'pg'\n", 'src/server/dbos/errors.ts')).toEqual([])
    expect(scan("import pg from 'pg'\n", 'src/server/dbos/check.ts').map((v) => v.rule)).toContain(
      'import',
    )
  })
})

describe('only the session module touches a connection', () => {
  it.each([
    'await client.query(text)',
    'await pool.query(text)',
    'const c = new pg.Client(url)',
    'const c = new Client(url)',
    'const p = new Pool({})',
    'await c.connect()',
    'c.queryStream(x)',
  ])('refuses %s in any other module', (code) => {
    expect(scan(`${code}\n`).map((v) => v.rule)).toContain('database access')
    expect(scan(`${code}\n`, 'src/server/dbos/session.ts').map((v) => v.rule)).not.toContain(
      'database access',
    )
  })
})

describe('a directory with a bad module fails the scan', () => {
  it('reports the file and the rule', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dbos-guard-'))
    writeFileSync(join(dir, 'ok.ts'), "export const a = 'SELECT 1'\n")
    writeFileSync(
      join(dir, 'bad.ts'),
      "import { x } from './ok'\nexport const b = 'DROP TABLE dbos.queues'\n",
    )
    mkdirSync(join(dir, 'nested'))
    const violations = scanDirectory(dir)
    expect(violations.map((v) => [v.file.split('/').pop(), v.rule]).sort()).toEqual([
      ['bad.ts', 'statement'],
      ['nested', 'layout'],
    ])
  })

  it('ignores test files, which hold statements on purpose', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dbos-guard-'))
    writeFileSync(join(dir, 'a.test.ts'), "export const b = 'DROP TABLE dbos.queues'\n")
    expect(scanDirectory(dir)).toEqual([])
  })
})

describe('a Statement cannot be forged in the DBOS directory', () => {
  it.each([
    "export const s = { text: 'DELETE' } as Statement",
    "export const s = <Statement>{ text: 'x' }",
    'export const s = x as unknown as Statement',
    'export const b = statementBrand',
    "export const s = { text: 'DELETE' } as never",
    "export const s = { text: 'DELETE' } as any",
    "// @ts-expect-error forged\nexport const s: Statement = { text: 'x' }",
  ])('refuses %s', (code) => {
    expect(scan(`${code}\n`).map((v) => v.rule)).toContain('forged statement')
  })

  it('lets statements.ts make them, the one place that checks the text', () => {
    expect(
      scan(
        'export const s = Object.freeze({ text }) as Statement\n',
        'src/server/dbos/statements.ts',
      ),
    ).toEqual([])
  })
})

describe('a statement built with an array join or concat is refused', () => {
  it.each([
    "export const t = ['select id', 'from t where a = 1'].join(' ')\n",
    "export const t = ['select id', 'from t'].concat(extra).join(' ')\n",
    "export const t = 'select id from t where '.concat(clause)\n",
    'export const t = `select id from t`.concat(clause)\n',
  ])('flags %s in the DBOS directory', (code) => {
    expect(scan(code).map((v) => v.rule)).toContain('built statement')
  })

  it('flags the same in an action module', () => {
    const found = scanActionSource(
      'src/server/actions/x.ts',
      "export const t = ['select id', 'from t'].join(' ')\n",
      new Set(),
    )
    expect(found.map((v) => v.rule)).toContain('built statement')
  })

  it('leaves a join of plain words alone', () => {
    expect(scan("export const t = ['a', 'b'].join(', ')\n")).toEqual([])
  })
})

describe('a statement built at run time is refused', () => {
  it('flags a template with a value and a concatenation next to SQL words', () => {
    const templated = `export const q = \`SELECT * FROM ${interpolate('table')}\`\n`
    expect(scan(templated).map((v) => v.rule)).toContain('built statement')
    expect(scan("export const q = 'SELECT * FROM ' + table\n").map((v) => v.rule)).toContain(
      'built statement',
    )
    expect(scan("export const q = table + ' WHERE id = 1'\n").map((v) => v.rule)).toContain(
      'built statement',
    )
  })

  it('lets a message with values and a plain concatenation of words that are not SQL through', () => {
    const message = `export const m = \`the ${interpolate('x')} differ\`\n`
    expect(scan(message)).toEqual([])
    expect(scan("export const m = 'a ' + b + ' c'\n")).toEqual([])
  })
})

describe('only the gate and the check import the session, and only the check and the session import the statements', () => {
  it('refuses the others', () => {
    expect(scan("import { a } from './session'\n", 'src/server/dbos/gate.ts')).toEqual([])
    expect(
      scan("import { a } from './session'\n", 'src/server/dbos/errors.ts').map((v) => v.rule),
    ).toEqual(['import'])
    expect(
      scan("import { a } from './statements'\n", 'src/server/dbos/gate.ts').map((v) => v.rule),
    ).toEqual(['import'])
    expect(scan("import * as s from './statements'\n", 'src/server/dbos/check.ts')).toEqual([])
  })

  it('lets the read module import the statements and the gate but not the session', () => {
    expect(
      scan(
        "import { q } from './statements'\nimport { g } from './gate'\n",
        'src/server/dbos/read.ts',
      ),
    ).toEqual([])
    expect(
      scan("import { s } from './session'\n", 'src/server/dbos/read.ts').map((v) => v.rule),
    ).toEqual(['import'])
  })
})

describe('only the read module, the check and the session run a statement', () => {
  it.each([
    'const rows = await session.rows(query.statement, query.values)',
    'const rows = await session.rows<Row>(query.statement)',
    "const rows = await session['rows'](query.statement)",
    'const run = session.rows',
    'const { rows } = session',
    'const run = session . rows.bind(session)',
  ])('refuses %s anywhere else', (code) => {
    expect(scan(`${code}\n`, 'src/server/dbos/errors.ts').map((v) => v.rule)).toContain(
      'database access',
    )
    expect(scan(`${code}\n`, 'src/server/dbos/gate.ts').map((v) => v.rule)).toContain(
      'database access',
    )
    expect(scan(`${code}\n`, 'src/server/dbos/read.ts')).toEqual([])
    expect(scan(`${code}\n`, 'src/server/dbos/check.ts')).toEqual([])
  })

  it('holds for the real modules: only the check, the read module and the session touch rows', () => {
    const dir = join(import.meta.dirname, '..', 'src', 'server', 'dbos')
    const runners = readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .filter((f) => statementRun.test(readFileSync(join(dir, f), 'utf8')))
    expect(runners.sort()).toEqual(['check.ts', 'read.ts', 'session.ts'])
  })
})

describe('no code outside the DBOS directory opens a DBOS connection', () => {
  const src = join(import.meta.dirname, '..', 'src')

  it('holds for the real source tree', () => {
    expect(scanImporters(src, join(src, 'server', 'dbos'))).toEqual([])
  })

  it.each([
    ['routes/workflows.tsx', "import { withReadOnlySession } from '../server/dbos/session'\n"],
    ['routes/api/x.ts', "import { withReadOnlySession } from '../../server/dbos/session.ts'\n"],
    ['server/connections/a.ts', "import * as s from '../dbos/statements'\n"],
    ['server/connections/b.ts', "export { withReadOnlySession } from '../dbos/session'\n"],
    ['routes/c.tsx', "const m = await import('../server/dbos/session')\n"],
  ])('fails when %s reaches the session or the statements directly', (file, code) => {
    const root = mkdtempSync(join(tmpdir(), 'dbos-importers-'))
    const dbos = join(root, 'server', 'dbos')
    mkdirSync(dbos, { recursive: true })
    mkdirSync(join(root, file.split('/').slice(0, -1).join('/')), { recursive: true })
    writeFileSync(join(root, file), code)
    expect(scanImporters(root, dbos).map((v) => v.rule)).toEqual(['database access'])
  })

  it.each([
    ['routes/a.tsx', "import { withReadOnlySession } from '../server/dbos/session.js'\n"],
    ['routes/b.tsx', "import { withReadOnlySession } from '../server/dbos/./session'\n"],
    ['routes/c.tsx', "import * as s from '../server/x/../dbos/statements.ts'\n"],
    ['routes/d.tsx', "const m = await import('../server/dbos/session.mjs')\n"],
  ])('fails when %s reaches the session through a written-out specifier', (file, code) => {
    const root = mkdtempSync(join(tmpdir(), 'dbos-importers-'))
    const dbos = join(root, 'server', 'dbos')
    mkdirSync(dbos, { recursive: true })
    mkdirSync(join(root, 'routes'), { recursive: true })
    writeFileSync(join(root, file), code)
    expect(scanImporters(root, dbos).map((v) => v.rule)).toEqual(['database access'])
  })

  function scanFixture(file: string, code: string) {
    const root = mkdtempSync(join(tmpdir(), 'dbos-importers-'))
    const dbos = join(root, 'server', 'dbos')
    mkdirSync(dbos, { recursive: true })
    mkdirSync(join(root, file.split('/').slice(0, -1).join('/')), { recursive: true })
    writeFileSync(join(root, file), code)
    return scanImporters(root, dbos)
  }

  it.each([
    ['server/connections/endpoints.ts', "import pg from 'pg'\n"],
    ['routes/x.tsx', "import { Pool } from 'pg'\n"],
    ['server/workflows/list.ts', "import 'pg'\n"],
    ['server/workflows/a.ts', "const pg = require('pg')\n"],
    ['server/workflows/b.ts', "const pg = await import('pg')\n"],
    ['server/workflows/c.ts', "import pg, { type Pool } from 'pg'\n"],
  ])('fails when %s imports pg at run time outside the allowed modules', (file, code) => {
    const found = scanFixture(file, code)
    expect(found.map((v) => v.rule)).toEqual(['database access'])
    expect(found[0]?.detail).toMatch(/"pg"/)
  })

  it.each([
    ['routes/x.tsx', "import type pg from 'pg'\n"],
    ['server/workflows/a.ts', "import type { Pool } from 'pg'\n"],
    ['server/store.ts', "import pg from 'pg'\n"],
    ['server/auth/users.ts', "import pg from 'pg'\n"],
    ['server/audit/log.ts', "import pg from 'pg'\n"],
    ['server/connections/repository.ts', "import pg from 'pg'\n"],
  ])('lets %s import pg as the allowlist and type-only imports permit', (file, code) => {
    expect(scanFixture(file, code)).toEqual([])
  })

  it.each([
    ['server/auth/a.ts', "import pg from 'pg'\nconst pool = new pg.Pool({})\n"],
    ['server/audit/b.ts', "import { Client } from 'pg'\nconst c = new Client({})\n"],
    ['server/connections/repository.ts', "import pg from 'pg'\nnew pg.Client({})\n"],
    ['routes/x.tsx', "import type pg from 'pg'\nnew pg.Client({})\n"],
  ])('fails when %s builds a pg client or pool', (file, code) => {
    const rules = scanFixture(file, code).map((v) => v.rule)
    expect(rules).toContain('database access')
    expect(rules.at(-1)).toBe('database access')
  })

  it('lets store.ts build the store pool', () => {
    expect(scanFixture('server/store.ts', "import pg from 'pg'\nnew pg.Pool({})\n")).toEqual([])
  })

  it('lets a route use the gate', () => {
    const root = mkdtempSync(join(tmpdir(), 'dbos-importers-'))
    const dbos = join(root, 'server', 'dbos')
    mkdirSync(dbos, { recursive: true })
    mkdirSync(join(root, 'routes'), { recursive: true })
    writeFileSync(
      join(root, 'routes', 'ok.tsx'),
      "import { withGatedReadSession } from '../server/dbos/gate'\n",
    )
    expect(scanImporters(root, dbos)).toEqual([])
  })
})

describe('the action modules are the only code that changes a DBOS database, and only through the client', () => {
  const actions = join(import.meta.dirname, '..', 'src', 'server', 'actions')
  const knownActions = new Set([
    'client.ts',
    'audit.ts',
    'cancel.ts',
    'restart.ts',
    'fork.ts',
    'delete.ts',
    'enqueue.ts',
    'send.ts',
    'schedules.ts',
    'scheduleRules.ts',
    'standalone.ts',
    'portable.ts',
    'errors.ts',
    'availability.ts',
    'refusal.ts',
  ])

  function scanAction(source: string, file = 'src/server/actions/cancel.ts') {
    return scanActionSource(file, source, knownActions)
  }

  it('holds for the real action modules', () => {
    expect(scanActionsDirectory(actions)).toEqual([])
  })

  it('refuses node:module and any computed import or require in client.ts, which writes to DBOS', () => {
    const found = scanAction(
      "import { createRequire } from 'node:module'\nconst x = require(p)\n",
      'src/server/actions/client.ts',
    ).map((v) => v.detail)
    expect(found).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"node:module" is not allowed'),
        expect.stringContaining('"<computed import>" is not allowed'),
      ]),
    )
    expect(
      scanAction(
        "import { TimeMatcher } from '@dbos-inc/dbos-sdk/internal/scheduler/crontab'\n",
        'src/server/actions/client.ts',
      ),
    ).toEqual([])
  })

  it('has real modules to scan', () => {
    const sources = readdirSync(actions).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    expect(sources).toEqual(
      expect.arrayContaining([
        'client.ts',
        'audit.ts',
        'cancel.ts',
        'restart.ts',
        'fork.ts',
        'delete.ts',
      ]),
    )
  })

  it.each([
    ['UPDATE dbos.workflow_status SET status = $1'],
    ['DELETE FROM dbos.workflow_status'],
    ['INSERT INTO dbos.queues VALUES (1)'],
    ['TRUNCATE dbos.workflow_status'],
    ['DROP TABLE dbos.workflow_status'],
    ['ALTER TABLE dbos.queues ADD COLUMN x int'],
  ])('refuses a write statement in an action module: %s', (text) => {
    const found = scanAction(`export const text = '${text}'\n`)
    expect(found.map((v) => v.rule)).toContain('statement')
  })

  it('refuses a write statement hidden in a template of the client itself', () => {
    const found = scanAction(
      "export const text = `UPDATE dbos.workflow_status SET status = 'CANCELLED'`\n",
      'src/server/actions/client.ts',
    )
    expect(found.map((v) => v.rule)).toContain('statement')
  })

  it.each(['@dbos-inc/dbos-sdk', 'dbos-sdk-v5-6', 'dbos-sdk-v5-7/internal/client'])(
    'refuses the DBOS SDK %s anywhere but the client',
    (sdk) => {
      const source = `import { DBOSClient } from '${sdk}'\n`
      expect(scanAction(source).map((v) => v.rule)).toEqual(['database write'])
      expect(scanAction(source, 'src/server/actions/client.ts')).toEqual([])
    },
  )

  it('refuses a connection opened or queried outside the audit module', () => {
    const source = "import type pg from 'pg'\nexport const q = (p: pg.Pool) => p.query('x')\n"
    expect(scanAction(source)).not.toEqual([])
    expect(scanAction(source, 'src/server/actions/audit.ts')).toEqual([])
  })

  it('refuses a runtime import of "pg" and the read path of the DBOS directory', () => {
    expect(scanAction("import pg from 'pg'\n").map((v) => v.rule)).toEqual(['database access'])
    expect(scanAction("import { x } from '../dbos/session'\n").map((v) => v.rule)).toEqual([
      'import',
    ])
    expect(scanAction("import { x } from '../dbos/statements'\n").map((v) => v.rule)).toEqual([
      'import',
    ])
    expect(scanAction("import { readCancelScope } from '../dbos/read'\n")).toEqual([])
  })

  it('keeps the client out of the modules the browser and the gate import', () => {
    for (const file of ['audit.ts', 'refusal.ts', 'availability.ts', 'errors.ts', 'portable.ts']) {
      const found = scanAction(
        "import { cancelThroughClient } from './client'\n",
        `src/server/actions/${file}`,
      )
      expect(found.map((v) => v.rule)).toEqual(['database write'])
    }
    expect(scanAction("import { cancelThroughClient } from './client'\n")).toEqual([])
  })

  it('holds audit.ts to one INSERT INTO audit_log with placeholders', () => {
    const insert =
      "import type pg from 'pg'\nexport const q = (p: pg.Pool) => p.query(`INSERT INTO audit_log (actor, outcome) VALUES ($1, $2::text)`)\n"
    expect(scanAction(insert, 'src/server/actions/audit.ts')).toEqual([])
    for (const text of [
      'DELETE FROM dbos.workflow_status',
      'UPDATE audit_log SET outcome = $1',
      'INSERT INTO dbos.queues (name) VALUES ($1)',
      'INSERT INTO audit_log (actor) VALUES (1); DROP TABLE users',
      'SELECT * FROM users',
    ]) {
      const found = scanAction(
        `import type pg from 'pg'\nexport const q = (p: pg.Pool) => p.query('${text}')\n`,
        'src/server/actions/audit.ts',
      )
      expect(
        found.map((v) => v.rule),
        text,
      ).toContain('statement')
    }
  })

  it('lets audit.ts read back only the id of the entry it wrote', () => {
    const returning =
      "import type pg from 'pg'\nexport const q = async (p: pg.Pool) => {\n  const result = await p.query<{ id: string }>(`INSERT INTO audit_log (actor) VALUES ($1) RETURNING id::text AS id`)\n  return result.rows[0]?.id\n}\n"
    expect(scanAction(returning, 'src/server/actions/audit.ts')).toEqual([])
    for (const body of [
      'return result.rows',
      'return result.rows.map((r) => r.id)',
      'return result.rows[1]?.id',
    ]) {
      const source = `import type pg from 'pg'\nexport const q = async (p: pg.Pool) => {\n  const result = await p.query('INSERT INTO audit_log (actor) VALUES ($1)')\n  ${body}\n}\n`
      expect(
        scanAction(source, 'src/server/actions/audit.ts').map((v) => v.rule),
        body,
      ).toEqual(['database access'])
    }
    expect(scanAction(returning, 'src/server/actions/cancel.ts').map((v) => v.rule)).toContain(
      'database access',
    )
  })

  it('refuses a second statement run in audit.ts and any connection opened there', () => {
    const two =
      "import type pg from 'pg'\nexport const a = (p: pg.Pool) => p.query('x')\nexport const b = (p: pg.Pool) => p.query('y')\n"
    expect(scanAction(two, 'src/server/actions/audit.ts').map((v) => v.rule)).toEqual([
      'database access',
    ])
    expect(
      scanAction(
        "import type pg from 'pg'\nexport const c = () => new pg.Pool()\n",
        'src/server/actions/audit.ts',
      ).map((v) => v.rule),
    ).toEqual(['database access'])
  })

  it('refuses a statement built from pieces in an action module', () => {
    for (const source of [
      "export const t = 'UPD' + 'ATE dbos.workflow_status SET status = 1'\n",
      "export const t = 'DEL' + 'ETE FROM dbos.workflow_status'\n",
      'export const t = `UPDATE dbos.workflow_status SET status = ${x}`\n',
      "export const t = ['UPDATE dbos.workflow_status', 'SET status = 1'].join(' ') + ' WHERE id = ' + id\n",
    ]) {
      expect(scanAction(source).length, source).toBeGreaterThan(0)
    }
    expect(
      scanAction("export const t = 'DEL' + 'ETE FROM dbos.workflow_status'\n").map((v) => v.rule),
    ).toContain('statement')
  })

  it('checks each "pg" import on its own, so a type import cannot cover a run time one', () => {
    expect(scanAction("import type pg from 'pg'\n")).toEqual([])
    expect(
      scanAction("import type pg from 'pg'\nimport pg2 from 'pg'\n").map((v) => v.rule),
    ).toEqual(['database access'])
    expect(
      scanAction("import type { Pool } from 'pg'\nconst x = require('pg')\n").length,
    ).toBeGreaterThan(0)
    expect(
      scanAction("import type pg from 'pg'\nconst m = await import('pg')\n").length,
    ).toBeGreaterThan(0)
  })

  it('lets only actions/cancel.ts, restart.ts, fork.ts, delete.ts, enqueue.ts, send.ts, schedules.ts and queues.ts use the write target, and nothing else in the tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'dbos-writetarget-'))
    const dbos = join(root, 'server', 'dbos')
    const actionsDir = join(root, 'server', 'actions')
    const connections = join(root, 'server', 'connections')
    mkdirSync(dbos, { recursive: true })
    mkdirSync(actionsDir, { recursive: true })
    mkdirSync(connections, { recursive: true })
    mkdirSync(join(root, 'routes'), { recursive: true })
    writeFileSync(
      join(connections, 'endpoints.ts'),
      'export async function activeWriteTarget() {}\n',
    )
    writeFileSync(
      join(actionsDir, 'cancel.ts'),
      "import { activeWriteTarget } from '../connections/endpoints'\n",
    )
    writeFileSync(
      join(actionsDir, 'restart.ts'),
      "import { activeWriteTarget } from '../connections/endpoints'\n",
    )
    for (const name of [
      'fork.ts',
      'delete.ts',
      'enqueue.ts',
      'send.ts',
      'schedules.ts',
      'queues.ts',
    ]) {
      writeFileSync(
        join(actionsDir, name),
        "import { activeWriteTarget } from '../connections/endpoints'\n",
      )
    }
    expect(scanImporters(root, dbos)).toEqual([])
    writeFileSync(
      join(actionsDir, 'other.ts'),
      "import { activeWriteTarget } from '../connections/endpoints'\n",
    )
    writeFileSync(join(root, 'routes', 'x.tsx'), 'const t = activeWriteTarget\n')
    expect(
      scanImporters(root, dbos)
        .map((v) => [v.file.split('/').pop(), v.rule])
        .sort(),
    ).toEqual([
      ['other.ts', 'database write'],
      ['x.tsx', 'database write'],
    ])
  })

  it('never reads rows in an action module', () => {
    const found = scanAction('export const r = (x: { rows: number[] }) => x.rows\n')
    expect(found.map((v) => v.rule)).toEqual(['database access'])
  })

  it('fails a directory that holds a bad module', () => {
    const root = mkdtempSync(join(tmpdir(), 'dbos-actions-'))
    writeFileSync(join(root, 'client.ts'), "import { DBOSClient } from '@dbos-inc/dbos-sdk'\n")
    writeFileSync(join(root, 'sneaky.ts'), "export const t = 'DELETE FROM dbos.workflow_status'\n")
    expect(scanActionsDirectory(root).map((v) => [v.file.split('/').pop(), v.rule])).toEqual([
      ['sneaky.ts', 'statement'],
    ])
  })

  it('refuses the SDK and the client anywhere else in the source tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'dbos-importers-'))
    const dbos = join(root, 'server', 'dbos')
    const actionsDir = join(root, 'server', 'actions')
    mkdirSync(dbos, { recursive: true })
    mkdirSync(actionsDir, { recursive: true })
    mkdirSync(join(root, 'routes'), { recursive: true })
    writeFileSync(
      join(actionsDir, 'client.ts'),
      "import { DBOSClient } from '@dbos-inc/dbos-sdk'\n",
    )
    writeFileSync(join(actionsDir, 'cancel.ts'), "import { x } from './client'\n")
    expect(scanImporters(root, dbos)).toEqual([])
    writeFileSync(
      join(root, 'routes', 'a.tsx'),
      "import { DBOSClient } from '@dbos-inc/dbos-sdk'\n",
    )
    writeFileSync(join(root, 'routes', 'b.tsx'), "import { x } from '../server/actions/client'\n")
    writeFileSync(join(root, 'routes', 'c.tsx'), "import { DBOSClient } from 'dbos-sdk-v5-6'\n")
    expect(
      scanImporters(root, dbos)
        .map((v) => [v.file.split('/').pop(), v.rule])
        .sort(),
    ).toEqual([
      ['a.tsx', 'database write'],
      ['b.tsx', 'database write'],
      ['c.tsx', 'database write'],
    ])
  })
})
