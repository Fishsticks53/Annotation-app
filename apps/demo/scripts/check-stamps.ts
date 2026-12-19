/**
 * Milestone 1 check, run with `pnpm --filter @annotate/demo check:stamps`.
 *
 * 1. Renders the demo through the Vite dev pipeline and checks that every host
 *    element carries data-ann-loc, and that each stamp points at a line and
 *    column in the source file where that very tag opens.
 * 2. Runs a production build and checks that no stamp reaches the output.
 */
import { readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { build, createServer } from 'vite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ATTR = 'data-ann-loc'
const failures: string[] = []

async function checkDev(): Promise<void> {
  const server = await createServer({ root, logLevel: 'error', server: { middlewareMode: true, ws: false } })
  try {
    const { App } = (await server.ssrLoadModule('/src/App.tsx')) as { App: ComponentType }
    const html = renderToStaticMarkup(createElement(App))
    const sources = new Map<string, string[]>()
    let total = 0

    for (const match of html.matchAll(/<([a-z][a-z0-9-]*)(\s[^>]*)?>/g)) {
      total++
      const tag = match[1]!
      const loc = new RegExp(`\\s${ATTR}="([^"]*)"`).exec(match[2] ?? '')?.[1]
      if (!loc) {
        failures.push(`<${tag}> has no ${ATTR}`)
        continue
      }
      const [, file, line, column] = /^(.*):(\d+):(\d+)$/.exec(loc) ?? []
      if (!file) {
        failures.push(`<${tag}> has a malformed stamp: ${loc}`)
        continue
      }
      if (!sources.has(file)) sources.set(file, (await readFile(path.join(root, file), 'utf8')).split('\n'))
      const text = sources.get(file)![Number(line) - 1] ?? ''
      if (!new RegExp(`^<${tag}(?:[\\s/>]|$)`).test(text.slice(Number(column) - 1))) {
        failures.push(`<${tag}> stamp ${loc} points at: ${JSON.stringify(text.trim())}`)
      }
    }
    console.log(`dev: ${total} host elements rendered from ${sources.size} files`)
    if (total === 0) failures.push('dev: nothing rendered')
  } finally {
    await server.close()
  }
}

async function checkBuild(): Promise<void> {
  const outDir = path.join(tmpdir(), `annotate-demo-build-${process.pid}`)
  try {
    await build({ root, logLevel: 'error', build: { outDir, emptyOutDir: true } })
    const files = await readdir(outDir, { recursive: true, withFileTypes: true })
    let checked = 0
    for (const entry of files) {
      if (!entry.isFile() || !/\.(js|html|css)$/.test(entry.name)) continue
      checked++
      const text = await readFile(path.join(entry.parentPath, entry.name), 'utf8')
      if (text.includes(ATTR) || text.includes('alt-click-log')) {
        failures.push(`build: ${entry.name} contains annotate output`)
      }
    }
    console.log(`build: ${checked} output files checked`)
  } finally {
    await rm(outDir, { recursive: true, force: true })
  }
}

await checkDev()
await checkBuild()

if (failures.length > 0) {
  console.error(failures.map((f) => `FAIL ${f}`).join('\n'))
  process.exit(1)
}
console.log('ok: every host element is stamped at its own tag, and the build has no stamps')
