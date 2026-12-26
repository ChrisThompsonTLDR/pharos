import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, posix, resolve } from 'node:path'
import { Check, Copy, Link } from 'lucide-react'
import { Marked, type Token, type Tokens } from 'marked'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

export type Page = { source: string; file: string; title: string }
export type BuildOptions = { root: string; outDir: string; version: string; css?: boolean }

const siteUrl = 'https://pharos.foo/'

const icon = (component: typeof Copy, size: number) =>
  renderToStaticMarkup(createElement(component, { size, 'aria-hidden': true }))

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function headingSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-')
}

function plainText(tokens: Token[] | undefined): string {
  return (tokens ?? [])
    .map((token) => {
      const inner = token as { tokens?: Token[]; text?: string; raw: string }
      if (inner.tokens && token.type !== 'codespan') return plainText(inner.tokens)
      return inner.text ?? inner.raw
    })
    .join('')
}

function headingIds(tokens: Token[]): string[] {
  const seen = new Map<string, number>()
  return tokens
    .filter((token): token is Tokens.Heading => token.type === 'heading')
    .map((heading) => {
      const slug = headingSlug(plainText(heading.tokens))
      const count = seen.get(slug) ?? 0
      seen.set(slug, count + 1)
      return count === 0 ? slug : `${slug}-${count}`
    })
}

function pageList(root: string): { source: string; file: string }[] {
  const docs = join(root, 'docs')
  const names = existsSync(docs)
    ? readdirSync(docs, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => entry.name)
        .sort()
    : []
  const orderFile = join(docs, 'order.txt')
  const ordered = existsSync(orderFile)
    ? readFileSync(orderFile, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '' && !line.startsWith('#'))
    : []
  for (const name of ordered) {
    if (!names.includes(name)) {
      throw new Error(`docs/order.txt names ${name}, which is not a Markdown file in docs/`)
    }
  }
  const sorted = [...new Set([...ordered, ...names])]
  const pages = [
    ...(existsSync(join(root, 'README.md')) ? [{ source: 'README.md', file: 'index.html' }] : []),
    ...sorted.map((name) => ({ source: `docs/${name}`, file: `${basename(name, '.md')}.html` })),
  ]
  const files = new Set<string>()
  for (const page of pages) {
    if (files.has(page.file)) {
      throw new Error(`${page.source} would overwrite ${page.file}: two pages have the same name`)
    }
    files.add(page.file)
  }
  return pages
}

const script = `document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-copy]')
  if (!button) return
  const code = button.parentElement.querySelector('code')
  await navigator.clipboard.writeText(code.textContent)
  button.dataset.copied = 'true'
  const status = button.querySelector('[data-status]')
  status.textContent = 'Copied'
  setTimeout(() => {
    delete button.dataset.copied
    status.textContent = ''
  }, 1500)
})
`

function layout(
  page: Page,
  pages: Page[],
  body: string,
  version: string,
  stylesheet: boolean,
): string {
  const nav = pages
    .map((entry) =>
      entry.file === page.file
        ? `<a href="${entry.file}" class="block rounded-md bg-zinc-200 px-3 py-1.5 font-medium text-zinc-900 dark:bg-zinc-800 dark:text-zinc-50" aria-current="page">${escapeHtml(entry.title)}</a>`
        : `<a href="${entry.file}" class="block rounded-md px-3 py-1.5 text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-900">${escapeHtml(entry.title)}</a>`,
    )
    .join('\n          ')
  // main carries 0.0.0 in package.json; only a release sets a version, so a build of main names none.
  const release = version === '0.0.0' ? undefined : `v${escapeHtml(version)}`
  const title = page.source === 'README.md' ? 'Pharos documentation' : `${page.title} - Pharos`
  const description =
    page.source === 'README.md'
      ? 'How to run, configure and operate Pharos, a self-hosted web UI for DBOS Transact workflows.'
      : `${page.title}: documentation of Pharos, a self-hosted web UI for DBOS Transact workflows.`
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <link rel="icon" type="image/svg+xml" href="brand/pharos-mark.svg" media="(prefers-color-scheme: light)">
  <link rel="icon" type="image/svg+xml" href="brand/pharos-mark-dark.svg" media="(prefers-color-scheme: dark)">
  <title>${escapeHtml(title)}${release === undefined ? '' : ` ${release}`}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="Pharos">
  <meta property="og:url" content="${siteUrl}docs/${page.file === 'index.html' ? '' : page.file}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:image" content="${siteUrl}img/social-card.png">
  <meta property="og:image:type" content="image/png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="The Pharos lighthouse and the line Every DBOS workflow, in one view, next to the workflow list of the app.">
  <meta name="twitter:card" content="summary_large_image">
${stylesheet ? '  <link rel="stylesheet" href="docs.css">\n' : ''}</head>
<body class="bg-white text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
  <header class="flex items-center justify-between border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
    <a href="index.html" class="flex items-center gap-2 text-lg font-semibold"><picture><source srcset="brand/pharos-mark-dark.svg" media="(prefers-color-scheme: dark)"><img src="brand/pharos-mark.svg" alt="" width="28" height="28"></picture><span>Pharos documentation</span></a>
${release === undefined ? '' : `    <span class="rounded-full border border-zinc-300 px-3 py-0.5 text-sm dark:border-zinc-700">${release}</span>\n`}  </header>
  <div class="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-6 lg:flex-row">
    <aside class="lg:w-64 lg:shrink-0">
      <nav aria-label="Pages" class="space-y-1 text-sm lg:sticky lg:top-6">
          ${nav}
      </nav>
    </aside>
    <main class="doc">
${body}
    </main>
  </div>
  <footer class="border-t border-zinc-200 px-4 py-4 text-center text-sm text-zinc-600 dark:border-zinc-800 dark:text-zinc-400">Pharos documentation${release === undefined ? '' : `, version ${release}`}</footer>
  <script>
${script}  </script>
</body>
</html>
`
}

type Context = {
  root: string
  pages: { source: string; file: string }[]
  ids: Map<string, Set<string>>
}

function resolveLink(href: string, from: string, context: Context): string | { text: true } {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return href
  const [path = '', fragment] = href.split('#')
  const hash = fragment ? `#${fragment}` : ''
  if (path === '') {
    if (fragment && !context.ids.get(from)?.has(fragment)) {
      throw new Error(`${from}: the link ${href} names a heading the page does not have`)
    }
    return hash
  }
  const target = posix.normalize(posix.join(dirname(from), decodeURI(path)))
  const page = context.pages.find((entry) => entry.source === target)
  if (page) {
    if (fragment && !context.ids.get(page.source)?.has(fragment)) {
      throw new Error(
        `${from}: the link ${href} names #${fragment}, which ${target} has no heading for`,
      )
    }
    return `${page.file}${hash}`
  }
  if (!target.startsWith('..') && existsSync(join(context.root, target))) return { text: true }
  throw new Error(`${from}: the link ${href} points at ${target}, which does not exist`)
}

function renderPage(source: string, text: string, context: Context, ids: string[]): string {
  const queue = [...ids]
  const marked = new Marked({
    renderer: {
      heading({ tokens, depth }) {
        const id = queue.shift() as string
        const inner = this.parser.parseInline(tokens)
        return `<h${depth} id="${id}" class="group">${inner} <a href="#${id}" class="anchor ml-2 inline-block align-middle opacity-0 focus:opacity-100 group-hover:opacity-100" aria-label="Link to this section">${icon(Link, 16)}</a></h${depth}>\n`
      },
      code({ text: code, lang }) {
        const language = (lang ?? '').split(/\s/)[0] ?? ''
        const className = language ? ` class="language-${escapeHtml(language)}"` : ''
        return `<div class="relative"><button type="button" data-copy aria-label="Copy the code to the clipboard" class="absolute top-2 right-2 inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white p-1.5 text-zinc-700 hover:bg-zinc-100 data-[copied]:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:data-[copied]:border-zinc-100">${icon(Copy, 16)}<span class="hidden data-[copied]:inline">${icon(Check, 16)}</span><span data-status class="sr-only" aria-live="polite"></span></button><pre><code${className}>${escapeHtml(code)}</code></pre></div>\n`
      },
      link({ href, tokens }) {
        const inner = this.parser.parseInline(tokens)
        const resolved = resolveLink(href, source, context)
        if (typeof resolved !== 'string') return `<span class="repo-file">${inner}</span>`
        const external = /^[a-z][a-z0-9+.-]*:/i.test(resolved)
        return `<a href="${escapeHtml(resolved)}"${external ? ' rel="noopener noreferrer"' : ''}>${inner}</a>`
      },
    },
  })
  return marked.parse(text, { async: false })
}

export function buildDocs(options: BuildOptions): { pages: Page[] } {
  const { root, outDir, version } = options
  const list = pageList(root)
  const lexer = new Marked()
  const lexed = new Map<string, { text: string; ids: string[]; tokens: Token[] }>()
  const ids = new Map<string, Set<string>>()
  for (const entry of list) {
    const text = readFileSync(join(root, entry.source), 'utf8')
    const tokens = lexer.lexer(text)
    const found = headingIds(tokens)
    lexed.set(entry.source, { text, ids: found, tokens })
    ids.set(entry.source, new Set(found))
  }
  const context: Context = { root, pages: list, ids }
  const pages: Page[] = list.map((entry) => {
    const h1 = (lexed.get(entry.source)?.tokens ?? []).find(
      (token): token is Tokens.Heading => token.type === 'heading' && token.depth === 1,
    )
    return { ...entry, title: h1 ? plainText(h1.tokens) : basename(entry.source, '.md') }
  })

  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  const stylesheet = options.css !== false
  for (const page of pages) {
    const entry = lexed.get(page.source) as { text: string; ids: string[] }
    const rendered = renderPage(page.source, entry.text, context, entry.ids)
    const body =
      page.source === 'README.md'
        ? rendered.replaceAll('public/pharos-', 'brand/pharos-').replaceAll('"site/img/', '"img/')
        : rendered
    writeFileSync(join(outDir, page.file), layout(page, pages, body, version, stylesheet))
  }
  mkdirSync(join(outDir, 'brand'), { recursive: true })
  for (const name of ['pharos-mark.svg', 'pharos-mark-dark.svg']) {
    cpSync(join(root, 'public', name), join(outDir, 'brand', name))
  }
  const readme = lexed.get('README.md')?.text ?? ''
  for (const [, name] of readme.matchAll(/"site\/img\/([\w-]+\.png)"/g)) {
    cpSync(join(root, 'site/img', name as string), join(outDir, 'img', name as string))
  }
  if (stylesheet) {
    compileStyles(outDir)
  }
  return { pages }
}

function compileStyles(outDir: string): void {
  const require = createRequire(import.meta.url)
  const cli = join(dirname(require.resolve('@tailwindcss/cli/package.json')), 'dist/index.mjs')
  const tailwind = join(dirname(require.resolve('tailwindcss/package.json')), 'index.css')
  const components = readFileSync(join(import.meta.dirname, 'docs-site/docs.css'), 'utf8')
  const wrapper = join(outDir, '.docs-build.css')
  writeFileSync(wrapper, `@import "${tailwind}" source(none);\n@source "${outDir}";\n${components}`)
  try {
    execFileSync(
      process.execPath,
      [cli, '-i', wrapper, '-o', join(outDir, 'docs.css'), '--minify'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
  } finally {
    rmSync(wrapper, { force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const root = resolve(import.meta.dirname, '..')
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    version: string
  }
  const outDir = join(root, '.docs-site')
  const { pages } = buildDocs({ root, outDir, version: manifest.version })
  console.log(`built ${pages.length} pages of version v${manifest.version} into .docs-site`)
}
