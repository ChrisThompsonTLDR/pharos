import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { firstActionSchema } from '../src/server/actions/availability'
import { supportedSchemaVersions } from '../src/server/dbos/window'

const root = join(import.meta.dirname, '..')
const read = (...parts: string[]) => readFileSync(join(root, ...parts), 'utf8')
const html = read('site', 'index.html')
const css = read('site', 'styles.css')

// site/Dockerfile copies these from public/ (one copy of the logo, docs/brand.md) and builds docs/ from the Markdown.
const fromImageBuild: Record<string, string> = {
  'img/pharos-mark.svg': 'public/pharos-mark.svg',
  'img/pharos-mark-dark.svg': 'public/pharos-mark-dark.svg',
  'docs/': 'docs/operations.md',
}

function decode(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

function codeBlock(id: string): string {
  const found = new RegExp(`<code id="${id}">([\\s\\S]*?)</code>`).exec(html)
  if (found === null) throw new Error(`site/index.html has no <code id="${id}">`)
  return decode(found[1] as string)
}

function urls(): { attribute: string; value: string; tag: string }[] {
  return [...html.matchAll(/<(\w+)\b[^>]*?>/g)].flatMap((tag) =>
    [...(tag[0] as string).matchAll(/\b(src|href|srcset)="([^"]*)"/g)].map((attr) => ({
      tag: tag[1] as string,
      attribute: attr[1] as string,
      value: attr[2] as string,
    })),
  )
}

const isLocal = (value: string) => !/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value)

describe('site/index.html', () => {
  it('has a title and a meta description', () => {
    expect(/<title>[^<]{10,}<\/title>/.test(html)).toBe(true)
    expect(/<meta name="description" content="[^"]{50,}">/.test(html)).toBe(true)
    expect(/<html lang="[a-z-]+"/.test(html)).toBe(true)
  })

  it('has a social preview whose image is a 1200 by 630 PNG that the site serves', () => {
    const property = (name: string) =>
      new RegExp(`<meta (?:property|name)="${name}" content="([^"]+)">`).exec(html)?.[1]
    for (const name of ['og:title', 'og:description', 'og:type', 'og:image:alt']) {
      expect(property(name), name).toBeTruthy()
    }
    expect(property('og:url')).toBe('https://pharos.foo/')
    expect(property('twitter:card')).toBe('summary_large_image')
    const image = property('og:image') ?? ''
    expect(image).toMatch(/^https:\/\/pharos\.foo\/img\/[\w-]+\.png$/)
    const png = readFileSync(join(root, 'site', new URL(image).pathname))
    expect(png.toString('latin1', 1, 4)).toBe('PNG')
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630])
    expect(read('src', 'routes', '__root.tsx')).toContain(image)
  })

  it('points every local src, srcset and href at a file that exists', () => {
    const missing: string[] = []
    for (const { value } of urls().filter(({ value }) => isLocal(value))) {
      const path = value.split('#')[0] as string
      const local = fromImageBuild[path] ?? join('site', path)
      if (!existsSync(join(root, local))) missing.push(`${value} -> ${local}`)
    }
    expect(missing).toEqual([])
    expect(urls().filter(({ value }) => isLocal(value)).length).toBeGreaterThan(3)
  })

  it('links every in-page anchor to an id on the page', () => {
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]))
    const missing = urls()
      .filter(({ value }) => value.startsWith('#') && value.length > 1)
      .filter(({ value }) => !ids.has(value.slice(1)))
    expect(missing).toEqual([])
  })

  it('gives every image alt text; only an image inside a labelled link may have an empty one', () => {
    const images = [...html.matchAll(/<img\b[^>]*>/g)]
    expect(images.length).toBeGreaterThan(0)
    for (const image of images) {
      const tag = image[0]
      const alt = /\balt="([^"]*)"/.exec(tag)
      expect(alt, `no alt attribute: ${tag}`).not.toBeNull()
      if ((alt?.[1] ?? '') === '') {
        const before = html.slice(0, image.index)
        const anchor = before.lastIndexOf('<a ')
        const anchorEnd = before.lastIndexOf('</a>')
        const inLabelledLink =
          anchor > anchorEnd &&
          /aria-label="[^"]+"/.test(before.slice(anchor, before.indexOf('>', anchor)))
        expect(inLabelledLink, `empty alt outside a labelled link: ${tag}`).toBe(true)
      }
    }
  })

  it('shows the gallery only when it holds images', () => {
    const gallery = /<section[^>]*id="screens"([^>]*)>([\s\S]*?)<\/section>/.exec(html)
    expect(gallery).not.toBeNull()
    const hidden = /\bhidden\b/.test(gallery?.[1] ?? '')
    const images = (gallery?.[2] ?? '').match(/<img\b/g)?.length ?? 0
    expect(hidden ? images === 0 : images > 0).toBe(true)
  })

  it('loads nothing from another origin: no script, no font, no stylesheet, no image', () => {
    const external = urls().filter(({ value }) => /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(value))
    const loaded = external.filter(({ tag, attribute }) => tag !== 'a' || attribute !== 'href')
    expect(loaded).toEqual([])
    expect(html).not.toMatch(/<script\b/i)
    expect(html).not.toMatch(/\sstyle="/i)
    expect(html).not.toMatch(/<style\b/i)
    expect(html).not.toMatch(/\son[a-z]+="/i)
    expect(html).not.toMatch(/<link\b[^>]*rel="(preconnect|dns-prefetch|preload)"/i)
    expect(css).not.toMatch(/@import|url\(\s*['"]?(https?:)?\/\//i)
    expect(css).not.toMatch(/@font-face/)
  })

  it('shows the Docker quick start exactly as docs/operations.md does', () => {
    const operations = read('docs', 'operations.md')
    const fence = /```sh\n( {2}docker build -t pharos \.\n[\s\S]*?)\n {2}```/.exec(operations)
    if (fence?.[1] === undefined) throw new Error('docs/operations.md lost its docker run block')
    const documented = fence[1]
      .split('\n')
      .map((line) => line.slice(2))
      .join('\n')
    expect(codeBlock('quick-start-docker')).toBe(documented)
  })

  it('shows the compose quick start exactly as the README does', () => {
    const readme = read('README.md')
    const fence =
      /<!-- quick-start:begin -->\n```sh\n([\s\S]*?)\n```\n<!-- quick-start:end -->/.exec(readme)
    expect(fence, 'the README lost its quick-start markers').not.toBeNull()
    expect(codeBlock('quick-start-compose')).toBe(fence?.[1])
  })

  it('links to the public repository and names the published image as the documentation does', () => {
    const repository = 'https://github.com/christhompsontldr/pharos'
    const links = urls().filter(({ value }) => /^https?:/.test(value))
    expect(links.map(({ value }) => value)).toEqual([repository, repository, repository])
    expect(read('README.md')).toContain(`\`\`\`sh\n${codeBlock('quick-start-clone')}\n\`\`\``)
    const image = 'ghcr.io/christhompsontldr/pharos:<version>'
    expect(decode(html)).toContain(image)
    expect(read('docs', 'operations.md')).toContain(image)
  })

  it('names only settings the documentation defines', () => {
    const docs = read('README.md') + read('docs', 'operations.md')
    const names = new Set(html.match(/PHAROS_[A-Z0-9_]+/g) ?? [])
    expect(names.size).toBeGreaterThan(5)
    for (const name of names) expect(docs, name).toContain(name)
  })

  it('says it is independent of DBOS, Inc. and that it is MIT licensed', () => {
    expect(html).toContain('an independent project, not made or endorsed by DBOS, Inc.')
    expect(html).toContain('MIT license')
    expect(read('LICENSE')).toMatch(/^MIT License/)
  })

  it('states the supported versions the code enforces', () => {
    const { min, max } = supportedSchemaVersions
    const reads = `${min} to ${max}`
    const actions = `${firstActionSchema} to ${max}`
    expect(read('docs', 'operations.md')).toContain(`${reads} for reads; ${actions} for actions`)
    expect(html).toContain(`<td class="num">${reads}</td>`)
    expect(html).toContain(`<td class="num">${actions}</td>`)
    expect(read('site', 'CLAIMS.md')).toContain(`reads: ${reads}; actions: ${actions}`)
    expect(html).toContain('15 to 19')
  })
})

describe('the site image', () => {
  const nginx = read('site', 'nginx.conf')
  const dockerfile = read('site', 'Dockerfile')

  it('serves plain files with nginx on port 80', () => {
    expect(dockerfile).toMatch(/^FROM nginx:[\w.-]+-alpine@sha256:[0-9a-f]{64}$/m)
    expect(dockerfile).toContain('EXPOSE 80')
    expect(nginx).toContain('listen 80;')
    expect(nginx).toContain('gzip on;')
  })

  it('caches images and sets the security headers without an inline script', () => {
    expect(nginx).toMatch(/location \/img\/ \{\s*expires 30d;/)
    for (const header of ['X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy']) {
      expect(nginx).toContain(header)
    }
    const csp = /add_header (Content-Security-Policy(?:-Report-Only)?) "([^"]+)"/.exec(nginx)
    const policy = csp?.[2] ?? ''
    expect(policy).toContain("default-src 'self'")
    expect(policy).toContain("img-src 'self' data:")
    expect(policy).toContain("frame-ancestors 'none'")
    expect(policy).not.toContain('unsafe-inline')
  })

  it('copies the logo from public/ and every file the page needs', () => {
    expect(dockerfile).toContain('COPY public/pharos-mark.svg public/pharos-mark-dark.svg')
    expect(dirname(join(root, 'site', 'Dockerfile'))).toBe(join(root, 'site'))
  })
})
