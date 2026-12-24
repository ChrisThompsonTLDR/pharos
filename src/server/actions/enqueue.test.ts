import { describe, expect, it } from 'vitest'
import { BadRequest } from './cancel'
import { parseEnqueueBody } from './enqueue'
import { parseSendBody } from './send'

function refusal(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof BadRequest) {
      return error.message
    }
    throw error
  }
  throw new Error('the request was accepted but should have been refused')
}

const requestId = '3f2b8a1c-5d4e-4f6a-9b7c-1a2b3c4d5e6f'

const enqueue = {
  requestId,
  workflowName: 'process_order',
  queueName: 'py-orders',
  arguments: '[21]',
  expectedCount: 1,
}

describe('the queue an Enqueue request names', () => {
  it('refuses the internal queues of DBOS, with the reason', () => {
    expect(
      refusal(() => parseEnqueueBody({ ...enqueue, queueName: '_dbos_internal_queue' })),
    ).toMatch(/queueName must not start with _dbos_/)
  })

  it('accepts a name that only contains the prefix', () => {
    expect(() => parseEnqueueBody({ ...enqueue, queueName: 'my_dbos_queue' })).not.toThrow()
  })
})

describe('the body of an Enqueue request', () => {
  it('turns the typed JSON into positional arguments and records the format, never the arguments', () => {
    const parsed = parseEnqueueBody({ ...enqueue, applicationVersion: 'v7' })
    expect(parsed.command).toEqual({
      requestId,
      workflowName: 'process_order',
      queueName: 'py-orders',
      applicationVersion: 'v7',
      positional: [21],
    })
    expect(parsed.expectedCount).toBe(1)
    expect(parsed.parameters).toEqual({
      workflowName: 'process_order',
      queueName: 'py-orders',
      applicationVersion: 'v7',
      serialization: 'portable_json',
      argumentsKind: 'positional',
      argumentCount: 1,
      argumentChars: 4,
      requestId,
      expectedCount: 1,
    })
    expect(JSON.stringify(parsed.parameters)).not.toContain('21]')
  })

  it('takes a JSON object as named arguments', () => {
    const parsed = parseEnqueueBody({ ...enqueue, arguments: '{"order": 4}' })
    expect(parsed.command).toMatchObject({ positional: [], named: { order: 4 } })
    expect(parsed.parameters).toMatchObject({ argumentsKind: 'named', argumentCount: 1 })
  })

  it('leaves the version out when none was typed', () => {
    const parsed = parseEnqueueBody(enqueue)
    expect(parsed.command).not.toHaveProperty('applicationVersion')
    expect(parsed.parameters).not.toHaveProperty('applicationVersion')
  })

  it('refuses arguments that are not JSON with the clear message', () => {
    expect(refusal(() => parseEnqueueBody({ ...enqueue, arguments: '[21' }))).toMatch(
      /^The arguments are not valid JSON: /,
    )
  })

  it('refuses a single value and empty arguments', () => {
    expect(refusal(() => parseEnqueueBody({ ...enqueue, arguments: '21' }))).toContain(
      'wrapped in [ ]',
    )
    expect(refusal(() => parseEnqueueBody({ ...enqueue, arguments: '' }))).toContain('empty')
  })

  it.each([
    ['workflowName', ''],
    ['workflowName', '   '],
    ['requestId', 'not-a-uuid'],
    ['requestId', 7],
    ['workflowName', 7],
    ['workflowName', 'x'.repeat(257)],
    ['queueName', ''],
    ['queueName', 'bad\nname'],
    ['applicationVersion', ''],
    ['applicationVersion', 'bad\u0000version'],
    ['arguments', 7],
    ['expectedCount', 0],
    ['expectedCount', 1.5],
    ['expectedCount', '1'],
  ])('refuses %s = %j', (key, value) => {
    expect(refusal(() => parseEnqueueBody({ ...enqueue, [key]: value }))).toContain(key)
  })

  it('refuses a body that is not an object', () => {
    expect(refusal(() => parseEnqueueBody([]))).toBe('the request body must be a JSON object')
    expect(refusal(() => parseEnqueueBody(null))).toBe('the request body must be a JSON object')
  })

  it('lower-cases the request id so a retry in another case is the same workflow id', () => {
    expect(
      parseEnqueueBody({ ...enqueue, requestId: requestId.toUpperCase() }).command.requestId,
    ).toBe(requestId)
  })

  it('refuses a missing field by name', () => {
    const { queueName: _queue, ...without } = enqueue
    expect(refusal(() => parseEnqueueBody(without))).toContain('queueName')
  })
})

const send = {
  requestId,
  destinationId: 'wf-1',
  topic: 'approval',
  message: '{"ok": true}',
  expectedCount: 1,
}

describe('the body of a Send request', () => {
  it('turns the typed JSON into the message and targets the destination', () => {
    const parsed = parseSendBody(send)
    expect(parsed.command).toEqual({
      requestId,
      destinationId: 'wf-1',
      topic: 'approval',
      message: { ok: true },
    })
    expect(parsed.targetIds).toEqual(['wf-1'])
    expect(parsed.parameters).toEqual({
      topic: 'approval',
      serialization: 'portable_json',
      messageChars: 12,
      requestId,
      expectedCount: 1,
    })
  })

  it('accepts a missing topic, which is the default topic', () => {
    const { topic: _topic, ...without } = send
    const parsed = parseSendBody(without)
    expect(parsed.command).not.toHaveProperty('topic')
    expect(parsed.parameters).not.toHaveProperty('topic')
  })

  it('accepts a message that is a bare JSON string', () => {
    expect(parseSendBody({ ...send, message: '"go"' }).command.message).toBe('go')
  })

  it('refuses a message that is not JSON with the clear message', () => {
    expect(refusal(() => parseSendBody({ ...send, message: 'go' }))).toMatch(
      /^The message is not valid JSON: /,
    )
  })

  it.each([
    ['destinationId', ''],
    ['destinationId', '   '],
    ['requestId', 'not-a-uuid'],
    ['destinationId', 'a\nb'],
    ['destinationId', 7],
    ['topic', ''],
    ['message', 5],
    ['expectedCount', 0],
  ])('refuses %s = %j', (key, value) => {
    expect(refusal(() => parseSendBody({ ...send, [key]: value }))).toContain(key)
  })
})
