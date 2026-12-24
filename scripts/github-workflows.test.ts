import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')
const ci = read('.github/workflows/ci.yml')
const release = read('.github/workflows/release.yml')
const checks = JSON.parse(read('package.json')).scripts as Record<string, string>

describe('the GitHub CI', () => {
  it('runs the lint, the tests, the build and the type check with read access only', () => {
    const commands = [...ci.matchAll(/^ {8}run: (.+)$/gm)].map((match) => match[1] as string)
    expect(commands).toEqual([
      'npm ci',
      'npm run lint',
      'npm test',
      'npm run test:shell',
      'npm run check:contrast',
      'npm run check:tailwind-plus',
      'npm run build',
      'npm run typecheck',
    ])
    for (const command of commands.filter((line) => line.startsWith('npm run '))) {
      expect(checks).toHaveProperty([command.slice('npm run '.length)])
    }
    expect(ci).toMatch(/^permissions:\n {2}contents: read\n\n/m)
    expect(ci + release).not.toMatch(/continue-on-error|\|\| true|pull_request_target/)
  })
})

describe('the GitHub release', () => {
  const image = release.slice(release.indexOf('\n  image:\n'))
  const at = (text: string) => {
    expect(image, text).toContain(text)
    return image.indexOf(text)
  }

  it('starts on a version tag only, after the checks of that commit', () => {
    expect(release).toMatch(
      /^on:\n {2}push:\n {4}tags: \["v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+"\]\n\n/m,
    )
    expect(release).toContain('  check:\n    uses: ./.github/workflows/ci.yml\n')
    expect(ci).toMatch(/^ {2}workflow_call:$/m)
    expect(image).toMatch(/^ {4}needs: check$/m)
  })

  it('can write packages in the image job and nothing else, with the built-in token', () => {
    expect(release).toMatch(/^permissions:\n {2}contents: read\n\n/m)
    expect(image).toContain(
      '    permissions:\n      contents: read\n      packages: write\n    env:',
    )
    expect(release.match(/: write$/gm)).toHaveLength(1)
    expect([...release.matchAll(/secrets\.(\w+)/g)].map((match) => match[1])).toEqual([
      'GITHUB_TOKEN',
    ])
  })

  it('pushes the version and the minor version, never latest, only after the image was verified', () => {
    const verified = at('scripts/verify-image.sh "$IMAGE:${TAG#v}" "$GITHUB_RUN_ID" "${TAG#v}"')
    expect(at('node scripts/set-release-version.ts set "$TAG"')).toBeLessThan(at('docker build'))
    expect(at('docker build')).toBeLessThan(verified)
    expect(verified).toBeLessThan(at('docker login'))
    expect(image.match(/docker push .+/g)).toEqual([
      'docker push "$IMAGE:$version"',
      'docker push "$IMAGE:${version%.*}"',
    ])
    expect(image).toContain('IMAGE: ghcr.io/christhompsontldr/pharos\n')
    expect(image).not.toContain('latest"')
    expect(read('docs/operations.md')).toContain(
      '`ghcr.io/christhompsontldr/pharos:<major>.<minor>`',
    )
    expect(statSync(join(root, 'scripts/verify-image.sh')).mode & 0o111).not.toBe(0)
  })
})
