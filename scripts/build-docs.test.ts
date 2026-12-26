import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { buildDocs, headingSlug } from './build-docs.ts'

const repo = resolve(import.meta.dirname, '..')
const scratch = mkdtempSync(join(tmpdir(), 'build-docs-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

let counter = 0
function fixture(files: Record<string, string>): { root: string; out: string } {
  counter += 1
  const root = join(scratch, `repo-${counter}`)
  const brand = { 'public/pharos-mark.svg': '<svg/>', 'public/pharos-mark-dark.svg': '<svg/>' }
  for (const [path, content] of Object.entries({ ...brand, ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return { root, out: join(root, '.docs-site') }
}

const html = (out: string, name: string) => readFileSync(join(out, name), 'utf8')

const basic = {
  'README.md':
    '# My App\n\nSee [the guide](docs/guide.md#set-up) and [the source](src/app.ts).\n\n## Quick start\n\n```sh\nnpm ci\n```\n',
  'docs/guide.md':
    '# The guide\n\nBack to [the readme](../README.md#quick-start) and [GitHub](https://example.com/x).\n\n## Set up\n\n```sql\nselect 1;\n```\n\n## Set up\n\nAgain.\n',
  'src/app.ts': 'export {}\n',
}

describe('the pages of the bundle', () => {
  it('are the README and every Markdown file in docs/, in alphabetical order after the landing page', () => {
    const { root, out } = fixture({
      ...basic,
      'docs/zeta.md': '# Zeta\n',
      'docs/alpha.md': '# Alpha\n',
    })
    const built = buildDocs({ root, outDir: out, version: '1.2.3', css: false })
    expect(built.pages.map((page) => page.file)).toEqual([
      'index.html',
      'alpha.html',
      'guide.html',
      'zeta.html',
    ])
    expect(built.pages.map((page) => page.title)).toEqual(['My App', 'Alpha', 'The guide', 'Zeta'])
  })

  it('include a new Markdown file without a code change, and ignore subfolders of docs/', () => {
    const { root, out } = fixture({ ...basic, 'docs/adr/0001.md': '# An ADR\n' })
    buildDocs({ root, outDir: out, version: '1.2.3', css: false })
    expect(existsSync(join(out, '0001.html'))).toBe(false)
    writeFileSync(join(root, 'docs/new-page.md'), '# A new page\n')
    buildDocs({ root, outDir: out, version: '1.2.3', css: false })
    expect(html(out, 'new-page.html')).toContain('A new page')
    expect(html(out, 'index.html')).toContain('href="new-page.html"')
  })

  it('follow the optional order file, then the rest alphabetically', () => {
    const { root, out } = fixture({
      ...basic,
      'docs/alpha.md': '# Alpha\n',
      'docs/zeta.md': '# Zeta\n',
      'docs/order.txt': 'zeta.md\nguide.md\n',
    })
    const built = buildDocs({ root, outDir: out, version: '1.2.3', css: false })
    expect(built.pages.map((page) => page.file)).toEqual([
      'index.html',
      'zeta.html',
      'guide.html',
      'alpha.html',
    ])
  })

  it('fail when the order file names a file that is not there', () => {
    const { root, out } = fixture({ ...basic, 'docs/order.txt': 'missing.md\n' })
    expect(() => buildDocs({ root, outDir: out, version: '1.2.3', css: false })).toThrow(
      /missing\.md/,
    )
  })
})

describe('every page', () => {
  const { root, out } = fixture(basic)
  buildDocs({ root, outDir: out, version: '1.2.3', css: false })

  it('shows the release version, lists every page in the sidebar and marks the current one', () => {
    for (const file of ['index.html', 'guide.html']) {
      const page = html(out, file)
      expect(page).toContain('v1.2.3')
      expect(page).toContain('href="index.html"')
      expect(page).toContain('href="guide.html"')
      expect(page).toContain(`aria-current="page"`)
    }
    expect(html(out, 'guide.html')).toMatch(/aria-current="page"[^>]*>\s*The guide/)
  })

  it('has a social preview with its own title and address', () => {
    const guide = html(out, 'guide.html')
    expect(guide).toContain('<meta property="og:title" content="The guide - Pharos">')
    expect(guide).toContain('<meta property="og:url" content="https://pharos.foo/docs/guide.html">')
    expect(guide).toContain('content="https://pharos.foo/img/social-card.png"')
    expect(html(out, 'index.html')).toContain('content="https://pharos.foo/docs/"')
  })

  it('names no version when the build is of main, which has none', () => {
    const main = fixture(basic)
    buildDocs({ root: main.root, outDir: main.out, version: '0.0.0', css: false })
    expect(html(main.out, 'guide.html')).not.toContain('0.0.0')
  })

  it('follows the system light or dark theme', () => {
    const page = html(out, 'index.html')
    expect(page).toContain('<meta name="color-scheme" content="light dark">')
    expect(page).toMatch(/dark:bg-/)
  })

  it('gives headings anchors, numbering a repeated heading', () => {
    const page = html(out, 'guide.html')
    expect(page).toContain('id="set-up"')
    expect(page).toContain('id="set-up-1"')
    expect(page).toContain('href="#set-up"')
  })

  it('puts a copy button on every code block, with a Lucide icon', () => {
    for (const [file, code] of [
      ['index.html', 'npm ci'],
      ['guide.html', 'select 1;'],
    ] as const) {
      const page = html(out, file)
      expect(page).toContain('data-copy')
      expect(page).toContain(code)
      expect(page).toContain('lucide')
    }
  })

  it('rewrites links between pages, including the README, and keeps the anchors', () => {
    expect(html(out, 'index.html')).toContain('href="guide.html#set-up"')
    expect(html(out, 'guide.html')).toContain('href="index.html#quick-start"')
  })

  it('keeps an external link and shows a link to a repository file as text, not a dead link', () => {
    expect(html(out, 'guide.html')).toContain('href="https://example.com/x"')
    const index = html(out, 'index.html')
    expect(index).not.toContain('src/app.ts"')
    expect(index).toContain('the source')
  })
})

describe('a link that goes nowhere', () => {
  it('fails the build and names the page and the link', () => {
    const { root, out } = fixture({ 'README.md': '# A\n\n[gone](docs/gone.md)\n' })
    expect(() => buildDocs({ root, outDir: out, version: '1.2.3', css: false })).toThrow(
      /README\.md.*docs\/gone\.md/,
    )
  })

  it('fails the build for an anchor that no heading of the page has', () => {
    const { root, out } = fixture({
      'README.md': '# A\n\n[x](docs/b.md#nope)\n',
      'docs/b.md': '# B\n\n## Real\n',
    })
    expect(() => buildDocs({ root, outDir: out, version: '1.2.3', css: false })).toThrow(/#nope/)
  })
})

describe('the heading slug', () => {
  it('is the one GitHub makes, which the documents link to', () => {
    expect(headingSlug("Backups of the app's own store")).toBe('backups-of-the-apps-own-store')
    expect(headingSlug('CI preflight and its disk measurement')).toBe(
      'ci-preflight-and-its-disk-measurement',
    )
    expect(headingSlug('Sign-in and roles')).toBe('sign-in-and-roles')
  })
})

describe('the real documentation', () => {
  const out = join(scratch, 'real')
  const built = buildDocs({ root: repo, outDir: out, version: '9.8.7', css: false })

  it('builds a page for the README and every Markdown file of docs/, each with the version', () => {
    const docs = readdirSync(join(repo, 'docs')).filter((name) => name.endsWith('.md'))
    expect(built.pages.map((page) => page.source).sort()).toEqual(
      ['README.md', ...docs.map((name) => `docs/${name}`)].sort(),
    )
    for (const page of built.pages) {
      expect(html(out, page.file), page.file).toContain('v9.8.7')
    }
  })

  it('has no broken relative link or anchor in the built site, README and docs/ included', () => {
    const problems: string[] = []
    const ids = new Map<string, Set<string>>()
    for (const page of built.pages) {
      ids.set(
        page.file,
        new Set([...html(out, page.file).matchAll(/\sid="([^"]+)"/g)].map((m) => m[1] as string)),
      )
    }
    for (const page of built.pages) {
      for (const match of html(out, page.file).matchAll(/\s(?:href|src)="([^"]*)"/g)) {
        const target = match[1] as string
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue
        const [path, fragment] = target.split('#')
        const file = path === '' ? page.file : (path as string)
        if (!existsSync(join(out, file))) {
          problems.push(`${page.file}: ${target} is not in the bundle`)
        } else if (fragment && !ids.get(file)?.has(fragment)) {
          problems.push(`${page.file}: ${target} has no heading ${fragment}`)
        }
      }
    }
    expect(problems).toEqual([])
  })

  it('links from the README to the pages of docs/ and between those pages', () => {
    expect(html(out, 'index.html')).toContain('href="operations.html"')
    expect(html(out, 'operations.html')).toContain('href="releases.html"')
  })
})

describe('the styles', () => {
  it('compile with Tailwind into one file the pages link', () => {
    const { root, out } = fixture(basic)
    buildDocs({ root, outDir: out, version: '1.2.3', css: true })
    const css = readFileSync(join(out, 'docs.css'), 'utf8')
    expect(css.length).toBeGreaterThan(1000)
    expect(css).toContain('prefers-color-scheme')
    expect(html(out, 'index.html')).toContain('href="docs.css"')
    expect(readdirSync(out).filter((name) => name.startsWith('.'))).toEqual([])
  }, 60_000)
})

describe('the docs build adds nothing to the app image', () => {
  const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))

  it('keeps its tools in devDependencies and its output out of git and the Docker context', () => {
    expect(manifest.scripts['docs:build']).toBe('node scripts/build-docs.ts')
    for (const name of ['marked', '@tailwindcss/cli']) {
      expect(manifest.devDependencies).toHaveProperty([name])
      expect(manifest.dependencies ?? {}).not.toHaveProperty([name])
    }
    expect(readFileSync(join(repo, '.gitignore'), 'utf8').split('\n')).toContain('.docs-site/')
    expect(readFileSync(join(repo, '.dockerignore'), 'utf8').split('\n')).toContain('.docs-site')
  })

  it('leaves the production dependency tree without the docs tools', () => {
    const tree = execFileSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], {
      cwd: repo,
      encoding: 'utf8',
    })
    expect(tree).not.toMatch(/node_modules\/marked$/m)
    expect(tree).not.toContain('@tailwindcss/cli')
  }, 60_000)

  it('copies only the build output and the migrations into the final image stage', () => {
    const final = readFileSync(join(repo, 'Dockerfile'), 'utf8')
      .split(/^FROM /m)
      .at(-1) as string
    expect(final).not.toMatch(/docs|marked|tailwind/i)
    expect([...final.matchAll(/^COPY .*$/gm)].map((m) => m[0])).toEqual([
      'COPY --from=build /app/.output ./.output',
      'COPY --from=build /app/migrations ./migrations',
    ])
  })
})
