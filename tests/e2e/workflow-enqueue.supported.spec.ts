import { randomBytes, randomUUID } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { api, loadStack, pollStatus, query, type Signed, signInApi } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const connectionName = `workflow-enqueue-${tag}`
const operatorLogin = { username: `enqueue-operator-${tag}`, password: `operator-password-${tag}` }
const viewerLogin = { username: `enqueue-viewer-${tag}`, password: `viewer-password-${tag}` }

type Language = 'Python' | 'TypeScript'
const languages: Language[] = ['Python', 'TypeScript']

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''
const userIds = new Map<string, string>()

type Audit = {
  actor: string
  actor_id: string | null
  actor_role: string
  action: string
  connection_name: string | null
  target_ids: string[]
  parameters: Record<string, unknown>
  outcome: string
  message: string | null
}

function expectActor(entries: readonly Audit[], username: string) {
  const id = userIds.get(username)
  expect(id, `no id for ${username}`).toBeDefined()
  expect(entries.length).toBeGreaterThan(0)
  for (const entry of entries) {
    expect(entry.actor_id, `${entry.outcome} entry`).toBe(id)
  }
}

const auditFor = (id: string) =>
  query<Audit>(
    fixture.storeUrl,
    `select actor, actor_id::text as actor_id, actor_role, action, connection_name, target_ids, parameters, outcome, message
       from audit_log where $1 = any(target_ids) and actor = any($2::text[]) order by id`,
    [id, [operatorLogin.username, viewerLogin.username]],
  )

const auditOf = (action: string, username: string) =>
  query<Audit>(
    fixture.storeUrl,
    `select actor, actor_id::text as actor_id, actor_role, action, connection_name, target_ids, parameters, outcome, message
       from audit_log where action = $1 and actor = $2 order by id`,
    [action, username],
  )

type Row = {
  status: string
  queue_name: string | null
  application_version: string | null
  serialization: string | null
  name: string
  inputs: string | null
  output: string | null
}

const rowOf = async (id: string) =>
  (
    await query<Row>(
      fixture.readOnlyUrl,
      `select ws.status, ws.queue_name, ws.application_version, ws.serialization, ws.name,
              wi.inputs, wo.output
         from dbos.workflow_status ws
         left join dbos.workflow_input wi on wi.workflow_uuid = ws.workflow_uuid
         left join dbos.workflow_output wo on wo.workflow_uuid = ws.workflow_uuid
        where ws.workflow_uuid = $1`,
      [id],
    )
  )[0]

const workflowCount = async () =>
  (
    await query<{ n: string }>(
      fixture.readOnlyUrl,
      'select count(*) as n from dbos.workflow_status',
    )
  )[0]?.n

type Notification = {
  topic: string
  message: string
  serialization: string | null
  consumed: boolean
}

const notificationsFor = (id: string) =>
  query<Notification>(
    fixture.readOnlyUrl,
    'select topic, message, serialization, consumed from dbos.notifications where destination_uuid = $1',
    [id],
  )

const queueOf = (language: Language) => (language === 'Python' ? 'py-orders' : 'ts-orders')

async function signIn(page: Page, who: { username: string; password: string }) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('link', { name: 'Workflows' })).toBeVisible()
}

async function activate(who: { username: string; password: string }) {
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  const signed = await signInApi(uiBase, who)
  const active = await api(signed, 'PUT', '/api/active-connection', { id: connectionId })
  if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)
  return signed
}

type EnqueueChoice = { name: string; queue: string; args?: string; version?: string }

async function enqueueThroughTheForm(page: Page, choice: EnqueueChoice): Promise<string> {
  await page.goto('/workflows')
  await page.locator('[data-create="enqueue"]').click()
  const confirm = page.locator('[data-confirm="enqueue"]')
  await confirm.locator('[data-enqueue-name]').fill(choice.name)
  await confirm.locator('[data-enqueue-queue]').fill(choice.queue)
  if (choice.args !== undefined) {
    await confirm.locator('[data-enqueue-arguments]').fill(choice.args)
  }
  if (choice.version !== undefined) {
    await confirm.locator('[data-enqueue-version]').fill(choice.version)
  }
  await confirm.getByRole('button', { name: `Confirm: enqueue ${choice.name}` }).click()
  const done = page.locator('[data-enqueued]')
  await expect(done).toContainText('Enqueued')
  const id = await done.getAttribute('data-enqueued')
  if (id === null) throw new Error('the enqueue notice carries no new workflow id')
  return id
}

test.beforeAll(async () => {
  const id = test.info().project.name.replace(/^ui-supported-/, '')
  const found = stack.fixtures.find((f) => f.id === id)
  if (found === undefined) throw new Error(`the stack has no fixture ${id}`)
  fixture = found
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  admin = await signInApi(uiBase, stack.uiAdmin)
  for (const [who, role] of [
    [operatorLogin, 'operator'],
    [viewerLogin, 'viewer'],
  ] as const) {
    const made = await api(admin, 'POST', '/api/users', { ...who, role })
    if (made.status !== 201) throw new Error(`the ${role} was not created: ${made.text}`)
  }
  const ids = await query<{ username: string; id: string }>(
    fixture.storeUrl,
    'select username, id::text as id from users where username = any($1::text[])',
    [[operatorLogin.username, viewerLogin.username]],
  )
  for (const row of ids) userIds.set(row.username, row.id)
  const saved = await api(admin, 'POST', '/api/connections', {
    name: connectionName,
    readUrl: fixture.readOnlyUrl,
    writeUrl: fixture.writeUrl,
  })
  if (saved.status !== 201) throw new Error(`the connection was not saved: ${saved.text}`)
  connectionId = String(saved.json.id)
})

test.afterAll(async () => {
  if (connectionId !== '') await api(admin, 'DELETE', `/api/connections/${connectionId}`)
})

test.use({ viewport: { width: 1440, height: 900 } })

test.describe('on a schema 125 database', () => {
  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(fixture.schemaVersion >= 126, 'this check is for the schema 125 fixture')
  })

  test('Enqueue and Send say actions need schema 126 and the server refuses both, audited, creating nothing', async ({
    page,
  }) => {
    const signed = await activate(operatorLogin)
    const reason = `Actions need DBOS schema 126 or newer; this database is at ${fixture.schemaVersion}. Reads still work.`
    await signIn(page, operatorLogin)
    await page.goto('/workflows')
    for (const action of ['enqueue', 'send']) {
      await expect(page.locator(`[data-create="${action}"]`)).toBeDisabled()
      await expect(page.locator(`[data-reason="${action}"]`)).toHaveText(reason)
    }
    const before = await workflowCount()
    const enqueued = await api(signed, 'POST', '/api/workflow-actions/enqueue', {
      connectionId,
      workflowName: 'process_order',
      queueName: 'py-orders',
      arguments: '[1]',
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(enqueued.status).toBe(409)
    expect(enqueued.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    const sent = await api(signed, 'POST', '/api/workflow-actions/send', {
      connectionId,
      destinationId: `unused-${tag}`,
      message: '"x"',
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(sent.status).toBe(409)
    expect(sent.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    expect(await workflowCount()).toBe(before)
    const entries = [
      ...(await auditOf('enqueue', operatorLogin.username)),
      ...(await auditOf('send', operatorLogin.username)),
    ]
    expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual([
      'enqueue:refused',
      'send:refused',
    ])
    expectActor(entries, operatorLogin.username)
  })
})

test.describe('on schema 126 or newer, with an executor on the live database', () => {
  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(!stack.executors, 'FIXTURE_EXECUTORS=none: no executor is running')
    test.skip(fixture.schemaVersion < 126, 'actions need DBOS schema 126 or newer')
  })

  for (const language of languages) {
    test(`a workflow enqueued by name onto a queue the ${language} fixture serves runs to completion and is not left pending, written as portable JSON`, async ({
      page,
    }) => {
      await activate(operatorLogin)
      await signIn(page, operatorLogin)
      const queue = queueOf(language)
      const id = await enqueueThroughTheForm(page, {
        name: 'process_order',
        queue,
        args: '[41]',
      })
      await expect(page.locator('[data-enqueue-link]')).toHaveText(id)
      expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
      const stored = await rowOf(id)
      expect(stored).toMatchObject({
        name: 'process_order',
        queue_name: queue,
        serialization: 'portable_json',
      })
      expect(JSON.parse(stored?.inputs ?? 'null')).toEqual({ positionalArgs: [41] })
      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
      expectActor(entries, operatorLogin.username)
      expect(entries[1]).toMatchObject({
        action: 'enqueue',
        connection_name: connectionName,
        target_ids: [id],
        parameters: {
          workflowName: 'process_order',
          queueName: queue,
          serialization: 'portable_json',
          newWorkflowId: id,
        },
      })
      await page.locator('[data-enqueue-link]').click()
      await expect(page).toHaveURL(new RegExp(`workflow=${id}`))
    })

    test(`the new ${language} workflow can be started with a version, and the form refuses arguments that are not JSON before sending`, async ({
      page,
    }) => {
      await activate(operatorLogin)
      await signIn(page, operatorLogin)
      await page.goto('/workflows')
      await page.locator('[data-create="enqueue"]').click()
      const confirm = page.locator('[data-confirm="enqueue"]')
      await confirm.locator('[data-enqueue-name]').fill('process_order')
      await confirm.locator('[data-enqueue-queue]').fill(queueOf(language))
      const arguments_ = confirm.locator('[data-enqueue-arguments]')
      await arguments_.fill('[1, 2')
      await expect(confirm.locator('[data-json-error]')).toContainText('not valid JSON')
      const before = await workflowCount()
      await expect(confirm.locator('[data-confirm-action="enqueue"]')).toBeDisabled()
      expect(await workflowCount()).toBe(before)
      await arguments_.fill('7')
      await expect(confirm.locator('[data-json-error]')).toContainText('wrapped in [ ]')
      await arguments_.fill('[5]')
      await expect(confirm.locator('[data-json-error]')).toHaveCount(0)
      await arguments_.press('Escape')
      await expect(confirm).toHaveCount(0)
      await expect(page.locator('[data-create="enqueue"]')).toBeFocused()
      await page.locator('[data-create="enqueue"]').click()
      await confirm.locator('[data-enqueue-name]').fill('process_order')
      await confirm.locator('[data-enqueue-queue]').fill(queueOf(language))
      await confirm.locator('[data-enqueue-arguments]').fill('[5]')
      const version =
        language === 'Python' ? fixture.pythonApp.version : fixture.typescriptApp.version
      await confirm.locator('[data-enqueue-version]').fill(version)
      await confirm.getByRole('button', { name: 'Confirm: enqueue process_order' }).click()
      const done = page.locator('[data-enqueued]')
      await expect(done).toContainText('Enqueued')
      const id = await done.getAttribute('data-enqueued')
      if (id === null) throw new Error('no new id was shown')
      expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
      expect((await rowOf(id))?.application_version).toBe(version)
    })

    test(`a send in portable JSON releases a ${language} workflow that waits for the topic, which then continues`, async ({
      page,
    }) => {
      const signed = await activate(operatorLogin)
      const topic = `approval-${tag}-${language.toLowerCase()}`
      const queued = await api(signed, 'POST', '/api/workflow-actions/enqueue', {
        connectionId,
        workflowName: 'waits_for_message',
        queueName: queueOf(language),
        arguments: JSON.stringify([topic]),
        requestId: randomUUID(),
        expectedCount: 1,
      })
      expect(queued.status, queued.text).toBe(200)
      const id = String(queued.json.newWorkflowId)
      expect(await pollStatus(fixture, id, 'PENDING', 60_000)).toBe('PENDING')

      await signIn(page, operatorLogin)
      await page.goto('/workflows')
      await page.locator('[data-create="send"]').click()
      const confirm = page.locator('[data-confirm="send"]')
      await confirm.locator('[data-send-destination]').fill(id)
      await confirm.locator('[data-send-topic]').fill(topic)
      await confirm.locator('[data-send-message]').fill('proceed')
      await expect(confirm.locator('[data-json-error]')).toContainText('not valid JSON')
      await expect(confirm.locator('[data-confirm-action="send"]')).toBeDisabled()
      await confirm.locator('[data-send-message]').fill('"proceed"')
      await confirm.getByRole('button', { name: 'Confirm: send message' }).click()
      await expect(page.locator('[data-sent]')).toContainText('Sent the message')

      expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
      expect(await notificationsFor(id)).toEqual([
        { topic, message: '"proceed"', serialization: 'portable_json', consumed: true },
      ])
      const output = (await rowOf(id))?.output ?? ''
      const text = `${output} ${Buffer.from(output, 'base64').toString('latin1')}`
      expect(text).toContain('proceed')
      const entries = (await auditFor(id)).filter((e) => e.action === 'send')
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
      expectActor(entries, operatorLogin.username)
      expect(entries[1]?.parameters).toMatchObject({ topic, serialization: 'portable_json' })
    })
  }

  test('a send to a workflow that does not exist shows the error of the client and audits the failure', async ({
    page,
  }) => {
    await activate(operatorLogin)
    await signIn(page, operatorLogin)
    await page.goto('/workflows')
    await page.locator('[data-create="send"]').click()
    const confirm = page.locator('[data-confirm="send"]')
    const missing = `no-such-workflow-${tag}`
    await confirm.locator('[data-send-destination]').fill(missing)
    await confirm.locator('[data-send-message]').fill('"hello"')
    await confirm.getByRole('button', { name: 'Confirm: send message' }).click()
    await expect(confirm.locator('[data-action-error]')).toContainText('non-existent destination')
    expect(await notificationsFor(missing)).toEqual([])
    const entries = await auditFor(missing)
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'failed'])
    expectActor(entries, operatorLogin.username)
  })

  test('a viewer sees both buttons disabled with the role reason, and the server refuses both, audited', async ({
    page,
  }) => {
    const signed = await activate(viewerLogin)
    await signIn(page, viewerLogin)
    await page.goto('/workflows')
    await expect(page.locator('[data-create="enqueue"]')).toBeDisabled()
    await expect(page.locator('[data-reason="enqueue"]')).toHaveText(
      'Enqueue needs the operator role; you are signed in as viewer.',
    )
    await expect(page.locator('[data-reason="send"]')).toHaveText(
      'Send message needs the operator role; you are signed in as viewer.',
    )
    const before = await workflowCount()
    const refused = await api(signed, 'POST', '/api/workflow-actions/enqueue', {
      connectionId,
      workflowName: 'process_order',
      queueName: 'py-orders',
      arguments: '[1]',
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(refused.status).toBe(403)
    expect(await workflowCount()).toBe(before)
    const entries = await auditOf('enqueue', viewerLogin.username)
    expect(entries.map((e) => e.outcome)).toEqual(['refused'])
    expectActor(entries, viewerLogin.username)
  })

  test('the named arguments of a Python workflow are passed as keywords', async () => {
    const signed = await activate(operatorLogin)
    const queued = await api(signed, 'POST', '/api/workflow-actions/enqueue', {
      connectionId,
      workflowName: 'process_order',
      queueName: 'py-orders',
      arguments: '{"order": 52}',
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(queued.status, queued.text).toBe(200)
    const id = String(queued.json.newWorkflowId)
    expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
    expect(JSON.parse((await rowOf(id))?.inputs ?? 'null')).toEqual({
      positionalArgs: [],
      namedArgs: { order: 52 },
    })
  })

  test('named arguments are ignored by a TypeScript workflow, which runs with none, and the form says so', async ({
    page,
  }) => {
    const signed = await activate(operatorLogin)
    await signIn(page, operatorLogin)
    await page.goto('/workflows')
    await page.locator('[data-create="enqueue"]').click()
    const confirm = page.locator('[data-confirm="enqueue"]')
    await confirm.locator('[data-enqueue-arguments]').fill('{"order": 4}')
    await expect(confirm.locator('[data-enqueue-named-warning]')).toContainText(
      'a TypeScript workflow ignores named arguments',
    )
    await confirm.locator('[data-enqueue-arguments]').fill('[{"order": 4}]')
    await expect(confirm.locator('[data-enqueue-named-warning]')).toHaveCount(0)

    const queued = await api(signed, 'POST', '/api/workflow-actions/enqueue', {
      connectionId,
      workflowName: 'process_order',
      queueName: 'ts-orders',
      arguments: '{"order": 4}',
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(queued.status, queued.text).toBe(200)
    const id = String(queued.json.newWorkflowId)
    expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
    expect(JSON.parse((await rowOf(id))?.inputs ?? 'null')).toEqual({
      positionalArgs: [],
      namedArgs: { order: 4 },
    })
    expect((await rowOf(id))?.output ?? '').toContain('shipped-undefined')
  })

  test('one object wrapped in an array arrives at a TypeScript workflow', async () => {
    const signed = await activate(operatorLogin)
    const queued = await api(signed, 'POST', '/api/workflow-actions/enqueue', {
      connectionId,
      workflowName: 'rich_payload',
      queueName: 'ts-orders',
      arguments: '[{"wrapped": 7}]',
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(queued.status, queued.text).toBe(200)
    const id = String(queued.json.newWorkflowId)
    expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
    expect((await rowOf(id))?.output ?? '').toContain('"wrapped":7')
  })

  for (const language of languages) {
    test(`a send with no topic releases a ${language} workflow that waits on the default topic`, async () => {
      const signed = await activate(operatorLogin)
      const queued = await api(signed, 'POST', '/api/workflow-actions/enqueue', {
        connectionId,
        workflowName: 'waits_for_message',
        queueName: queueOf(language),
        arguments: '[null]',
        requestId: randomUUID(),
        expectedCount: 1,
      })
      expect(queued.status, queued.text).toBe(200)
      const id = String(queued.json.newWorkflowId)
      expect(await pollStatus(fixture, id, 'PENDING', 60_000)).toBe('PENDING')
      const sent = await api(signed, 'POST', '/api/workflow-actions/send', {
        connectionId,
        destinationId: id,
        message: '"proceed"',
        requestId: randomUUID(),
        expectedCount: 1,
      })
      expect(sent.status, sent.text).toBe(200)
      expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
      expect(await notificationsFor(id)).toEqual([
        {
          topic: '__null__topic__',
          message: '"proceed"',
          serialization: 'portable_json',
          consumed: true,
        },
      ])
    })

    test(`repeating the same enqueue and the same send changes nothing the second time, for ${language}`, async () => {
      const signed = await activate(operatorLogin)
      const requestId = randomUUID()
      const body = {
        connectionId,
        workflowName: 'waits_for_message',
        queueName: queueOf(language),
        arguments: JSON.stringify([`never-${tag}`]),
        requestId,
        expectedCount: 1,
      }
      const first = await api(signed, 'POST', '/api/workflow-actions/enqueue', body)
      const second = await api(signed, 'POST', '/api/workflow-actions/enqueue', body)
      expect(first.status, first.text).toBe(200)
      expect(second.json.newWorkflowId).toBe(first.json.newWorkflowId)
      expect(first.json.newWorkflowId).toBe(requestId)
      const message = {
        connectionId,
        destinationId: requestId,
        topic: 'dup',
        message: '"once"',
        requestId: randomUUID(),
        expectedCount: 1,
      }
      expect((await api(signed, 'POST', '/api/workflow-actions/send', message)).status).toBe(200)
      expect((await api(signed, 'POST', '/api/workflow-actions/send', message)).status).toBe(200)
      const rows = (await notificationsFor(requestId)).filter((row) => row.topic === 'dup')
      expect(rows).toHaveLength(1)
    })
  }
})
