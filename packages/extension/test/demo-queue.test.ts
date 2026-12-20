// Milestone 6's done-when on the demo app, end to end except the browser: a
// copy of the demo runs under its own Vite dev server, annotations are added
// for every stamped element through the helper, and the test checks they are
// all found again after a reload, after an edit that shifts every line in a
// file, and after the helper restarts, with retried adds making no duplicates.
// Pages are rendered with React's server renderer and read with the test DOM.

import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { startHelper, type RunningHelper } from '@annotate/helper'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer, type ViteDevServer } from 'vite'
import WsWebSocket from 'ws'
import { HelperConnection } from '../src/helper-client.ts'
import { anchorFor, locate, type Anchor, type AnchorState, type DomAdapter } from '../src/queue/anchors.ts'
import { newAnnotationId } from '../src/queue/ids.ts'
import { buildAddParams } from '../src/queue/payload.ts'
import { QueueSync } from '../src/queue/sync.ts'
import { FakeElement, parseHtml } from './support/dom.ts'

const demo = path.resolve(import.meta.dirname, '../../../apps/demo')
const ORIGIN = `chrome-extension://${'e'.repeat(32)}`

let root = ''
let vite: ViteDevServer
let helper: RunningHelper
let client: HelperConnection
let token = ''

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'annotate-demo-queue-')))
  for (const name of ['src', 'index.html', 'vite.config.ts', 'package.json', 'tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json']) {
    await cp(path.join(demo, name), path.join(root, name), { recursive: true })
  }
  await symlink(path.join(demo, 'node_modules'), path.join(root, 'node_modules'), 'junction')
  vite = await createServer({ root, logLevel: 'error', server: { middlewareMode: true, ws: false } })
  helper = await startHelper({ root, portRange: { first: 0, last: 0 }, git: async () => null })
  client = await open(helper)
  token = (await client.call<{ token: string }>('pair', { code: helper.pairing.newCode().code })).token
})

after(async () => {
  client?.close()
  await helper?.close()
  await vite?.close()
  if (root) await rm(root, { recursive: true, force: true })
})

function open(running: RunningHelper) {
  return HelperConnection.open(running.port, { socketFactory: (url) => new WsWebSocket(url, { origin: ORIGIN }) as unknown as WebSocket })
}

async function renderPage() {
  // A fresh module graph, as a reload in the browser would load.
  vite.moduleGraph.invalidateAll()
  const { App } = (await vite.ssrLoadModule('/src/App.tsx')) as { App: ComponentType }
  const page = parseHtml(renderToStaticMarkup(createElement(App)))
  return { page, dom: adapter(page) }
}

function adapter(page: FakeElement): DomAdapter<FakeElement> {
  const all = () => page.all()
  const text = (node: FakeElement): string => node.text + node.children.map(text).join('')
  return {
    body: () => all().find((n) => n.tag === 'body') ?? null,
    tag: (n) => n.tag,
    parent: (n) => n.parent,
    children: (n) => n.children,
    attr: (n, name) => n.attributes.get(name) ?? null,
    text,
    byStamp: (stamp) => all().filter((n) => n.attributes.get('data-ann-loc') === stamp),
    byId: (id) => all().filter((n) => n.attributes.get('id') === id),
    byTag: (tag) => all().filter((n) => n.tag === tag),
  }
}

function tally(states: AnchorState[]) {
  return { found: states.filter((s) => s === 'found').length, moved: states.filter((s) => s === 'moved').length, lost: states.filter((s) => s === 'lost').length }
}

describe('annotation queue on the demo app', () => {
  const added: Array<{ id: string; anchor: Anchor; text: string }> = []

  test('every stamped element can be queued; the helper checks each stamp and files it under its route', async () => {
    const { page, dom } = await renderPage()
    const stamped = page.all().filter((n) => n.attributes.has('data-ann-loc'))
    assert.ok(stamped.length >= 80, `expected the demo's stamped elements, found ${stamped.length}`)
    const sync = new QueueSync(memoryStore())
    for (const node of stamped) {
      const anchor = anchorFor(dom, node)
      const id = newAnnotationId()
      const params = buildAddParams({
        id,
        text: `Check <${node.tag}>`,
        route: '/',
        described: { pickId: 1, url: 'http://localhost:5173/', viewport: { width: 1280, height: 800 }, tag: node.tag, text: dom.text(node), disabled: false, anchor },
        styles: null,
        proposed: [],
      })
      const { failure } = await sync.submit(helper.projectId, { kind: 'add', id, params, at: Date.now() }, (m, p) => client.call(m, p))
      assert.equal(failure, null)
      added.push({ id, anchor, text: dom.text(node) })
    }
    const view = await sync.view(helper.projectId)
    assert.equal(view.items.length, stamped.length)
    const withSource = view.items.filter((i) => i.annotation.targets[0]?.source?.grade === 'exact')
    assert.equal(withSource.length, stamped.length, 'the helper verified every stamp')
  })

  test('after a reload every annotation is found again', async () => {
    const { dom } = await renderPage()
    assert.deepEqual(tally(added.map((a) => locate(dom, a.anchor).state)), { found: added.length, moved: 0, lost: 0 })
  })

  test('after an edit shifts every line in a file, the old stamps miss and the paths still find them', async () => {
    const file = path.join(root, 'src/components/plan-card.tsx')
    const before = await readFile(file, 'utf8')
    await writeFile(file, `// A comment that moves every line down.\n\n${before}`)
    const { dom } = await renderPage()
    const inCard = added.filter((a) => a.anchor.stamp?.startsWith('src/components/plan-card.tsx:'))
    assert.ok(inCard.length > 0)
    for (const a of inCard) assert.equal(dom.byStamp(a.anchor.stamp!).length, 0, `${a.anchor.stamp} should no longer exist`)
    assert.deepEqual(tally(added.map((a) => locate(dom, a.anchor).state)), { found: added.length, moved: 0, lost: 0 })
    await writeFile(file, before)
  })

  test('after the helper restarts, the queue is the same and retried adds make no duplicates', async () => {
    client.close()
    await helper.close()
    helper = await startHelper({ root, portRange: { first: 0, last: 0 }, git: async () => null })
    client = await open(helper)
    await client.call('hello', { token })

    const listed = await client.call<{ annotations: Array<{ id: string; status: string }> }>('queue.list')
    assert.equal(listed.annotations.length, added.length)
    assert.ok(listed.annotations.every((a) => a.status === 'open'))

    const first = added[0]!
    const retry = await client.call<{ created: boolean }>('queue.add', {
      id: first.id,
      request: { text: 'retry' },
      page: { url: 'http://localhost:5173/', route: '/' },
      targets: [{ tag: 'div', anchor: first.anchor }],
    })
    assert.equal(retry.created, false)
    assert.equal((await readdir(path.join(root, '.annotate', 'annotations'))).length, added.length)
  })
})

function memoryStore() {
  const data = new Map<string, unknown>()
  return { get: async (key: string) => structuredClone(data.get(key)), set: async (key: string, value: unknown) => void data.set(key, structuredClone(value)) }
}
