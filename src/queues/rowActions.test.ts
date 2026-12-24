import { describe, expect, it } from 'vitest'
import { deleteBlock, enqueueBlock } from './rowActions'

describe('why Enqueue is not offered on a row', () => {
  it('offers it for an ordinary name, registered or not', () => {
    expect(enqueueBlock('orders')).toBeNull()
  })

  it('does not offer it onto the internal queues of DBOS', () => {
    expect(enqueueBlock('_dbos_internal_queue')).toMatch(/internal queues of DBOS/)
  })

  it.each(['x'.repeat(257), 'bad\nname', '   '])('does not offer it for the name %j', (name) => {
    expect(enqueueBlock(name)).toMatch(/Enqueue is not available/)
  })
})

describe('why Delete is not offered on a row', () => {
  const row = { name: 'orders', registered: true, unverified: false }

  it('offers it for a registered queue', () => {
    expect(deleteBlock(row)).toBeNull()
  })

  it('offers it for a queue whose row was not looked up, because the server checks the row', () => {
    expect(deleteBlock({ ...row, registered: false, unverified: true })).toBeNull()
  })

  it('says there is nothing to delete when the row is known to be absent', () => {
    expect(deleteBlock({ ...row, registered: false })).toBe(
      'Nothing to delete: no queue row exists.',
    )
  })

  it('accepts a long stored name up to the 1,024 limit and refuses beyond it or a control character', () => {
    expect(deleteBlock({ ...row, name: 'x'.repeat(1024) })).toBeNull()
    expect(deleteBlock({ ...row, name: 'x'.repeat(1025) })).toMatch(/Delete is not available/)
    expect(deleteBlock({ ...row, name: 'a\u0007b' })).toMatch(/Delete is not available/)
  })
})
