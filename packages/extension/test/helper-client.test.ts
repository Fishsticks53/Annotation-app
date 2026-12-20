import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { startHelper, type RunningHelper } from '@annotate/helper'
import WsWebSocket from 'ws'
import { HelperConnection, RpcError, RpcErrorCode, discoverHelpers } from '../src/helper-client.ts'

// The extension's real origin is set by Chrome. In Node the ws client can set it.
const ORIGIN = `chrome-extension://${'c'.repeat(32)}`
const asExtension = (url: string) => new WsWebSocket(url, { origin: ORIGIN }) as unknown as WebSocket
const asWebPage = (url: string) => new WsWebSocket(url, { origin: 'https://evil.example' }) as unknown as WebSocket

const helpers: RunningHelper[] = []
after(async () => {
  await Promise.all(helpers.map((h) => h.close()))
})

async function startDemoHelper() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'annotate-ext-')))
  await mkdir(path.join(root, 'src'))
  await writeFile(path.join(root, 'src/App.tsx'), 'export function App() {\n  return <main>hi</main>\n}\n')
  const helper = await startHelper({ root, portRange: { first: 0, last: 0 } })
  helpers.push(helper)
  return helper
}

describe('helper client', () => {
  test('discovers running helpers and skips ports where nothing answers', async () => {
    const helper = await startDemoHelper()
    const found = await discoverHelpers({ ports: [helper.port, 1] })
    assert.deepEqual(found, [
      { port: helper.port, projectId: helper.projectId, projectName: helper.projectName, paired: false, version: '0.0.0' },
    ])
  })

  test('ignores servers that are not the helper', async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ name: 'something-else' }))) as typeof fetch
    assert.deepEqual(await discoverHelpers({ ports: [5750], fetch: fakeFetch }), [])
  })

  test('pairs, says hello on a new connection and resolves a stamp', async () => {
    const helper = await startDemoHelper()
    const first = await HelperConnection.open(helper.port, { socketFactory: asExtension })
    const { code } = helper.pairing.newCode()
    const paired = await first.call<{ token: string; projectName: string }>('pair', { code })
    assert.equal(paired.projectName, helper.projectName)
    first.close()

    const second = await HelperConnection.open(helper.port, { socketFactory: asExtension })
    await second.call('hello', { token: paired.token })
    const location = await second.call<{ file: string; tag: string; component: string }>('resolve', {
      stamp: 'src/App.tsx:2:10',
    })
    assert.deepEqual([location.file, location.tag, location.component], ['src/App.tsx', 'main', 'App'])

    await assert.rejects(second.call('resolve', { stamp: 'src/App.tsx:9:9' }), (error: unknown) => {
      assert.ok(error instanceof RpcError)
      assert.equal(error.code, RpcErrorCode.ResolveFailed)
      assert.equal(error.reason, 'stale')
      return true
    })

    const closed = new Promise<number>((resolve) => second.onClose((closeCode) => resolve(closeCode)))
    await second.call('unpair')
    assert.equal(await closed, 4001)
  })

  test('a wrong code is reported with its reason', async () => {
    const helper = await startDemoHelper()
    const connection = await HelperConnection.open(helper.port, { socketFactory: asExtension })
    const { code } = helper.pairing.newCode()
    await assert.rejects(connection.call('pair', { code: code === '111111' ? '222222' : '111111' }), (error: unknown) => {
      assert.ok(error instanceof RpcError)
      assert.equal(error.reason, 'wrong-code')
      return true
    })
    connection.close()
  })

  test('the helper refuses a connection that does not come from an extension', async () => {
    const helper = await startDemoHelper()
    await assert.rejects(HelperConnection.open(helper.port, { socketFactory: asWebPage }), /Could not connect/)
  })
})
