import { describe, expect, it } from 'vitest'
import { imageTags } from './release-image-tags.ts'

describe('the image tags of a release', () => {
  it('are the version and the minor version for the highest release of its minor', () => {
    expect(imageTags('v0.8.1', ['v0.8.0', 'v0.8.1', 'v0.9.0', 'v1.0.0'])).toEqual({
      tags: ['0.8.1', '0.8'],
      newest: 'v0.8.1',
    })
  })

  it('are the version alone for an older release of its minor', () => {
    expect(imageTags('v0.8.0', ['v0.8.0', 'v0.8.1'])).toEqual({ tags: ['0.8.0'], newest: 'v0.8.1' })
  })

  it('compare patch numbers as numbers, within the minor version only', () => {
    const releases = ['v1.1.9', 'v1.1.10', 'v1.10.11', 'v11.1.12']
    expect(imageTags('v1.1.9', releases).tags).toEqual(['1.1.9'])
    expect(imageTags('v1.1.10', releases).tags).toEqual(['1.1.10', '1.1'])
  })

  it('ignore tags that are not releases', () => {
    expect(imageTags('v0.8.0', ['v0.8.0', 'v0.8.1-rc.1', 'v0.8', 'nightly']).tags).toEqual([
      '0.8.0',
      '0.8',
    ])
  })

  it('are refused for a tag the repository does not list, as in a checkout without tags', () => {
    expect(() => imageTags('v0.8.0', [])).toThrow('v0.8.0 is not among the tags of this checkout')
    expect(() => imageTags('v0.8', ['v0.8'])).toThrow(/vX\.Y\.Z/)
  })
})
