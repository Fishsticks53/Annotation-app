import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { startHelper, type RunningHelper } from '@annotate/helper'
import WsWebSocket from 'ws'
import { HelperConnection } from '../src/helper-client.ts'
import { newAnnotationId, newOpId } from '../src/queue/ids.ts'
import { QueueSync, type HelperCall, type KeyValueStore } from '../src/queue/sync.ts'
import type { AddParams, OutboxOp } from '../src/queue/types.ts'

// The extension's queue code against a real helper: the done-when of
// milestone 6 is that add, list and status survive reloads, route changes and
// helper restarts, with no duplicates on retry. Chrome's storage is replaced
// by a Map, which is what chrome.storage.local is to this code.

const ORIGIN = `chrome-extension://${'d'.repeat(32)}`
const asExtension = (url: string) => new WsWebSocket(url, { origin: ORIGIN }) as unknown as WebSocket

const helpers: RunningHelper[] = []
const sockets: HelperConnection[] = []
after(async () => {
  for (const socket of sockets) socket.close()
  await Promise.all(helpers.map((h) => h.close()))
})

async function makeRoot() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'annotate-queue-')))
  await mkdir(path.join(root, 'src'))
  await writeFile(path.join(root, 'src/App.tsx'), 'export function App() {\n  return (\n    <main>\n      <h1>Pricing</h1>\n    </main>\n  )\n}\n')
  return root
}

async function start(root: string) {
  const helper = await startHelper({ root, portRange: { first: 0, last: 0 }, git: async () => null })
  helpers.push(helper)
  return helper
}

async function connectPaired(helper: RunningHelper, token?: string): Promise<{ live: HelperConnection; token: string }> {
  const live = await HelperConnection.open(helper.port, { socketFactory: asExtension })
  sockets.push(live)
  if (token) {
    await live.call('hello', { token })
    return { live, token }
  }
  const { code } = helper.pairing.newCode()
  const paired = await live.call<{ token: string }>('pair', { code })
  return { live, token: paired.token }
}

function memoryStore(): KeyValueStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => structuredClone(data.get(key)),
    set: async (key, value) => void data.set(key, structuredClone(value)),
  }
}

const callFor = (live: HelperConnection): HelperCall => (method, params) => live.call(method, params)

function addOp(text: string, route = '/pricing'): OutboxOp & { kind: 'add' } {
  const id = newAnnotationId()
  const params: AddParams = {
    id,
    status: 'open',
    request: { text },
    page: { url: `http://localhost:5173${route}`, route, viewport: { width: 1280, height: 800 }, theme: 'light' },
    targets: [
      {
        tag: 'h1',
        text: 'Pricing',
        anchor: { stamp: 'src/App.tsx:4:7', own: true, nth: 0, selector: 'body > main > h1', fingerprint: 'h1|Pricing' },
        state: { pseudo: [], breakpoint: 'lg', disabled: false },
        styles: [],
        proposed: [{ kind: 'class', before: 'text-2xl', after: 'text-4xl' }],
      },
    ],
  }
  return { kind: 'add', id, params, at: Date.now() }
}

async function files(root: string): Promise<string[]> {
  return (await readdir(path.join(root, '.annotate', 'annotations')).catch(() => [])).sort()
}

describe('queue sync against a real helper', () => {
  test('adds and lists; the helper fills in the source; other windows hear queueChanged', async () => {
    const root = await makeRoot()
    const helper = await start(root)
    const { live, token } = await connectPaired(helper)
    const { live: other } = await connectPaired(helper, token)
    const heard: unknown[] = []
    other.onNotification((method, params) => heard.push({ method, params }))

    const sync = new QueueSync(memoryStore())
    const op = addOp('Make the heading bigger')
    const { view, failure, sent } = await sync.submit(helper.projectId, op, callFor(live))
    assert.equal(failure, null)
    assert.equal(sent, true)
    assert.equal(view.live, true)
    assert.equal(view.pending, 0)
    assert.equal(view.items.length, 1)
    assert.deepEqual(view.items[0]!.annotation.targets[0]!.source, { file: 'src/App.tsx', line: 4, column: 7, grade: 'exact', component: 'App' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(heard, [{ method: 'queueChanged', params: { ids: [op.id], reason: 'add' } }])
  })

  test('a lost reply leaves the add waiting; sending it again does not make a duplicate', async () => {
    const root = await makeRoot()
    const helper = await start(root)
    const { live } = await connectPaired(helper)
    const sync = new QueueSync(memoryStore())

    // The helper writes the annotation, then the connection drops before the reply arrives.
    const lossy: HelperCall = async (method, params) => {
      await live.call(method, params)
      if (method === 'queue.add') throw new Error('Connection to the helper closed')
      return live.call(method, params)
    }
    const op = addOp('Make the heading bigger')
    const first = await sync.submit(helper.projectId, op, lossy)
    assert.equal(first.sent, false)
    assert.equal(first.view.pending, 1)
    assert.equal(first.view.items[0]!.pending, 'add')

    const second = await sync.sync(helper.projectId, callFor(live))
    assert.equal(second.pending, 0)
    assert.equal(second.items.length, 1)
    assert.equal(second.items[0]!.pending, null)
    assert.deepEqual(await files(root), [`${op.id}.json`])
  })

  test('changes made while the helper is down wait, show in the list, and go through once it restarts', async () => {
    const root = await makeRoot()
    const store = memoryStore()
    const sync = new QueueSync(store)

    let helper = await start(root)
    let { live, token } = await connectPaired(helper)
    const kept = addOp('Use the header blue', '/pricing')
    const done = addOp('Round the corners', '/about')
    await sync.submit(helper.projectId, kept, callFor(live))
    await sync.submit(helper.projectId, done, callFor(live))
    await helper.queue.claim('agent')
    await helper.queue.close(kept.id, { status: 'done', summary: 'Changed text-blue-500 to text-brand-600' })
    const projectId = helper.projectId
    await sync.sync(projectId, callFor(live))

    // The helper stops. The panel still shows the cached list and takes changes.
    live.close()
    await helper.close()
    const offlineAdd = addOp('Add a hover state', '/pricing')
    await sync.submit(projectId, offlineAdd, null)
    await sync.submit(projectId, { kind: 'update', id: kept.id, update: { opId: newOpId(), action: 'reopen', text: 'Darker, please' }, at: Date.now() }, null)
    await sync.submit(projectId, { kind: 'remove', id: done.id, at: Date.now() }, null)
    const offline = await sync.view(projectId)
    assert.equal(offline.live, false)
    assert.equal(offline.pending, 3)
    assert.deepEqual(
      offline.items.map((i) => [i.annotation.request.text, i.annotation.status, i.pending]),
      [
        ['Add a hover state', 'open', 'add'],
        ['Use the header blue', 'open', 'update'],
      ],
    )

    // It starts again (on another port, as it might) and the extension says hello with its stored token.
    helper = await start(root)
    ;({ live } = await connectPaired(helper, token))
    const back = await sync.sync(projectId, callFor(live))
    assert.equal(back.live, true)
    assert.equal(back.pending, 0)
    assert.deepEqual(back.failures, [])
    const reopened = back.items.find((i) => i.annotation.id === kept.id)!.annotation
    assert.equal(reopened.status, 'open')
    assert.deepEqual(reopened.request.followUps.map((f) => f.text), ['Darker, please'])
    assert.deepEqual(back.items.map((i) => i.annotation.id).sort(), [kept.id, offlineAdd.id].sort())
    assert.deepEqual(await files(root), [`${kept.id}.json`, `${offlineAdd.id}.json`].sort())

    // Syncing again, as after another reconnect, changes nothing.
    const again = await sync.sync(projectId, callFor(live))
    assert.equal(again.items.length, 2)
    assert.equal(again.items.find((i) => i.annotation.id === kept.id)!.annotation.request.followUps.length, 1)
  })

  test('a reload starts from the stored copy: the list and waiting changes come back with it', async () => {
    const root = await makeRoot()
    const helper = await start(root)
    const { live } = await connectPaired(helper)
    const store = memoryStore()
    await new QueueSync(store).submit(helper.projectId, addOp('Bigger heading'), callFor(live))
    await new QueueSync(store).submit(helper.projectId, addOp('Waiting one'), null)

    // A new QueueSync over the same storage, as after the service worker or the browser restarts.
    const restarted = new QueueSync(store)
    const view = await restarted.view(helper.projectId)
    assert.deepEqual(view.items.map((i) => [i.annotation.request.text, i.pending]), [
      ['Waiting one', 'add'],
      ['Bigger heading', null],
    ])
    const synced = await restarted.sync(helper.projectId, callFor(live))
    assert.equal(synced.pending, 0)
    assert.equal(synced.items.length, 2)
  })

  test('a change the helper refuses is dropped from the outbox and its reason kept', async () => {
    const root = await makeRoot()
    const helper = await start(root)
    const { live } = await connectPaired(helper)
    const sync = new QueueSync(memoryStore())
    const op = addOp('Bigger heading')
    await sync.submit(helper.projectId, op, callFor(live))

    // Reopening an open annotation is refused. Sent directly, the reason comes back to the caller.
    const direct = await sync.submit(helper.projectId, { kind: 'update', id: op.id, update: { opId: newOpId(), action: 'reopen', text: 'x' }, at: Date.now() }, callFor(live))
    assert.match(direct.failure?.message ?? '', /open, so it cannot be reopened/)
    assert.deepEqual(direct.view.failures, [])

    // Sent later from the outbox, the reason is kept for the panel until dismissed.
    await sync.submit(helper.projectId, { kind: 'update', id: op.id, update: { opId: newOpId(), action: 'reopen', text: 'y' }, at: Date.now() }, null)
    const later = await sync.sync(helper.projectId, callFor(live))
    assert.equal(later.pending, 0)
    assert.equal(later.failures.length, 1)
    assert.equal((await sync.dismissFailures(helper.projectId)).failures.length, 0)
  })
})
