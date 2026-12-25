import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runPushStep, stepScript } from './fixtures/push-step'

vi.setConfig({ testTimeout: 30_000 })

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
  const notesAt = release.indexOf('\n  notes:\n')
  const image = release.slice(release.indexOf('\n  image:\n'), notesAt)
  const notes = release.slice(notesAt)
  const at = (text: string) => {
    expect(image, text).toContain(text)
    return image.indexOf(text)
  }

  const push = (releases: string[], tag: string) =>
    runPushStep(stepScript(image, 'Push the image as its version and its minor version'), {
      releases,
      env: {
        TAG: tag,
        IMAGE: 'ghcr.test/pharos',
        GITHUB_ACTOR: 'someone',
        GITHUB_TOKEN: 'secret',
      },
    })

  it('leaves the minor version alone when it runs again for an older patch, and says why', () => {
    const { status, output, pushed } = push(['v1.2.2', 'v1.2.3'], 'v1.2.2')
    expect(status).toBe(0)
    expect(pushed).toEqual(['ghcr.test/pharos:1.2.2'])
    expect(output).toContain('1.2 stays where it is: v1.2.3 is newer than v1.2.2')
    expect(image).toContain('fetch-depth: 0')
  })

  it('starts on a version tag only, after the checks of that commit', () => {
    expect(release).toMatch(
      /^on:\n {2}push:\n {4}tags: \["v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+"\]\n\n/m,
    )
    expect(release).toContain('  check:\n    uses: ./.github/workflows/ci.yml\n')
    expect(ci).toMatch(/^ {2}workflow_call:$/m)
    expect(image).toMatch(/^ {4}needs: check$/m)
  })

  it('can write packages in the image job and releases in the notes job, with the built-in token', () => {
    expect(release).toMatch(/^permissions:\n {2}contents: read\n\n/m)
    expect(image).toContain(
      '    permissions:\n      contents: read\n      packages: write\n    env:',
    )
    expect(notes).toContain('    permissions:\n      contents: write\n    env:')
    expect(release.match(/: write$/gm)).toHaveLength(2)
    expect([...release.matchAll(/secrets\.(\w+)/g)].map((match) => match[1])).toEqual([
      'GITHUB_TOKEN',
      'GITHUB_TOKEN',
    ])
  })

  it('pushes the version and the minor version, never latest, only after the image was verified', () => {
    const verified = at('scripts/verify-image.sh "$IMAGE:${TAG#v}" "$GITHUB_RUN_ID" "${TAG#v}"')
    expect(at('node scripts/set-release-version.ts set "$TAG"')).toBeLessThan(at('docker build'))
    expect(at('docker build')).toBeLessThan(verified)
    expect(verified).toBeLessThan(at('docker login'))
    expect(verified).toBeLessThan(at('docker push'))
    expect(push(['v1.2.2', 'v1.2.3', 'v1.3.0'], 'v1.2.3')).toMatchObject({
      status: 0,
      pushed: ['ghcr.test/pharos:1.2.3', 'ghcr.test/pharos:1.2'],
    })
    expect(image).toContain('IMAGE: ghcr.io/christhompsontldr/pharos\n')
    expect(image).not.toContain('latest"')
    expect(read('docs/operations.md')).toContain(
      '`ghcr.io/christhompsontldr/pharos:<major>.<minor>`',
    )
    expect(statSync(join(root, 'scripts/verify-image.sh')).mode & 0o111).not.toBe(0)
  })
  it('creates the release from the message of an annotated tag, after the image is pushed', () => {
    expect(notes).toMatch(/^ {4}needs: image$/m)
    expect(notes).toContain('if .object.type == "tag" then .object.sha else error(')
    expect(notes).toContain('gh release create "$TAG" --verify-tag')
    expect(notes).toContain('gh release edit "$TAG"')
    expect(read('docs/releases.md')).toContain(
      'https://github.com/christhompsontldr/pharos/releases',
    )
  })
})
