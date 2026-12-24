import { describe, expect, it } from 'vitest'
import { withheldMessage } from './audit'
import { describeActionFailure, QueueRefusal } from './errors'

const clientError = (message: string) => Object.assign(new Error(message), { dbosErrorCode: 16 })

describe('what a person is told when the DBOS client fails', () => {
  it('shows the message of a client error even though its name is the plain "Error"', () => {
    expect(
      describeActionFailure(clientError('Sent to non-existent destination workflow UUID: wf-1')),
    ).toBe('Sent to non-existent destination workflow UUID: wf-1')
  })

  it('shows the message of an error whose name starts with DBOS', () => {
    const error = new Error('queue is full')
    error.name = 'DBOSQueueDuplicatedError'
    expect(describeActionFailure(error)).toBe('queue is full')
  })

  it('withholds a client message that holds a URL with a password', () => {
    expect(describeActionFailure(clientError('could not use postgres://u:pw@host/db'))).toBe(
      withheldMessage,
    )
  })

  it.each([
    [3, 'could not connect to db.internal.example:5432 as svc_owner'],
    [1, 'connect ECONNREFUSED 10.0.0.5:5432'],
  ])('withholds the message of client error %i, which can hold a host and port', (code, text) => {
    const error = Object.assign(new Error(text), { dbosErrorCode: code })
    expect(describeActionFailure(error)).toBe(`DBOS client error ${code}`)
    expect(describeActionFailure(error)).not.toContain('5432')
  })

  it.each([5, 6, 16, 18, 20, 21, 22, 23, 24, 25, 27, 29, 30, 31, 32])(
    'shows the message of client error %i, which is about the request and not the connection',
    (code) => {
      const error = Object.assign(new Error('about the request'), { dbosErrorCode: code })
      expect(describeActionFailure(error)).toBe('about the request')
    },
  )

  it('is the text Cancel, Resume, Rewind and Fork show too, because they share this function', () => {
    const conflict = Object.assign(new Error('Workflow wf-1 is not in a state to be resumed'), {
      dbosErrorCode: 21,
    })
    expect(describeActionFailure(conflict)).toBe('Workflow wf-1 is not in a state to be resumed')
    const connection = Object.assign(new Error('pool at 10.0.0.5:5432 is exhausted'), {
      dbosErrorCode: 3,
    })
    expect(describeActionFailure(connection)).toBe('DBOS client error 3')
  })

  it('does not show the message of an error that is not from the client', () => {
    expect(describeActionFailure(new Error('internal detail'))).toBe('unexpected failure (Error)')
  })

  it('shows the message of a refusal the app itself made about a queue', () => {
    expect(
      describeActionFailure(new QueueRefusal('A queue named orders is already registered.')),
    ).toBe('A queue named orders is already registered.')
  })
})
