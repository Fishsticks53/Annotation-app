import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { RpcErrorCode } from '../src/index.ts'
import { startHelper, type RunningHelper } from '../src/server.ts'
import { EXTENSION_ORIGIN, connect, makeProject, type RpcClient } from './util.ts'

const running: RunningHelper[] = []
after(async () => {
  await Promise.all(running.map((helper) => helper.close()))
})

async function start(root: string) {
  const helper = await startHelper({ root, portRange: { first: 0, last: 0 }, git: async () => ({ branch: 'main', commit: 'abc1234', dirty: false }) })
  running.push(helper)
  return helper
}

let counter = 0
function ulid(): string {
  counter++
  return `01JFQ${counter.toString().padStart(21, '0')}`
}

function addParams(id: string, text = 'Use the header blue') {
  return {
    id,
    request: { text },
    page: { url: 'http://localhost:5173/', route: '/', viewport: { width: 1280, height: 800 }, theme: 'light' },
    targets: [{ tag: 'section', text: 'Title', anchor: { stamp: 'src/components/Card.tsx:5:5', own: true, nth: 0, selector: 'section', fingerprint: 'section|Title' } }],
  }
}

async function paired(helper: RunningHelper): Promise<{ client: RpcClient; token: string }> {
  const client = await connect(helper.port, { origin: EXTENSION_ORIGIN })
  const code = helper.pairing.paired ? null : helper.pairing.newCode().code
  if (code) {
    const reply = await client.call('pair', { code })
    return { client, token: reply.result.token }
  }
  throw new Error('already paired; use hello')
}

async function hello(helper: RunningHelper, token: string): Promise<RpcClient> {
  const client = await connect(helper.port, { origin: EXTENSION_ORIGIN })
  assert.ok((await client.call('hello', { token })).result)
  return client
}

function waitFor(check: () => boolean, ms = 1000): Promise<void> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve()
      if (Date.now() - started > ms) return reject(new Error('timed out'))
      setTimeout(tick, 10)
    }
    tick()
  })
}

function cliList(helper: RunningHelper, token: string, body: Record<string, unknown>) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: helper.port,
        method: 'POST',
        path: '/cli',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      },
      (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }))
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const cli = path.join(import.meta.dirname, '..', 'src', 'cli.ts')
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args],
      { timeout: 10_000 },
      (error, stdout, stderr) => resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    )
  })
}

describe('queue over RPC', () => {
  test('needs a paired connection', async () => {
    const helper = await start(await makeProject())
    const stranger = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    assert.equal((await stranger.call('queue.list')).error?.code, RpcErrorCode.Unauthorized)
    stranger.close()
  })

  test('add, list, update and remove; retries are no-ops; other connections hear queueChanged', async () => {
    const helper = await start(await makeProject())
    const { client, token } = await paired(helper)
    const other = await hello(helper, token)

    const id = `ann_${ulid()}`
    const added = await client.call('queue.add', addParams(id))
    assert.equal(added.result.created, true)
    assert.equal(added.result.annotation.git.commit, 'abc1234')
    assert.equal(added.result.annotation.targets[0].source.file, 'src/components/Card.tsx')

    const retried = await client.call('queue.add', addParams(id))
    assert.equal(retried.result.created, false)
    assert.equal((await client.call('queue.list')).result.annotations.length, 1)

    await waitFor(() => other.notifications.length === 1)
    assert.deepEqual(other.notifications[0], { method: 'queueChanged', params: { ids: [id], reason: 'add' } })

    const bad = await client.call('queue.update', { id, update: { opId: `op_${ulid()}`, action: 'reopen', text: 'again' } })
    assert.equal(bad.error?.code, RpcErrorCode.QueueFailed)
    assert.equal(bad.error?.data.reason, 'bad-status')

    const edit = { opId: `op_${ulid()}`, action: 'edit', text: 'Use the header blue, and a hover state' }
    const edited = await client.call('queue.update', { id, update: edit })
    assert.equal(edited.result.annotation.rev, 2)
    assert.equal((await client.call('queue.update', { id, update: edit })).result.annotation.rev, 2)

    assert.equal((await client.call('queue.list', { status: 'done' })).result.annotations.length, 0)
    assert.equal((await client.call('queue.list', { status: 'nope' })).error?.data.reason, 'invalid')
    assert.equal((await client.call('queue.add', { id: 'nope' })).error?.data.reason, 'invalid')

    assert.deepEqual((await client.call('queue.remove', { id })).result, { removed: true })
    assert.deepEqual((await client.call('queue.remove', { id })).result, { removed: false })
    await waitFor(() => other.notifications.length === 3)
    client.close()
    other.close()
  })

  test('the queue and its statuses survive a helper restart, and a retried add after it is still a no-op', async () => {
    const root = await makeProject()
    const first = await start(root)
    const { client, token } = await paired(first)
    const open = `ann_${ulid()}`
    const done = `ann_${ulid()}`
    await client.call('queue.add', addParams(done, 'First'))
    await client.call('queue.add', addParams(open, 'Second'))
    await first.queue.claim('agent')
    await first.queue.close(done, { status: 'done', summary: 'Changed it' })
    client.close()
    await first.close()

    const second = await start(root)
    const again = await hello(second, token)
    const listed = (await again.call('queue.list')).result.annotations as Array<{ id: string; status: string }>
    assert.deepEqual(listed.map((a) => [a.id, a.status]), [
      [open, 'open'],
      [done, 'done'],
    ])
    assert.equal((await again.call('queue.add', addParams(open, 'Second'))).result.created, false)
    assert.equal((await again.call('queue.list')).result.annotations.length, 2)
    again.close()
  })

  test('the CLI lists through the helper, and from the files when no helper runs', async () => {
    const root = await makeProject()
    const helper = await start(root)
    const { client } = await paired(helper)
    const id = `ann_${ulid()}`
    await client.call('queue.add', addParams(id, 'Make the card corners rounder'))
    client.close()

    const token = (await readFile(path.join(root, '.annotate', 'cli-token'), 'utf8')).trim()
    const viaHelper = await cliList(helper, token, { method: 'list', status: 'open' })
    assert.equal(viaHelper.status, 200)
    assert.deepEqual(viaHelper.body.result.annotations.map((a: { id: string }) => a.id), [id])
    assert.equal((await cliList(helper, token, { method: 'list', status: 'bogus' })).status, 400)

    const live = await runCli(['list', '--root', root])
    assert.equal(live.code, 0, live.stderr)
    assert.match(live.stdout, new RegExp(`${id}\\s+open\\s+/\\s+src/components/Card.tsx:5\\s+Make the card corners rounder`))

    await helper.close()
    const offline = await runCli(['list', '--root', root, '--json'])
    assert.equal(offline.code, 0, offline.stderr)
    assert.equal(JSON.parse(offline.stdout)[0].id, id)
    const none = await runCli(['list', '--root', root, '--status', 'done'])
    assert.equal(none.stdout, 'No done annotations.\n')
    const wrong = await runCli(['list', '--root', root, '--status', 'closed'])
    assert.equal(wrong.code, 1)
    assert.match(wrong.stderr, /--status must be one of/)
  })
})
