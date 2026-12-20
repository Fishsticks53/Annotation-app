import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, test } from 'node:test'
import { LEASE_MS, QueueError, QueueStore, type QueueChange } from '../src/queue.ts'
import { makeProject } from './util.ts'

const NO_GIT = async () => null
let counter = 0

/** A valid ULID-shaped id. Crockford base32 has no I, L, O or U. */
function ulid(): string {
  counter++
  return counter.toString(32).toUpperCase().replace(/[ILOU]/g, 'X').padStart(26, '0')
}
const annId = () => `ann_${ulid()}`
const opId = () => `op_${ulid()}`

function addInput(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    request: { text: 'Make the title bigger' },
    page: { url: 'http://localhost:5173/pricing?plan=pro', route: '/pricing', viewport: { width: 1280, height: 800 }, theme: 'light' },
    targets: [
      {
        tag: 'h2',
        text: '  Title\n  here ',
        anchor: { stamp: 'src/components/Card.tsx:6:7', own: true, nth: 0, selector: 'main > section > h2', fingerprint: 'h2|Title here' },
        state: { pseudo: [], breakpoint: 'lg', disabled: false },
        styles: [{ prop: 'font-size', value: '16px', from: { type: 'tailwind', class: 'text-base', variant: null, token: '--text-base' } }],
        proposed: [{ kind: 'class', before: 'text-base', after: 'text-xl' }],
      },
    ],
    ...overrides,
  }
}

async function store(options: { now?: () => number; changes?: QueueChange[] } = {}) {
  const root = await makeProject()
  const changes = options.changes ?? []
  return {
    root,
    changes,
    queue: new QueueStore(root, { git: NO_GIT, now: options.now, onChange: (change) => changes.push(change) }),
  }
}

describe('annotation queue', () => {
  test('adds an annotation as one JSON file, with the source filled in by the helper', async () => {
    const { root, queue, changes } = await store()
    const id = annId()
    const { annotation, created } = await queue.add(addInput(id))
    assert.equal(created, true)
    assert.equal(annotation.status, 'open')
    assert.equal(annotation.rev, 1)
    assert.equal(annotation.page.route, '/pricing')
    assert.equal(annotation.targets[0]!.text?.quoted, 'Title here')
    assert.deepEqual(annotation.targets[0]!.source, {
      file: 'src/components/Card.tsx',
      line: 6,
      column: 7,
      grade: 'exact',
      component: 'Card',
      usage: null,
      sharedUse: { component: 'Card', count: 0, sites: [], truncated: false, partial: false },
      classAttr: { kind: 'none', staticParts: [], dynamic: false },
    })
    assert.equal(annotation.targets[0]!.proposed[0]!.after, 'text-xl')
    const onDisk = JSON.parse(await readFile(path.join(root, '.annotate', 'annotations', `${id}.json`), 'utf8'))
    assert.deepEqual(onDisk, annotation)
    assert.deepEqual(changes, [{ ids: [id], reason: 'add' }])
  })

  test('a retried add with the same id is a no-op, also when the retry differs', async () => {
    const { root, queue, changes } = await store()
    const id = annId()
    const first = await queue.add(addInput(id))
    const retry = await queue.add(addInput(id, { request: { text: 'Something else' } }))
    assert.equal(retry.created, false)
    assert.deepEqual(retry.annotation, first.annotation)
    // Many retries at once, as after a reconnect flush racing a manual retry.
    const many = await Promise.all(Array.from({ length: 5 }, () => queue.add(addInput(id))))
    assert.ok(many.every((r) => !r.created))
    assert.deepEqual(await readdir(path.join(root, '.annotate', 'annotations')), [`${id}.json`])
    assert.equal((await queue.list()).annotations.length, 1)
    assert.equal(changes.length, 1)
  })

  test('two adds of the same new id at once write it once', async () => {
    const { queue, changes } = await store()
    const id = annId()
    const results = await Promise.all([queue.add(addInput(id)), queue.add(addInput(id))])
    assert.deepEqual(results.map((r) => r.created).sort(), [false, true])
    assert.equal(changes.length, 1)
  })

  test('does not trust page claims about files: a stamp that does not check out leaves source empty', async () => {
    const { queue } = await store()
    const input = addInput(annId())
    input.targets[0]!.anchor.stamp = '../outside.tsx:1:1'
    const { annotation } = await queue.add(input)
    assert.equal(annotation.targets[0]!.source, null)
    assert.match(annotation.targets[0]!.sourceError ?? '', /\.\./)

    const ancestor = addInput(annId())
    ancestor.targets[0]!.anchor.own = false
    assert.equal((await queue.add(ancestor)).annotation.targets[0]!.source?.grade, 'likely')
  })

  test('refuses bad input with a reason', async () => {
    const { queue } = await store()
    const cases: Array<[unknown, RegExp]> = [
      [addInput('ann_short'), /id must be/],
      [addInput(annId(), { request: { text: '   ' } }), /request.text/],
      [addInput(annId(), { targets: [] }), /at least one/],
      [addInput(annId(), { page: { url: 'https://example.com/' } }), /localhost/],
      [addInput(annId(), { status: 'done' }), /status must be/],
    ]
    for (const [input, message] of cases) {
      await assert.rejects(queue.add(input), (error: unknown) => error instanceof QueueError && error.code === 'invalid' && message.test(error.message))
    }
    assert.equal((await queue.list()).annotations.length, 0)
  })

  test('cuts page text and styles to size', async () => {
    const { queue } = await store()
    const input = addInput(annId())
    input.targets[0]!.text = 'x'.repeat(5000)
    input.targets[0]!.styles = Array.from({ length: 500 }, (_, i) => ({ prop: `p${i}`, value: 'v', from: { type: 'bogus' } })) as never
    const { annotation } = await queue.add(input)
    assert.equal(annotation.targets[0]!.text?.quoted.length, 500)
    assert.equal(annotation.targets[0]!.styles.length, 200)
    assert.equal(annotation.targets[0]!.styles[0]!.from.type, 'default')
  })

  test('lists newest first and filters by status', async () => {
    let now = Date.parse('2026-12-20T10:00:00Z')
    const { queue } = await store({ now: () => now })
    const ids = [annId(), annId(), annId()]
    for (const id of ids) {
      await queue.add(addInput(id, id === ids[1] ? { status: 'draft' } : {}))
      now += 1000
    }
    assert.deepEqual((await queue.list()).annotations.map((a) => a.id), [...ids].reverse())
    assert.deepEqual((await queue.list({ status: 'draft' })).annotations.map((a) => a.id), [ids[1]])
  })

  test('status changes: draft to open, edit, claim, done, reopen with a follow-up', async () => {
    const { queue } = await store()
    const id = annId()
    await queue.add(addInput(id, { status: 'draft' }))
    assert.equal((await queue.claim('agent')), null, 'drafts are not visible to agents')

    let current = await queue.update(id, { opId: opId(), action: 'edit', text: 'Make the title much bigger' })
    assert.equal(current.request.text, 'Make the title much bigger')
    current = await queue.update(id, { opId: opId(), action: 'open' })
    assert.equal(current.status, 'open')

    const claimed = await queue.claim('claude-code')
    assert.equal(claimed?.id, id)
    assert.equal(claimed?.status, 'in_progress')
    assert.equal(claimed?.lease?.by, 'claude-code')
    await assert.rejects(queue.update(id, { opId: opId(), action: 'edit', text: 'x' }), /in progress/)

    current = await queue.close(id, { status: 'done', summary: 'Changed text-base to text-xl', filesChanged: ['src/components/Card.tsx'] })
    assert.equal(current.status, 'done')
    assert.equal(current.lease, null)
    assert.deepEqual(current.result, { summary: 'Changed text-base to text-xl', filesChanged: ['src/components/Card.tsx'], note: null })

    current = await queue.update(id, { opId: opId(), action: 'reopen', text: 'Still too small on mobile' })
    assert.equal(current.status, 'open')
    assert.deepEqual(current.request.followUps.map((f) => f.text), ['Still too small on mobile'])
    assert.deepEqual(current.history.map((h) => h.op), ['add', 'edit', 'open', 'claim', 'done', 'reopen'])
    assert.equal(current.rev, 6)

    await assert.rejects(queue.update(id, { opId: opId(), action: 'reopen', text: 'again' }), (e: unknown) => e instanceof QueueError && e.code === 'bad-status')
  })

  test('a retried update with the same opId does not apply twice', async () => {
    const { queue, changes } = await store()
    const id = annId()
    await queue.add(addInput(id))
    await queue.claim('agent')
    await queue.close(id, { status: 'failed', summary: 'Could not find the theme token' })
    const reopen = { opId: opId(), action: 'reopen', text: 'Use --color-brand-600' }
    const first = await queue.update(id, reopen)
    const again = await queue.update(id, reopen)
    assert.deepEqual(again, first)
    assert.equal(again.request.followUps.length, 1)
    assert.equal(changes.filter((c) => c.reason === 'update').length, 1)
  })

  test('a lapsed lease returns the annotation to open', async () => {
    let now = Date.parse('2026-12-20T10:00:00Z')
    const { queue, changes } = await store({ now: () => now })
    const id = annId()
    await queue.add(addInput(id))
    await queue.claim('agent')
    now += LEASE_MS - 1
    assert.equal((await queue.get(id)).status, 'in_progress')
    assert.equal((await queue.list()).annotations[0]!.status, 'in_progress')
    now += 2
    const [listed] = (await queue.list()).annotations
    assert.equal(listed!.status, 'open')
    assert.equal(listed!.lease, null)
    assert.equal((await queue.get(id)).status, 'open', 'written back to disk')
    assert.ok(changes.some((c) => c.reason === 'lease-lapsed'))
  })

  test('survives a restart: a new store on the same folder sees the same queue and statuses', async () => {
    const { root, queue } = await store()
    const open = annId()
    const done = annId()
    await queue.add(addInput(done))
    await queue.add(addInput(open))
    await queue.claim('agent')
    await queue.close(done, { status: 'done', summary: 'ok' })

    const restarted = new QueueStore(root, { git: NO_GIT })
    const listed = (await restarted.list()).annotations
    assert.deepEqual(listed.map((a) => [a.id, a.status]), [
      [open, 'open'],
      [done, 'done'],
    ])
    assert.equal((await restarted.add(addInput(open))).created, false)
  })

  test('remove is safe to retry, and unreadable files are skipped, not fatal', async () => {
    const { root, queue } = await store()
    const id = annId()
    await queue.add(addInput(id))
    assert.deepEqual(await queue.remove(id), { removed: true })
    assert.deepEqual(await queue.remove(id), { removed: false })

    const dir = path.join(root, '.annotate', 'annotations')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, `${annId()}.json`), '{ not json')
    await writeFile(path.join(dir, 'notes.txt'), 'ignored')
    await queue.add(addInput(annId()))
    const { annotations, skipped } = await queue.list()
    assert.equal(annotations.length, 1)
    assert.equal(skipped, 1)
  })

  test('a read-only store shows a lapsed lease as open without writing', async () => {
    let now = Date.parse('2026-12-20T10:00:00Z')
    const { root, queue } = await store({ now: () => now })
    const id = annId()
    await queue.add(addInput(id))
    await queue.claim('agent')
    now += LEASE_MS + 1
    const reader = new QueueStore(root, { readOnly: true, now: () => now })
    assert.equal((await reader.list()).annotations[0]!.status, 'open')
    const file = JSON.parse(await readFile(path.join(root, '.annotate', 'annotations', `${id}.json`), 'utf8'))
    assert.equal(file.status, 'in_progress')
  })
})
