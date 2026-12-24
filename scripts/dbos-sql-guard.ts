import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, posix, relative, sep } from 'node:path'

export type Violation = { file: string; rule: string; detail: string }

const queryOnlyIn = 'session.ts'
const pgImportOnlyIn = new Set(['session.ts', 'errors.ts'])
const sessionImportableFrom = new Set(['gate.ts', 'check.ts'])
const statementsImportableFrom = new Set(['check.ts', 'read.ts', 'session.ts'])
const brandMayBeMadeIn = 'statements.ts'
const mayRunStatements = new Set(['check.ts', 'read.ts', 'session.ts'])
export const statementRun = /(\.\s*rows\b|\[\s*['"`]rows['"`]\s*\]|\{[^}]*\brows\b[^}]*\}\s*=)/

const sqlWord =
  /\b(select|from|where|join|insert|update|delete|values|into|set|union|drop|create|alter|truncate)\b/i

const forbiddenSql: [string, RegExp][] = [
  [
    'DDL',
    /\b(create|alter|drop)\s+(or\s+replace\s+)?(temp|temporary|unlogged|global|table|schema|index|unique|view|materialized|function|procedure|trigger|sequence|role|user|extension|type|database|publication|subscription|policy|rule|domain|operator|collation|cast|language|server|foreign|event|tablespace|owned|group|default|statistics|aggregate|access|transform|system)\b/,
  ],
  ['COMMENT ON', /\bcomment\s+on\b/],
  ['CALL or DO', /\b(call\s+[\w"(]|do\s+(\$|language|'))/],
  ['TRUNCATE', /\btruncate\s+\S/],
  ['GRANT or REVOKE', /\b(grant\s+\S+.*\bto\b|revoke\s+\S+.*\bfrom\b)/],
  ['INSERT', /\binsert\s+into\b/],
  ['UPDATE', /\bupdate\s+(only\s+)?[\w".*]+(\s+(as\s+)?\w+)?\s+set\b/],
  ['DELETE', /\bdelete\s+from\b/],
  ['MERGE', /\bmerge\s+into\b/],
  ['COPY', /\bcopy\s+(\(|\S+\s+(from|to)\b)|\bcopy\b.*\bprogram\b/],
  ['SELECT INTO', /\bselect\b.*\binto\b/],
  ['row lock', /\bfor\s+(no\s+key\s+)?(update|share|key\s+share)\b/],
  [
    'maintenance command',
    /\b(vacuum|reindex|cluster\s+\S|refresh\s+materialized|lock\s+table|listen\s+\S|notify\s+\S|discard\s+\S|reset\s+\S|analyze\s+\S)/,
  ],
  ['COMMIT', /\b(commit|prepare\s+transaction)\b/],
  ['writable transaction', /\b(begin|start\s+transaction)\b(?!\s+read\s+only\b)/],
  [
    'SET',
    /\bset\s+(?!local\s+(?:(?:statement_timeout|work_mem)\b|enable_bitmapscan\s*=\s*(?:on|off)\s*$))\S/,
  ],
  ['read write mode', /\bread\s+write\b/],
  [
    'side-effect function',
    /\b(nextval|setval|set_config|pg_notify|txid_current\w*|pg_current_xact_id\w*|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_advisory\w*|pg_switch_wal|pg_create_\w+|pg_drop_\w+|pg_promote|pg_rotate_logfile|pg_sleep\w*|pg_stat_reset\w*|pg_read_\w+|pg_ls_\w+|lo_\w+|dblink\w*)\b/,
  ],
]

const indexName = /\b(idx_\w+|\w+_index|\w+_idx)\b/
const indexCatalog =
  /\b(pg_index|pg_indexes|pg_stat_\w*indexes|pg_get_indexdef|indexrelid)\b|\brelkind\s*(=|in\s*\([^)]*)\s*'i'/
const indexCatalogGlobal = new RegExp(indexCatalog.source, 'g')
const mayReadIndexCatalog = 'statements.ts'

const statementTimeoutInterpolation =
  /^set local (statement_timeout = \$\{[a-z]\w*\}|work_mem = '\$\{[a-z]\w*\}MB')$/i

const callsThatTouchTheDatabase =
  /\.(query|connect|queryStream|copyFrom|copyTo)\s*[<(]|\bnew\s+(pg\.)?(Client|Pool)\b|\bPool\b|\.release\s*\(/

const forgery = [
  /\bas\s+Statement\b/,
  /<Statement>\s*[({\w]/,
  /\bas\s+unknown\s+as\b/,
  /\bstatementBrand\b/,
  /\bas\s+(never|any)\b/,
  /@ts-(expect-error|ignore|nocheck)\b/,
]

const arrayJoinOrConcat = /\[[^[\]]*\]\s*\.\s*(join|concat)\s*\(/g
const literalConcat = /(['"`])(?:(?!\1)[^\\]|\\.)*\1\s*\.\s*concat\s*\(/g

const sqlClauseStart =
  /^(select|from|where|join|left\s+join|inner\s+join|insert|update|delete|with|union|values|and|or|order\s+by|group\s+by|limit|set)\b/i

function joinedStatements(source: string): string[] {
  return [...source.matchAll(arrayJoinOrConcat), ...source.matchAll(literalConcat)]
    .map((found) => found[0])
    .filter((text) =>
      stringLiterals(text).some((literal) =>
        sqlClauseStart.test(literal.text.replace(/\$\{[^}]*\}/g, '').trim()),
      ),
    )
}

function joinedStatementViolations(file: string, source: string): Violation[] {
  return joinedStatements(source).map((text) => ({
    file,
    rule: 'built statement',
    detail: `a string built with .join() or .concat() next to SQL words: "${text.slice(0, 80)}"`,
  }))
}

type Literal = { text: string; quote: string; before: string; after: string }

function stringLiterals(source: string): Literal[] {
  const literals: Literal[] = []
  let i = 0
  let previous = ''
  while (i < source.length) {
    const c = source.charAt(i)
    if (c === '/' && source.charAt(i + 1) === '/') {
      while (i < source.length && source.charAt(i) !== '\n') i += 1
    } else if (c === '/' && source.charAt(i + 1) === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? source.length : end + 2
    } else if (c === "'" || c === '"' || c === '`') {
      let text = ''
      i += 1
      while (i < source.length && source.charAt(i) !== c) {
        if (source.charAt(i) === '\\') {
          text += source.charAt(i + 1)
          i += 2
        } else {
          text += source.charAt(i)
          i += 1
        }
      }
      i += 1
      const rest = source.slice(i).trimStart()
      literals.push({ text, quote: c, before: previous, after: rest.charAt(0) })
      previous = c
    } else {
      if (!/\s/.test(c)) previous = c
      i += 1
    }
  }
  return literals
}

function importSpecifiers(source: string): string[] {
  const found: string[] = []
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g,
    /\brequire\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g,
  ]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      found.push(match[1] as string)
    }
  }
  if (/\bimport\s*\(\s*[^'"`\s)]/.test(source) || /\brequire\s*\(\s*[^'"`\s)]/.test(source)) {
    found.push('<computed import>')
  }
  return found
}

export function scanSource(file: string, source: string, known: ReadonlySet<string>): Violation[] {
  const violations: Violation[] = []
  const name = file.split('/').pop() as string
  for (const specifier of importSpecifiers(source)) {
    if (specifier === 'pg') {
      if (!pgImportOnlyIn.has(name)) {
        violations.push({
          file,
          rule: 'import',
          detail: `"pg" is imported outside ${[...pgImportOnlyIn].join(' and ')}`,
        })
      }
    } else if (specifier.startsWith('node:')) {
      violations.push({
        file,
        rule: 'import',
        detail: `${specifier}: DBOS modules import no Node built-in`,
      })
    } else if (specifier.startsWith('./') && known.has(`${specifier.slice(2)}.ts`)) {
      if (specifier === './session' && !sessionImportableFrom.has(name)) {
        violations.push({
          file,
          rule: 'import',
          detail: `only ${[...sessionImportableFrom].join(' and ')} may import ./session`,
        })
      }
      if (specifier === './statements' && !statementsImportableFrom.has(name)) {
        violations.push({
          file,
          rule: 'import',
          detail: `only ${[...statementsImportableFrom].join(' and ')} may import ./statements`,
        })
      }
    } else {
      violations.push({
        file,
        rule: 'import',
        detail: `"${specifier}" is not another module of the DBOS directory or "pg"`,
      })
    }
  }
  if (name !== queryOnlyIn && callsThatTouchTheDatabase.test(source)) {
    violations.push({
      file,
      rule: 'database access',
      detail: `only ${queryOnlyIn} may open or query a connection`,
    })
  }
  if (!mayRunStatements.has(name) && statementRun.test(source)) {
    violations.push({
      file,
      rule: 'database access',
      detail: `only ${[...mayRunStatements].join(', ')} may run a statement; the read module is the one for reads`,
    })
  }
  for (const pattern of forgery) {
    if (name !== brandMayBeMadeIn && pattern.test(source)) {
      violations.push({
        file,
        rule: 'forged statement',
        detail: `${pattern} forges a Statement; only ${brandMayBeMadeIn} makes them`,
      })
    }
  }
  violations.push(...joinedStatementViolations(file, source))
  let indexCatalogStatements = 0
  for (const literal of stringLiterals(source)) {
    const text = literal.text.replace(/\s+/g, ' ').toLowerCase()
    for (const [label, pattern] of forbiddenSql) {
      if (pattern.test(text)) {
        violations.push({
          file,
          rule: 'statement',
          detail: `${label} in the text "${literal.text.slice(0, 80)}"`,
        })
      }
    }
    if (indexName.test(text.replace(indexCatalogGlobal, ''))) {
      violations.push({
        file,
        rule: 'index name',
        detail: `a statement or string names an index; index detection works by columns only: "${literal.text.slice(0, 80)}"`,
      })
    }
    if (name === mayReadIndexCatalog && indexCatalog.test(text)) {
      indexCatalogStatements += 1
    }
    if (name !== mayReadIndexCatalog && indexCatalog.test(text)) {
      violations.push({
        file,
        rule: 'index catalog',
        detail: `the index catalog is read only in ${mayReadIndexCatalog}: "${literal.text.slice(0, 80)}"`,
      })
    }
    if (sqlWord.test(text.replace(/\$\{[^}]*\}/g, ''))) {
      if (
        name !== brandMayBeMadeIn &&
        literal.quote === '`' &&
        text.includes('${') &&
        !statementTimeoutInterpolation.test(text.trim())
      ) {
        violations.push({
          file,
          rule: 'built statement',
          detail: `a template with a value next to SQL words: "${literal.text.slice(0, 80)}"`,
        })
      }
      if (literal.before === '+' || literal.after === '+') {
        violations.push({
          file,
          rule: 'built statement',
          detail: `a string joined with + next to SQL words: "${literal.text.slice(0, 80)}"`,
        })
      }
    }
  }
  if (indexCatalogStatements > 1) {
    violations.push({
      file,
      rule: 'index catalog',
      detail: `${mayReadIndexCatalog} holds ${indexCatalogStatements} statements that read the index catalog; exactly one (workflowIndexes) may`,
    })
  }
  return violations
}

export function scanDirectory(dir: string): Violation[] {
  const files = readdirSync(dir, { withFileTypes: true })
  const subdirectories = files.filter((f) => f.isDirectory())
  const sources = files.filter(
    (f) => f.isFile() && f.name.endsWith('.ts') && !f.name.endsWith('.test.ts'),
  )
  const known = new Set(sources.map((f) => f.name))
  const violations: Violation[] = subdirectories.map((d) => ({
    file: join(dir, d.name),
    rule: 'layout',
    detail: 'the DBOS directory has no subdirectories, so its imports stay closed',
  }))
  for (const source of sources) {
    const path = join(dir, source.name)
    violations.push(...scanSource(path, readFileSync(path, 'utf8'), known))
  }
  return violations
}

const mayUseWriteTarget = new Set([
  'cancel.ts',
  'restart.ts',
  'fork.ts',
  'delete.ts',
  'enqueue.ts',
  'send.ts',
  'schedules.ts',
  'queues.ts',
  'bulk.ts',
])
const restrictedOutside = /(^|\/)dbos\/(session|statements)$/

function isRestrictedImport(specifier: string): boolean {
  const normalized = posix.normalize(specifier).replace(/\.(m|c)?(ts|js)x?$/, '')
  return restrictedOutside.test(normalized)
}
const clientModule = /(^|\/)actions\/client(\.ts)?$/
const sdkPackage = /^(@dbos-inc\/|dbos-sdk-)/
const mayImportPgAtRunTime = [
  'server/store.ts',
  'server/auth/',
  'server/audit/',
  'server/connections/repository.ts',
]
const buildsPgConnection = /\bnew\s+(pg\.)?(Client|Pool)\b/
const mayBuildPgConnections = new Set(['server/store.ts'])

function sourceFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') found.push(...sourceFiles(path))
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      found.push(path)
    }
  }
  return found
}

export function scanImporters(srcDir: string, dbosDir: string): Violation[] {
  const violations: Violation[] = []
  const actionsDir = join(dirname(dbosDir), 'actions')
  for (const file of sourceFiles(srcDir)) {
    if (file.startsWith(`${dbosDir}/`)) continue
    const text = readFileSync(file, 'utf8')
    const relativePath = relative(srcDir, file).split(sep).join('/')
    if (
      !mayImportPgAtRunTime.some((allowed) => relativePath.startsWith(allowed)) &&
      [...text.matchAll(pgStatements)].some((found) => found[1] === undefined)
    ) {
      violations.push({
        file,
        rule: 'database access',
        detail:
          '"pg" is imported at run time outside store.ts, auth, audit and connections/repository.ts; import it for types only, or add the module to the allowlist with a reason',
      })
    }
    if (!mayBuildPgConnections.has(relativePath) && buildsPgConnection.test(text)) {
      violations.push({
        file,
        rule: 'database access',
        detail: 'only store.ts and dbos/session.ts build a pg client or pool',
      })
    }
    if (
      /\bactiveWriteTarget\b/.test(text) &&
      !(dirname(file) === actionsDir && mayUseWriteTarget.has(file.split('/').pop() as string)) &&
      !file.endsWith('connections/endpoints.ts')
    ) {
      violations.push({
        file,
        rule: 'database write',
        detail:
          'activeWriteTarget hands out the write URL; only actions/cancel.ts, actions/restart.ts, actions/fork.ts, actions/delete.ts, actions/enqueue.ts, actions/send.ts, actions/schedules.ts, actions/queues.ts and actions/bulk.ts may use it',
      })
    }
    for (const specifier of importSpecifiers(text)) {
      if (isRestrictedImport(specifier)) {
        violations.push({
          file,
          rule: 'database access',
          detail: `"${specifier}" opens a DBOS connection outside the gate; use withGatedReadSession from dbos/gate`,
        })
      }
      if (sdkPackage.test(specifier) && file !== join(actionsDir, 'client.ts')) {
        violations.push({
          file,
          rule: 'database write',
          detail: `"${specifier}" is imported outside actions/client.ts, the one place that writes to a DBOS database`,
        })
      }
      if (clientModule.test(specifier) && !file.startsWith(`${actionsDir}/`)) {
        violations.push({
          file,
          rule: 'database write',
          detail: `"${specifier}" is the DBOS client; only the action modules may import it`,
        })
      }
    }
  }
  return violations
}

const clientFile = 'client.ts'
const pureFiles = new Set(['audit.ts', 'refusal.ts', 'availability.ts', 'errors.ts', 'portable.ts'])
const dbosImportsAllowed = new Set(['../dbos/read', '../dbos/errors'])
function importAllowedInActions(specifier: string, known: ReadonlySet<string>): boolean {
  if (specifier === 'node:crypto') {
    return true
  }
  if (specifier.startsWith('./')) {
    return known.has(`${specifier.slice(2)}.ts`)
  }
  if (specifier.startsWith('../dbos/')) {
    return dbosImportsAllowed.has(specifier)
  }
  return specifier.startsWith('../') && !specifier.includes('/dbos/')
}

const opensAConnection =
  /\.(connect|queryStream|copyFrom|copyTo)\s*[<(]|\bnew\s+(pg\.)?(Client|Pool)\b/
const pgStatements =
  /\bimport\s+(type\s+)?[^;'"]*?\bfrom\s*['"]pg['"]|\bimport\s*['"]pg['"]|\brequire\s*\(\s*['"]pg['"]\s*\)|\bimport\s*\(\s*['"]pg['"]\s*\)/g
const auditInsert =
  /^insert into audit_log \([a-z_, ]+\) values \((\$\d+(::[a-z[\]]+)?(, )?)+\)( returning id::text as id)?$/
const auditIdRead = /\bresult\.rows\[0\]\?\.id\b/g
const auditFile = 'audit.ts'

function literalViolations(file: string, name: string, source: string): Violation[] {
  const violations: Violation[] = []
  const joined = source.replace(/(['"`])\s*\+\s*\1/g, '')
  for (const literal of stringLiterals(joined)) {
    const text = literal.text.replace(/\s+/g, ' ').trim().toLowerCase()
    if (name === auditFile) {
      if (sqlWord.test(text.replace(/\$\{[^}]*\}/g, '')) && !auditInsert.test(text)) {
        violations.push({
          file,
          rule: 'statement',
          detail: `${auditFile} may hold only an INSERT INTO audit_log with placeholders, found "${literal.text.slice(0, 80)}"`,
        })
      }
      if (auditInsert.test(text)) {
        continue
      }
    }
    for (const [label, pattern] of forbiddenSql) {
      if (pattern.test(text)) {
        violations.push({
          file,
          rule: 'statement',
          detail: `${label} in the text "${literal.text.slice(0, 80)}": actions change a DBOS database only through the client`,
        })
      }
    }
  }
  for (const literal of stringLiterals(source)) {
    const text = literal.text.replace(/\s+/g, ' ').toLowerCase()
    if (!sqlWord.test(text.replace(/\$\{[^}]*\}/g, ''))) {
      continue
    }
    if (literal.quote === '`' && text.includes('${')) {
      violations.push({
        file,
        rule: 'built statement',
        detail: `a template with a value next to SQL words: "${literal.text.slice(0, 80)}"`,
      })
    }
    if (literal.before === '+' || literal.after === '+') {
      violations.push({
        file,
        rule: 'built statement',
        detail: `a string joined with + next to SQL words: "${literal.text.slice(0, 80)}"`,
      })
    }
  }
  return violations
}

export function scanActionSource(
  file: string,
  source: string,
  known: ReadonlySet<string>,
): Violation[] {
  const violations: Violation[] = []
  const name = file.split('/').pop() as string
  for (const specifier of importSpecifiers(source)) {
    if (specifier === 'pg') {
      continue
    }
    if (sdkPackage.test(specifier)) {
      if (name !== clientFile) {
        violations.push({
          file,
          rule: 'database write',
          detail: `"${specifier}" is imported outside ${clientFile}, the one place that writes to a DBOS database`,
        })
      }
    } else if (specifier === './client' && (pureFiles.has(name) || name === clientFile)) {
      violations.push({
        file,
        rule: 'database write',
        detail: `${name} must not import the DBOS client`,
      })
    } else if (!importAllowedInActions(specifier, known)) {
      violations.push({
        file,
        rule: 'import',
        detail: `"${specifier}" is not allowed in the action modules (the DBOS session and statements are the read path)`,
      })
    }
  }
  for (const found of source.matchAll(pgStatements)) {
    if (found[1] === undefined) {
      violations.push({
        file,
        rule: 'database access',
        detail: `"${found[0].slice(0, 60)}" imports "pg" at run time; the action modules import it for types only`,
      })
    }
  }
  if (opensAConnection.test(source)) {
    violations.push({
      file,
      rule: 'database access',
      detail:
        'the action modules never open a connection; audit.ts uses the store pool it is given',
    })
  }
  const queries = source.match(/\.query\s*[<(]/g)?.length ?? 0
  if (queries > (name === auditFile ? 1 : 0)) {
    violations.push({
      file,
      rule: 'database access',
      detail: `only ${auditFile} runs a statement, once, and only against the app store`,
    })
  }
  const readsRows = name === auditFile ? source.replace(auditIdRead, '') : source
  if (statementRun.test(readsRows)) {
    violations.push({
      file,
      rule: 'database access',
      detail: 'the action modules never read rows; the read module is the one for reads',
    })
  }
  violations.push(...literalViolations(file, name, source))
  violations.push(...joinedStatementViolations(file, source))
  return violations
}

export function scanActionsDirectory(dir: string): Violation[] {
  const files = readdirSync(dir, { withFileTypes: true })
  const sources = files.filter(
    (f) => f.isFile() && f.name.endsWith('.ts') && !f.name.endsWith('.test.ts'),
  )
  const known = new Set(sources.map((f) => f.name))
  const violations: Violation[] = files
    .filter((f) => f.isDirectory())
    .map((d) => ({
      file: join(dir, d.name),
      rule: 'layout',
      detail: 'the actions directory has no subdirectories, so its imports stay closed',
    }))
  for (const source of sources) {
    const path = join(dir, source.name)
    violations.push(...scanActionSource(path, readFileSync(path, 'utf8'), known))
  }
  return violations
}
