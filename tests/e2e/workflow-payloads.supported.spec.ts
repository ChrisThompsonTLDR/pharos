import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `wfp_${tag}`
const connectionName = `workflow-payloads-${tag}`
const pane = '[data-pane="selected"]'
const inlineLimit = 262_144

const markerPickle =
  'gASVOwAAAAAAAACMBXBvc2l4lIwGc3lzdGVtlJOUjCB0b3VjaCAvdG1wL2Rib3MtdWktcGlja2xlLW1hcmtlcpSFlFKULg=='
const markup = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>'

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)
const idOf = (key: string) => `pay-${tag}-${key}`

type Seed = {
  key: string
  status?: string
  serialization: string | null
  input?: string
  output?: string
  error?: string
  inlineInput?: string
  inlineOutput?: string
}

const superjson = (value: unknown) =>
  JSON.stringify({ json: value, __dbos_serializer: 'superjson' })

const seeds: Seed[] = [
  {
    key: 'portable',
    serialization: 'portable_json',
    input: '{"positionalArgs":[{"order":8,"big":12345678901234567890}],"namedArgs":{}}',
    output: JSON.stringify({ ok: true }),
  },
  {
    key: 'legacy',
    serialization: 'js_superjson',
    inlineInput: superjson(['legacy-input']),
    inlineOutput: superjson('legacy-output'),
  },
  {
    key: 'running',
    status: 'PENDING',
    serialization: 'js_superjson',
    input: superjson(['still running']),
  },
  {
    key: 'yaml',
    serialization: 'yaml_v2',
    input: 'secret-looking: input',
    output: 'secret-looking: output',
  },
  { key: 'untagged', serialization: null, input: '[1,2]', output: '3' },
  { key: 'marker', serialization: 'py_pickle', input: markerPickle, output: markerPickle },
  {
    key: 'markup',
    serialization: 'portable_json',
    input: JSON.stringify({ m: markup }),
    output: JSON.stringify({ s: markup }),
  },
  {
    key: 'markup-failed',
    status: 'ERROR',
    serialization: 'portable_json',
    input: JSON.stringify({ ok: 1 }),
    error: JSON.stringify({ name: 'Boom', message: markup }),
  },
  {
    key: 'deep',
    serialization: 'portable_json',
    input: `${'['.repeat(100_000)}${']'.repeat(100_000)}`,
    output: JSON.stringify({ after: 'the deep input' }),
  },
  {
    key: 'bigrunning',
    status: 'PENDING',
    serialization: 'portable_json',
    input: `"${'q'.repeat(300_000)}"`,
  },
  {
    key: 'edge',
    serialization: 'portable_json',
    input: `"${'x'.repeat(inlineLimit - 2)}"`,
    output: `"${'x'.repeat(inlineLimit - 1)}"`,
  },
]

async function insertSeeds(startedAt: number) {
  await withClient(adminFor(clone), async (c) => {
    for (const seed of seeds) {
      const id = idOf(seed.key)
      const createdAt = startedAt - 5_000
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, application_version, application_name, executor_id,
            created_at, updated_at, started_at_epoch_ms, completed_at, serialization, inputs, output)
         values ($1, $2, $3, 'pay-v1', 'pay-app', 'exec-pay', $4, $4, $4, $5, $6, $7, $8)`,
        [
          id,
          seed.status ?? 'SUCCESS',
          `payload.${seed.key}`,
          createdAt,
          seed.status === 'PENDING' ? null : createdAt + 100,
          seed.serialization,
          seed.inlineInput ?? null,
          seed.inlineOutput ?? null,
        ],
      )
      if (seed.input !== undefined) {
        await c.query('insert into dbos.workflow_input (workflow_uuid, inputs) values ($1, $2)', [
          id,
          seed.input,
        ])
      }
      if (seed.output !== undefined || seed.error !== undefined) {
        await c.query(
          'insert into dbos.workflow_output (workflow_uuid, output, error) values ($1, $2, $3)',
          [id, seed.output ?? null, seed.error ?? null],
        )
      }
    }
  })
}

type Stored = {
  id: string
  serialization: string | null
  input: string | null
  inputBytes: number | null
  output: string | null
  outputBytes: number | null
}

async function stored(id: string): Promise<Stored> {
  return withClient(adminFor(clone), async (c) => {
    const result = await c.query<{
      serialization: string | null
      input: string | null
      input_bytes: number | null
      output: string | null
      output_bytes: number | null
    }>(
      `select w.serialization,
              coalesce(wi.inputs, w.inputs) as input,
              octet_length(coalesce(wi.inputs, w.inputs)) as input_bytes,
              coalesce(wo.output, w.output) as output,
              octet_length(coalesce(wo.output, w.output)) as output_bytes
         from dbos.workflow_status w
         left join dbos.workflow_input wi on wi.workflow_uuid = w.workflow_uuid
         left join dbos.workflow_output wo on wo.workflow_uuid = w.workflow_uuid
        where w.workflow_uuid = $1`,
      [id],
    )
    const row = result.rows[0]
    if (row === undefined) throw new Error(`no workflow ${id} in the clone`)
    return {
      id,
      serialization: row.serialization,
      input: row.input,
      inputBytes: row.input_bytes,
      output: row.output,
      outputBytes: row.output_bytes,
    }
  })
}

async function fixtureWorkflow(name: string, app: string, status: string): Promise<string> {
  const found = await withClient(adminFor(clone), async (c) => {
    const result = await c.query<{ workflow_uuid: string }>(
      `select workflow_uuid from dbos.workflow_status
        where name = $1 and application_name = $2 and status = $3
        order by created_at limit 1`,
      [name, app, status],
    )
    return result.rows[0]?.workflow_uuid
  })
  if (found === undefined) throw new Error(`the fixture has no ${status} ${name} of ${app}`)
  return found
}

function sizeWords(bytes: number): string {
  if (bytes < 1_024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`
  const kibibytes = Math.round(bytes / 1_024)
  if (kibibytes < 1_024) return `${kibibytes} KiB`
  return `${(bytes / 1_048_576).toFixed(1)} MiB`
}

async function signIn(page: Page) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(stack.uiAdmin.username)
  await page.getByLabel('Password').fill(stack.uiAdmin.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Connection')).toBeVisible()
}

async function open(page: Page, id: string) {
  await page.goto(`/workflows?workflow=${id}`)
  if (new URL(page.url()).pathname.startsWith('/login')) {
    await signIn(page)
    await page.goto(`/workflows?workflow=${id}`)
  }
  await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(id)
  await page.getByRole('tab', { name: 'Input / Output' }).click()
  await expect(page.locator(`${pane} [data-slot="payloads"]`)).toBeVisible()
}

const side = (page: Page, which: 'input' | 'output' | 'error') =>
  page.locator(`${pane} [data-payload="${which}"]`)

test.beforeAll(async () => {
  const id = test.info().project.name.replace(/^ui-supported-/, '')
  const found = stack.fixtures.find((f) => f.id === id)
  if (found === undefined) throw new Error(`the stack has no fixture ${id}`)
  fixture = found
  await withClient(stack.adminUrl, (c) =>
    c.query(`create database "${clone}" template "${fixture.frozenDatabase}"`),
  )
  await insertSeeds(Date.now())
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  admin = await signInApi(uiBase, stack.uiAdmin)
  const saved = await api(admin, 'POST', '/api/connections', {
    name: connectionName,
    readUrl: urlWithDatabase(fixture.frozenReadOnlyUrl, clone),
    writeUrl: urlWithDatabase(fixture.frozenWriteUrl, clone),
  })
  if (saved.status !== 201) throw new Error(`the connection was not saved: ${saved.text}`)
  connectionId = String(saved.json.id)
  const active = await api(admin, 'PUT', '/api/active-connection', { id: connectionId })
  if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)
})

test.afterAll(async () => {
  if (connectionId !== '') await api(admin, 'DELETE', `/api/connections/${connectionId}`)
  await withClient(stack.adminUrl, (c) =>
    c.query(`drop database if exists "${clone}" with (force)`),
  )
})

test.use({ viewport: { width: 1440, height: 900 } })

test.describe('the input and output tab', () => {
  test('shows the input and output a TypeScript application wrote as formatted JSON', async ({
    page,
  }) => {
    const id = await fixtureWorkflow('process_order', fixture.typescriptApp.name, 'SUCCESS')
    const row = await stored(id)
    expect(row.serialization).toBe('js_superjson')
    await open(page, id)
    for (const [which, text, bytes] of [
      ['input', row.input, row.inputBytes],
      ['output', row.output, row.outputBytes],
    ] as const) {
      const part = side(page, which)
      await expect(part.locator('[data-payload-text]')).toBeVisible()
      const shown = (await part.locator('[data-payload-text]').textContent()) ?? ''
      expect(shown).toContain('\n  ')
      expect(JSON.parse(shown)).toEqual(JSON.parse(text ?? 'null').json)
      await expect(part.locator('[data-payload-size]')).toHaveText(sizeWords(bytes ?? 0))
    }
    await expect(side(page, 'output')).toContainText('shipped-')
  })

  test('shows superjson type information apart from the value for a rich payload', async ({
    page,
  }) => {
    const id = await fixtureWorkflow('rich_payload', fixture.typescriptApp.name, 'SUCCESS')
    const row = await stored(id)
    await open(page, id)
    const part = side(page, 'output')
    const shown = (await part.locator('[data-payload-text]').textContent()) ?? ''
    expect(JSON.parse(shown)).toEqual(JSON.parse(row.output ?? 'null').json)
    await expect(part.locator('details')).toContainText('Type information')
    expect(shown).not.toContain('__dbos_serializer')
  })

  test('shows a portable JSON payload whole, keeping a number too large for a double exactly', async ({
    page,
  }) => {
    await open(page, idOf('portable'))
    const input = side(page, 'input')
    await expect(input.locator('[data-payload-text]')).toContainText('"positionalArgs"')
    await expect(input.locator('[data-payload-text]')).toContainText('12345678901234567890')
    await expect(side(page, 'output').locator('[data-payload-text]')).toContainText('"ok": true')
  })

  test('reads a payload that only the status table holds', async ({ page }) => {
    await open(page, idOf('legacy'))
    await expect(side(page, 'input').locator('[data-payload-text]')).toContainText('legacy-input')
    await expect(side(page, 'output').locator('[data-payload-text]')).toContainText('legacy-output')
  })

  test('loads a payload over 256 KiB only when asked, and the request is made after the click', async ({
    page,
  }) => {
    const id = await fixtureWorkflow('large_payload', fixture.typescriptApp.name, 'SUCCESS')
    const row = await stored(id)
    expect(row.inputBytes ?? 0).toBeGreaterThan(inlineLimit)
    expect(row.outputBytes ?? 0).toBeGreaterThan(inlineLimit)

    let clicked = false
    const loads: { afterClick: boolean; url: string }[] = []
    const payloadReplies: number[] = []
    page.on('response', async (response) => {
      if (response.url().includes('/api/workflow-payloads?')) {
        payloadReplies.push((await response.body()).length)
      }
    })
    await page.route('**/api/workflow-payload-load?*', async (route) => {
      loads.push({ afterClick: clicked, url: route.request().url() })
      await route.continue()
    })

    await open(page, id)
    const input = side(page, 'input')
    await expect(input).toContainText(sizeWords(row.inputBytes ?? 0))
    await expect(input).toContainText('256 KiB')
    await expect(input.locator('[data-payload-text]')).toHaveCount(0)
    await expect(side(page, 'output').locator('[data-payload-text]')).toHaveCount(0)
    const load = input.locator('[data-payload-load]')
    await expect(load).toBeVisible()
    expect(payloadReplies.length).toBeGreaterThan(0)
    expect(Math.max(...payloadReplies)).toBeLessThan(5_000)
    await page.waitForTimeout(1_000)
    expect(loads).toHaveLength(0)

    clicked = true
    await load.click()
    await expect(input.locator('[data-payload-text]')).toBeVisible()
    const shown = (await input.locator('[data-payload-text]').textContent()) ?? ''
    expect(shown.length).toBeGreaterThan(inlineLimit)
    expect(JSON.parse(shown)).toEqual(JSON.parse(row.input ?? 'null').json)
    expect(loads).toHaveLength(1)
    expect(loads[0]?.afterClick).toBe(true)
    expect(loads[0]?.url).toContain('part=input')
    await expect(side(page, 'output').locator('[data-payload-text]')).toHaveCount(0)
    await expect(side(page, 'output').locator('[data-payload-load]')).toBeVisible()
  })

  test('loads a payload of exactly 256 KiB inline, and asks for one byte more', async ({
    page,
  }) => {
    await open(page, idOf('edge'))
    await expect(side(page, 'input').locator('[data-payload-text]')).toBeVisible()
    await expect(side(page, 'output').locator('[data-payload-load]')).toBeVisible()
    await expect(side(page, 'output').locator('[data-payload-text]')).toHaveCount(0)
  })

  test('shows a pickle a Python application wrote as pickled, not decoded, with its size', async ({
    page,
  }) => {
    for (const name of ['pickled_payload', 'large_payload']) {
      const id = await fixtureWorkflow(name, fixture.pythonApp.name, 'SUCCESS')
      const row = await stored(id)
      expect(row.serialization).toBe('py_pickle')
      await open(page, id)
      for (const [which, text, bytes] of [
        ['input', row.input, row.inputBytes],
        ['output', row.output, row.outputBytes],
      ] as const) {
        const part = side(page, which)
        await expect(part).toContainText('pickled, not decoded')
        await expect(part.locator('[data-payload-size]')).toHaveText(sizeWords(bytes ?? 0))
        await expect(part.locator('[data-payload-text]')).toHaveCount(0)
        await expect(part.locator('[data-payload-load]')).toHaveCount(0)
        expect(await page.content()).not.toContain((text ?? '').slice(0, 40))
      }
    }
  })

  test('shows a pickle built to write a file as pickled, not decoded, and requests no body', async ({
    page,
  }) => {
    const loads: string[] = []
    await page.route('**/api/workflow-payload-load?*', async (route) => {
      loads.push(route.request().url())
      await route.continue()
    })
    await open(page, idOf('marker'))
    for (const which of ['input', 'output'] as const) {
      await expect(side(page, which)).toContainText('pickled, not decoded')
      await expect(side(page, which).locator('[data-payload-size]')).toHaveText(
        sizeWords(markerPickle.length),
      )
    }
    expect(await page.content()).not.toContain(markerPickle)
    expect(loads).toHaveLength(0)
  })

  test('shows the format name and size of an unknown format and none of its content', async ({
    page,
  }) => {
    await open(page, idOf('yaml'))
    for (const [which, text] of [
      ['input', 'secret-looking: input'],
      ['output', 'secret-looking: output'],
    ] as const) {
      const part = side(page, which)
      await expect(part.locator('[data-payload-format]')).toHaveText('yaml_v2')
      await expect(part.locator('[data-payload-size]')).toHaveText(sizeWords(text.length))
      await expect(part.locator('[data-payload-text]')).toHaveCount(0)
    }
    expect(await page.content()).not.toContain('secret-looking')

    await page.goto(`/workflows?workflow=${idOf('untagged')}`)
    await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(idOf('untagged'))
    await page.getByRole('tab', { name: 'Input / Output' }).click()
    await expect(side(page, 'input').locator('[data-payload-format]')).toHaveText('not recorded')
    await expect(side(page, 'input').locator('[data-payload-text]')).toHaveCount(0)
  })

  test('says a workflow that has not finished has no output yet', async ({ page }) => {
    await open(page, idOf('running'))
    await expect(side(page, 'input').locator('[data-payload-text]')).toContainText('still running')
    await expect(side(page, 'output')).toContainText('No output yet')
    await expect(side(page, 'error')).toHaveCount(0)
  })

  test('shows a real workflow that is still waiting as having no output yet', async ({ page }) => {
    const id = await fixtureWorkflow('waits_for_message', fixture.typescriptApp.name, 'PENDING')
    await open(page, id)
    await expect(side(page, 'output')).toContainText('No output yet')
  })

  test('shows the error of a failed workflow from its failed state', async ({ page }) => {
    const typescript = await fixtureWorkflow('fails_at_step', fixture.typescriptApp.name, 'ERROR')
    await open(page, typescript)
    await expect(side(page, 'error')).toContainText('payment declined for order 7')
    await expect(side(page, 'output')).toContainText('No output: the workflow failed')

    const python = await fixtureWorkflow('fails_at_step', fixture.pythonApp.name, 'ERROR')
    await page.goto(`/workflows?workflow=${python}`)
    await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(python)
    await page.getByRole('tab', { name: 'Input / Output' }).click()
    await expect(side(page, 'error')).toContainText('pickled, not decoded')
  })

  test('renders payload and error text as text, so markup in it never runs', async ({ page }) => {
    await open(page, idOf('markup'))
    await expect(side(page, 'input').locator('[data-payload-text]')).toContainText(
      '<img src=x onerror=',
    )
    await expect(side(page, 'output').locator('[data-payload-text]')).toContainText('<script>')
    await expect(page.locator('[data-payload] img, [data-payload] script')).toHaveCount(0)
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBe(
      undefined,
    )

    await page.goto(`/workflows?workflow=${idOf('markup-failed')}`)
    await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(idOf('markup-failed'))
    await page.getByRole('tab', { name: 'Input / Output' }).click()
    await expect(side(page, 'error')).toContainText('<img src=x onerror=')
    await expect(page.locator(`${pane} img, ${pane} script`)).toHaveCount(0)
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBe(
      undefined,
    )
  })

  test('survives a small payload nested 100,000 levels deep, shows it as stored with a notice, and keeps the screen working', async ({
    page,
  }) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await open(page, idOf('deep'))
    const input = side(page, 'input')
    await expect(input.locator('[data-payload-kind="unformatted"]')).toContainText(
      'nested too deeply to format',
    )
    await expect(input.locator('[data-payload-text]')).toBeVisible()
    await expect(side(page, 'output').locator('[data-payload-text]')).toContainText(
      'the deep input',
    )
    await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(idOf('deep'))
    await expect(page.locator('[aria-label="Workflows, newest first"]')).toBeVisible()
    expect(errors).toEqual([])
  })

  test('has one error message element per place on a failed workflow', async ({ page }) => {
    const id = await fixtureWorkflow('fails_at_step', fixture.typescriptApp.name, 'ERROR')
    await open(page, id)
    await expect(page.locator(`${pane} [data-error-message]`)).toHaveCount(1)
    await expect(page.locator(`${pane} [data-payload-error-message]`)).toHaveCount(1)
  })

  test('keeps a loaded payload when the workflow changes status, and refreshes in the background', async ({
    page,
  }) => {
    const reads: { background: boolean }[] = []
    await page.route('**/api/workflow-payloads?*', async (route) => {
      reads.push({ background: route.request().headers()['x-background-poll'] === '1' })
      await route.continue()
    })
    await open(page, idOf('bigrunning'))
    const input = side(page, 'input')
    await input.locator('[data-payload-load]').click()
    await expect(input.locator('[data-payload-text]')).toContainText('qqqq')
    expect(reads).toHaveLength(1)
    expect(reads[0]?.background).toBe(false)

    await withClient(adminFor(clone), (c) =>
      c.query(
        "update dbos.workflow_status set status = 'SUCCESS', completed_at = created_at + 500 where workflow_uuid = $1",
        [idOf('bigrunning')],
      ),
    )
    await expect.poll(() => reads.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2)
    expect(reads[1]?.background).toBe(true)
    await expect(page.locator(`${pane} [data-status]`).first()).toHaveText(/SUCCESS/)
    await expect(page.locator(`${pane} [data-slot="actions"]`)).toHaveCount(1)
    await expect(page.locator(`${pane} [role="tablist"]`)).toHaveCount(1)
    await expect(input.locator('[data-payload-text]')).toContainText('qqqq')
    await expect(input.locator('[data-payload-load]')).toHaveCount(0)
  })

  test('can be chosen with the keyboard, and marks the chosen tab', async ({ page }) => {
    await signIn(page)
    await page.goto(`/workflows?workflow=${idOf('portable')}`)
    const tab = page.getByRole('tab', { name: 'Input / Output' })
    await expect(tab).toBeEnabled()
    await tab.focus()
    await page.keyboard.press('Enter')
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(side(page, 'input').locator('[data-payload-text]')).toBeVisible()
  })
})
