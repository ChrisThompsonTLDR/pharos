import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const oldName = /dbos[-_ ]?ui(?![a-z])/i

const historic = ['docs/spec14/', 'scripts/no-old-names.test.ts']

// Each entry is a place that must keep the old name, and only in this exact form.
const kept: { files: RegExp; text: RegExp }[] = [
  { files: /./, text: /\borum\/dbos-ui\b/g },
  { files: /./, text: /\bbuild-a-dbos-ui\.md\b/g },
  {
    files: /^(src\/server\/store\.ts|tests\/store\/.*\.test\.ts)$/,
    text: /\bdbos_ui_migrations\b/g,
  },
  {
    files: /^migrations\/1795260000000_audit-log-ledger\.sql$/,
    text: /hashtext\('dbos-ui audit_log chain'\)/g,
  },
  { files: /^src\/server\/legacyEnv(\.test)?\.ts$/, text: /DBOS_UI_|Upgrading from dbos-ui/g },
  { files: /^scripts\/verify-upgrade\.sh$/, text: /DBOS_UI_/g },
  { files: /^docs\/operations\.md$/, text: /^## Upgrading from dbos-ui\n[\s\S]*?(?=^## )/gm },
  { files: /^tests\/store\/docs-grants\.test\.ts$/, text: /'dbosui_ws_'/g },
]

function oldNameIn(file: string, text: string): string | undefined {
  const rest = kept
    .filter(({ files }) => files.test(file))
    .reduce((left, { text: allowed }) => left.replace(allowed, ''), `${file}\n${text}`)
  return oldName.exec(rest)?.[0]
}

describe('the name before Pharos', () => {
  it('is in no tracked file outside the places that must keep it', () => {
    const offenders = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
      .split('\0')
      .filter((file) => file !== '' && !historic.some((entry) => file.startsWith(entry)))
      .flatMap((file) => {
        const found = oldNameIn(file, readFileSync(join(root, file), 'utf8'))
        return found === undefined ? [] : [`${file}: ${found}`]
      })
    expect(offenders).toEqual([])
  })

  it.each([
    ['compose.example.yaml', 'name: dbos-ui'],
    ['compose.example.yaml', 'POSTGRES_USER: dbosui'],
    ['docs/nginx.example.conf', 'upstream dbos_ui {'],
    ['docs/index-recipes.md', 'CREATE INDEX dbosui_ws_name_created'],
    ['src/server/config.ts', "'DBOS_UI_STORE_URL'"],
    ['src/server/auth/gate.ts', '__Host-dbos-ui-session'],
    ['README.md', 'Welcome to DBOS UI'],
    [
      'docs/operations.md',
      '## Backups\n\npg_dump -U dbosui\n\n## Upgrading from dbos-ui\n\n## End',
    ],
    ['migrations/1_new.sql', "hashtext('dbos-ui audit_log chain')"],
  ])('is found in %s: %s', (file, text) => {
    expect(oldNameIn(file, text)).toBeDefined()
  })
})
