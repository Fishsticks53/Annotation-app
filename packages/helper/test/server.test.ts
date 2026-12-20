import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { request } from 'node:http'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { HELPER_NAME, RpcErrorCode } from '../src/index.ts'
import { CLOSE_AUTH_TIMEOUT, CLOSE_UNPAIRED, startHelper, type RunningHelper } from '../src/server.ts'
import { EXTENSION_ORIGIN, OTHER_EXTENSION_ORIGIN, connect, makeProject } from './util.ts'

const running: RunningHelper[] = []
after(async () => {
  await Promise.all(running.map((helper) => helper.close()))
})

async function start(root?: string, options: { authTimeoutMs?: number } = {}) {
  const helper = await startHelper({
    root: root ?? (await makeProject()),
    portRange: { first: 0, last: 0 },
    ...options,
  })
  running.push(helper)
  return helper
}

/** Plain HTTP request so tests can set Host and Origin freely. */
function http(port: number, options: { method?: string; path: string; headers?: Record<string, string>; body?: string }) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: options.headers },
      (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }))
      },
    )
    req.on('error', reject)
    req.end(options.body)
  })
}

async function cli(helper: RunningHelper, method: string, headers: Record<string, string> = {}) {
  const token = (await readFile(path.join(helper.realRoot, '.annotate', 'cli-token'), 'utf8')).trim()
  return http(helper.port, {
    method: 'POST',
    path: '/cli',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ method }),
  })
}

/** Pairs a fresh connection and returns it with its token. */
async function pairNew(helper: RunningHelper) {
  const client = await connect(helper.port, { origin: EXTENSION_ORIGIN })
  const reply = await client.call('pair', { code: helper.pairing.newCode().code })
  assert.ok(reply.result, JSON.stringify(reply.error))
  return { client, token: reply.result.token as string }
}

describe('helper server', () => {
  test('binds to 127.0.0.1 and records its port, with an owner-only CLI token', async () => {
    const helper = await start()
    const info = JSON.parse(await readFile(path.join(helper.realRoot, '.annotate', 'helper.json'), 'utf8'))
    assert.equal(info.port, helper.port)
    assert.equal(info.pid, process.pid)
    assert.equal(info.projectId, helper.projectId)
    const token = path.join(helper.realRoot, '.annotate', 'cli-token')
    if (process.platform !== 'win32') assert.equal((await stat(token)).mode & 0o777, 0o600)

    const health = await http(helper.port, { path: '/health' })
    assert.equal(health.status, 200)
    assert.deepEqual(health.body, {
      name: HELPER_NAME,
      version: '0.0.0',
      projectId: helper.projectId,
      projectName: path.basename(helper.realRoot),
      paired: false,
    })
  })

  test('refuses requests whose Host is not 127.0.0.1 or localhost on its port (DNS rebinding)', async () => {
    const helper = await start()
    assert.equal((await http(helper.port, { path: '/health', headers: { host: 'evil.example' } })).status, 403)
    assert.equal((await http(helper.port, { path: '/health', headers: { host: `evil.example:${helper.port}` } })).status, 403)
    assert.equal((await http(helper.port, { path: '/health', headers: { host: `localhost:${helper.port}` } })).status, 200)
    await assert.rejects(connect(helper.port, { origin: EXTENSION_ORIGIN, host: `evil.example:${helper.port}` }), { status: 403 })
  })

  test('refuses WebSockets from web pages, missing origins and malformed extension ids', async () => {
    const helper = await start()
    for (const origin of [undefined, 'https://evil.example', 'http://localhost:5173', 'null', 'chrome-extension://short', `chrome-extension://${'z'.repeat(32)}`]) {
      await assert.rejects(connect(helper.port, { origin }), { status: 403 }, String(origin))
    }
    await assert.rejects(connect(helper.port, { origin: EXTENSION_ORIGIN, path: '/other' }), { status: 404 })
  })

  test('pairs with the code, then resolves stamps', async () => {
    const helper = await start()
    const client = await connect(helper.port, { origin: EXTENSION_ORIGIN })

    const early = await client.call('resolve', { stamp: 'src/components/Card.tsx:5:5' })
    assert.equal(early.error?.code, RpcErrorCode.Unauthorized)

    const { code } = helper.pairing.newCode()
    const wrong = await client.call('pair', { code: code === '000000' ? '000001' : '000000' })
    assert.equal(wrong.error?.code, RpcErrorCode.PairingFailed)
    assert.equal(wrong.error?.data.reason, 'wrong-code')

    const paired = await client.call('pair', { code })
    assert.equal(typeof paired.result.token, 'string')
    assert.equal(paired.result.projectId, helper.projectId)

    const resolved = await client.call('resolve', { stamp: 'src/components/Card.tsx:5:5' })
    assert.deepEqual(
      { ...resolved.result, fileHash: typeof resolved.result.fileHash, classAttr: resolved.result.classAttr.kind, text: resolved.result.text.editable },
      {
        file: 'src/components/Card.tsx',
        line: 5,
        column: 5,
        tag: 'section',
        component: 'Card',
        grade: 'exact',
        usage: null,
        // Nothing renders Card in this project, so it is not shared.
        sharedUse: { component: 'Card', count: 0, sites: [], truncated: false, partial: false },
        fileHash: 'string',
        classAttr: 'call',
        text: false,
      },
    )

    const refused = await client.call('resolve', { stamp: '../../etc/passwd.tsx:1:1' })
    assert.equal(refused.error?.code, RpcErrorCode.ResolveFailed)
    assert.equal(refused.error?.data.reason, 'not-allowed')
    const badParams = await client.call('resolve', { stamp: 42 })
    assert.equal(badParams.error?.code, RpcErrorCode.InvalidParams)
    const named = await client.call('relativize', {
      paths: [path.join(helper.realRoot, 'src', 'index.css') + '?direct', '/somewhere/else.css', 'relative.css', 7],
    })
    assert.deepEqual(named.result, ['src/index.css', null, null, null])
    assert.equal((await client.call('relativize', { paths: 'x' })).error?.code, RpcErrorCode.InvalidParams)
    assert.equal((await client.call('nope')).error?.code, RpcErrorCode.MethodNotFound)
    assert.deepEqual((await client.call('ping')).result, {})
    assert.equal((await client.sendRaw('not json')).error?.code, RpcErrorCode.ParseError)
    assert.equal((await client.sendRaw('[]')).error?.code, RpcErrorCode.InvalidRequest)
    client.close()

    assert.equal((await http(helper.port, { path: '/health' })).body.paired, true)
  })

  test('once paired, accepts the token on new connections and refuses other extensions', async () => {
    const helper = await start()
    const { client, token } = await pairNew(helper)
    client.close()

    const again = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    const hello = await again.call('hello', { token })
    assert.equal(hello.result.projectId, helper.projectId)
    assert.equal((await again.call('resolve', { stamp: 'src/components/Card.tsx:6:7' })).result.tag, 'h2')
    again.close()

    await assert.rejects(connect(helper.port, { origin: OTHER_EXTENSION_ORIGIN }), { status: 403 })

    const impostor = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    const bad = await impostor.call('hello', { token: 'not-the-token' })
    assert.equal(bad.error?.code, RpcErrorCode.Unauthorized)
    assert.equal((await impostor.closed).code, CLOSE_UNPAIRED)

    const second = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    const repair = await second.call('pair', { code: helper.pairing.newCode().code })
    assert.equal(repair.error?.data.reason, 'already-paired')
    second.close()
  })

  test('closes connections that neither pair nor say hello in time', async () => {
    const helper = await start(undefined, { authTimeoutMs: 50 })
    const client = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    assert.equal((await client.closed).code, CLOSE_AUTH_TIMEOUT)
  })

  test('the CLI endpoint needs its token, refuses browser requests, and unpair revokes live connections', async () => {
    const helper = await start()
    const noToken = await http(helper.port, { method: 'POST', path: '/cli', body: '{"method":"status"}' })
    assert.equal(noToken.status, 401)
    assert.equal((await cli(helper, 'status', { origin: 'https://evil.example' })).status, 403)
    assert.equal((await cli(helper, 'status')).body.result.pairedWith, null)

    const { client, token } = await pairNew(helper)
    assert.equal((await cli(helper, 'status')).body.result.pairedWith, EXTENSION_ORIGIN)
    assert.equal((await cli(helper, 'pair')).status, 409)

    const unpaired = await cli(helper, 'unpair')
    assert.equal(unpaired.status, 200)
    assert.equal(unpaired.body.result.wasPaired, true)
    assert.match(unpaired.body.result.code, /^\d{6}$/)
    assert.equal((await client.closed).code, CLOSE_UNPAIRED)

    const after = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    assert.equal((await after.call('hello', { token })).error?.code, RpcErrorCode.Unauthorized)

    const fresh = await cli(helper, 'pair')
    assert.equal(fresh.status, 200)
    const other = await connect(helper.port, { origin: OTHER_EXTENSION_ORIGIN })
    assert.ok((await other.call('pair', { code: fresh.body.result.code })).result.token)
    other.close()
    assert.equal((await cli(helper, 'nope')).status, 400)
  })

  test('the paired extension can unpair itself', async () => {
    const helper = await start()
    const { client, token } = await pairNew(helper)
    assert.deepEqual((await client.call('unpair')).result, { ok: true })
    assert.equal((await client.closed).code, CLOSE_UNPAIRED)
    assert.equal(helper.pairing.paired, null)
    const after = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    assert.equal((await after.call('hello', { token })).error?.code, RpcErrorCode.Unauthorized)
    const stranger = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    assert.equal((await stranger.call('unpair')).error?.code, RpcErrorCode.Unauthorized)
    stranger.close()
  })

  test('keeps the pairing across a restart and cleans up its files on close', async () => {
    const root = await makeProject()
    const first = await start(root)
    const { client, token } = await pairNew(first)
    await assert.rejects(start(root), /already running/)
    client.close()
    await first.close()
    await assert.rejects(stat(path.join(root, '.annotate', 'helper.json')), { code: 'ENOENT' })
    await assert.rejects(stat(path.join(root, '.annotate', 'cli-token')), { code: 'ENOENT' })

    const second = await start(root)
    const again = await connect(second.port, { origin: EXTENSION_ORIGIN })
    assert.ok((await again.call('hello', { token })).result)
    again.close()
  })

  test('moves to the next port in the range when one is taken', async () => {
    const first = await start()
    const range = { first: first.port, last: first.port + 1 }
    const helper = await startHelper({ root: await makeProject(), portRange: range })
    running.push(helper)
    assert.equal(helper.port, first.port + 1)
    await assert.rejects(startHelper({ root: await makeProject(), portRange: { first: first.port, last: first.port } }), /No free port/)
  })
})
