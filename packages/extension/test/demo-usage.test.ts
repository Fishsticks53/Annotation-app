// Milestone 8's done-when on the demo app, end to end except the browser and
// React itself: a copy of the demo runs under a real Vite dev server, and for
// every component element in its source (<Button>, <PlanCard>, ...) the test
// builds the stack React 19 would capture where that element is created,
// pointing at the position of its jsxDEV call in the module Vite serves. The
// content script's mapping fetches that module over HTTP, reads its inline
// source map and maps the frame back; the helper must then place it exactly
// on the component element in the .tsx file. Shared components are counted,
// and an element a library added inside a stamped one maps to that ancestor.
//
// Not covered here: real React fibers in a real Chrome, which the test machine
// does not have.

import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, readdir, realpath, rm, symlink } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { resolveWithSharedUse, verifyOwners } from '@annotate/helper'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer, type ViteDevServer } from 'vite'
import { gradeFor } from '../src/content/layers.ts'
import { clearSourceMapCache, closestStamped, mapOwners, type StampSearchElement } from '../src/content/owners.ts'
import { FakeElement, parseHtml } from './support/dom.ts'

const demo = path.resolve(import.meta.dirname, '../../../apps/demo')

let root = ''
let vite: ViteDevServer
let origin = ''

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'annotate-demo-usage-')))
  for (const name of ['src', 'index.html', 'vite.config.ts', 'package.json', 'tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json']) {
    await cp(path.join(demo, name), path.join(root, name), { recursive: true })
  }
  await symlink(path.join(demo, 'node_modules'), path.join(root, 'node_modules'), 'junction')
  vite = await createServer({ root, logLevel: 'error', server: { host: '127.0.0.1', port: 0, strictPort: false, ws: false } })
  await vite.listen()
  origin = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}`
})

after(async () => {
  await vite?.close()
  if (root) await rm(root, { recursive: true, force: true })
})

/** Every .tsx file under src, project-relative. */
async function sourceFiles(): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string) => {
    for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`
      if (entry.isDirectory()) await walk(rel)
      else if (entry.name.endsWith('.tsx')) out.push(rel)
    }
  }
  await walk('src')
  return out.sort()
}

/** 1-based line and column of each match's start. */
function positions(text: string, pattern: RegExp): Array<{ name: string; line: number; column: number }> {
  const out: Array<{ name: string; line: number; column: number }> = []
  for (const match of text.matchAll(pattern)) {
    const before = text.slice(0, match.index)
    const line = before.split('\n').length
    out.push({ name: match[1]!, line, column: match.index! - before.lastIndexOf('\n') })
  }
  return out
}

function reactStack(frame: string): string {
  return [
    'Error: react-stack-top-frame',
    `    at exports.jsxDEV (${origin}/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=0:250:30)`,
    `    at ${frame}`,
    `    at Object.react_stack_bottom_frame (${origin}/node_modules/.vite/deps/react-dom_client.js?v=0:18509:20)`,
  ].join('\n')
}

const fetchText = async (url: string) => {
  const response = await fetch(url)
  return response.ok ? response.text() : null
}

describe('usage sites on the demo app', () => {
  test('every component element maps from the served module back to its tag, and the helper places it exactly', async () => {
    clearSourceMapCache()
    let checked = 0
    for (const file of await sourceFiles()) {
      if (file === 'src/main.tsx') continue // createRoot().render(), not a component's render
      const source = await readFile(path.join(root, file), 'utf8')
      // Component tags in the source; generics such as useState<Plan> follow a name and are skipped.
      const expected = positions(source, /(?<![\w$.])<([A-Z][\w$.]*)/g)
      if (expected.length === 0) continue
      const served = await fetchText(`${origin}/${file}`)
      assert.ok(served, `${file} is served`)
      const calls = positions(served, /\b_jsxDEV\(([A-Z][\w$.]*)\s*,/g)
      assert.equal(calls.length, expected.length, `${file}: one jsxDEV call per component tag`)

      const owners = calls.map((call) => ({ name: call.name, stack: reactStack(`Parent (${origin}/${file}:${call.line}:${call.column})`) }))
      const candidates = await mapOwners(owners, { origin, base: '/', fetchText })
      // mapOwners keeps at most 8; check them in batches so every element is covered.
      const mapped = []
      for (let i = 0; i < owners.length; i += 8) {
        mapped.push(...(await mapOwners(owners.slice(i, i + 8), { origin, base: '/', fetchText })))
      }
      assert.deepEqual(candidates, mapped.slice(0, 8))
      assert.deepEqual(
        mapped.map((c) => `${c.file}:${c.line}:${c.column}`),
        expected.map((e) => `${file}:${e.line}:${e.column}`),
        `${file}: mapped frames land on the component tags`,
      )

      for (let i = 0; i < mapped.length; i++) {
        const sites = await verifyOwners(root, [mapped[i]])
        assert.deepEqual(
          sites.map((s) => ({ file: s.file, line: s.line, column: s.column, name: s.name, grade: s.grade })),
          [{ file, line: expected[i]!.line, column: expected[i]!.column, name: expected[i]!.name, grade: 'likely' }],
        )
        checked++
      }
    }
    assert.ok(checked >= 15, `checked ${checked} component elements`)
  })

  test('a button inside the shared Button component shows its usage site and that Button is used in 3 places', async () => {
    const buttonFile = 'src/components/ui/button.tsx'
    const buttonSource = await readFile(path.join(root, buttonFile), 'utf8')
    const host = positions(buttonSource, /<(button)\b/g)[0]!
    const location = await resolveWithSharedUse(root, `${buttonFile}:${host.line}:${host.column}`)
    assert.equal(location.component, 'Button')
    assert.equal(location.sharedUse?.count, 3)
    assert.deepEqual(location.sharedUse?.sites.map((s) => s.file), [
      'src/components/newsletter.tsx',
      'src/components/plan-card.tsx',
      'src/components/site-header.tsx',
    ])

    // The Button rendered by the newsletter form: React's owner for the <button> is that Button.
    const newsletter = await readFile(path.join(root, 'src/components/newsletter.tsx'), 'utf8')
    const usage = positions(newsletter, /<(Button)\b/g)[0]!
    const served = (await fetchText(`${origin}/src/components/newsletter.tsx`))!
    const call = positions(served, /\b_jsxDEV\((Button)\s*,/g)[0]!
    const [candidate] = await mapOwners([{ name: 'Button', stack: reactStack(`Newsletter (${origin}/src/components/newsletter.tsx:${call.line}:${call.column})`) }], {
      origin,
      base: '/',
      fetchText,
    })
    const [site] = await verifyOwners(root, [candidate])
    assert.deepEqual(site, { file: 'src/components/newsletter.tsx', line: usage.line, column: usage.column, name: 'Button', component: 'Newsletter', grade: 'likely' })

    // PlanCard renders three times on the page from one line, but is used in one place in the code: not shared.
    const planCardSource = await readFile(path.join(root, 'src/components/plan-card.tsx'), 'utf8')
    const firstHost = positions(planCardSource, /<([a-z]+)\b/g)[0]!
    const planCard = await resolveWithSharedUse(root, `src/components/plan-card.tsx:${firstHost.line}:${firstHost.column}`)
    assert.equal(planCard.sharedUse?.count, 1)
  })

  test('an element a library adds inside a stamped element maps to that ancestor, graded likely', async () => {
    vite.moduleGraph.invalidateAll()
    const { App } = (await vite.ssrLoadModule('/src/App.tsx')) as { App: ComponentType }
    const page = parseHtml(renderToStaticMarkup(createElement(App)))
    const stamped = page.all().filter((n) => n.attributes.has('data-ann-loc'))
    assert.ok(stamped.length > 50)
    for (const parent of stamped.slice(0, 20)) {
      // What a library or dangerouslySetInnerHTML would add: an element with no stamp.
      const added = new FakeElement('span')
      parent.append(added)
      const found = closestStamped(searchable(added), 'data-ann-loc')
      assert.equal(found?.node, parent)
      const location = await resolveWithSharedUse(root, parent.attributes.get('data-ann-loc'))
      assert.equal(location.tag, parent.tag)
      assert.equal(gradeFor(false, location.grade), 'likely')
    }
  })
})

interface Searchable extends StampSearchElement {
  node: FakeElement
}

function searchable(node: FakeElement): Searchable {
  return {
    node,
    closest(selector: string) {
      const attribute = selector.slice(1, -1)
      for (let current: FakeElement | null = node; current; current = current.parent) {
        if (current.attributes.has(attribute)) return searchable(current)
      }
      return null
    },
    getRootNode: () => ({}),
  }
}
