import { describe, expect, it } from 'vitest'
import { inRequestOrder } from './requestOrder'

describe('the order of the targets of a bulk action', () => {
  it('follows the order the workflows were requested in, whatever order the database returned', () => {
    const requested = ['a-0', 'a-1', 'a-2', 'a-3', 'a-4']
    const returned = [{ id: 'a-3' }, { id: 'a-4' }, { id: 'a-0' }, { id: 'a-2' }, { id: 'a-1' }]
    expect(inRequestOrder(returned, requested).map((t) => t.id)).toEqual(requested)
  })

  it('keeps a requested id once and puts a target nobody asked for last', () => {
    const out = inRequestOrder([{ id: 'x' }, { id: 'b' }, { id: 'a' }], ['a', 'b', 'a'])
    expect(out.map((t) => t.id)).toEqual(['a', 'b', 'x'])
  })
})
