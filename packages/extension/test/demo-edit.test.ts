// Milestone 5's done-when check on the demo app, end to end except the
// browser: a copy of the demo runs under its own Vite dev server, the helper
// pairs with a client that speaks like the extension's service worker, and a
// class swap plus a text edit go through applyEdit. The test then waits for
// Vite's file watcher to see the write, renders the app again through Vite,
// and checks the new class and text are there, with Tailwind's CSS for the new
// class, all within a second. Undo must restore the file byte for byte.

import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { startHelper, type RunningHelper } from '@annotate/helper'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer, type ViteDevServer } from 'vite'
import WsWebSocket from 'ws'
import { HelperConnection, RpcError, type EditResult, type ResolvedLocation, type UndoResult } from '../src/helper-client.ts'

const demo = path.resolve(import.meta.dirname, '../../../apps/demo')
const ORIGIN = `chrome-extension://${'d'.repeat(32)}`

let root = ''
let vite: ViteDevServer
let helper: RunningHelper
let client: HelperConnection

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'annotate-demo-edit-')))
  for (const name of ['src', 'index.html', 'vite.config.ts', 'package.json', 'tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json']) {
    await cp(path.join(demo, name), path.join(root, name), { recursive: true })
  }
  await symlink(path.join(demo, 'node_modules'), path.join(root, 'node_modules'), 'junction')
  vite = await createServer({ root, logLevel: 'error', server: { middlewareMode: true, ws: false } })
  helper = await startHelper({ root, portRange: { first: 0, last: 0 } })
  client = await HelperConnection.open(helper.port, { socketFactory: (url) => new WsWebSocket(url, { origin: ORIGIN }) as unknown as WebSocket })
  await client.call('pair', { code: helper.pairing.newCode().code })
})

after(async () => {
  client?.close()
  await helper?.close()
  await vite?.close()
  if (root) await rm(root, { recursive: true, force: true })
})

async function render(): Promise<string> {
  const { App } = (await vite.ssrLoadModule('/src/App.tsx')) as { App: ComponentType }
  return renderToStaticMarkup(createElement(App))
}

/** The stamp of the first element whose opening tag matches `pattern`. */
function stampOf(html: string, pattern: RegExp): string {
  const tag = html.match(pattern)?.[0]
  const stamp = tag?.match(/data-ann-loc="([^"]+)"/)?.[1]
  assert.ok(stamp, `no stamped element matches ${pattern}`)
  return stamp
}

/** Resolves when Vite's watcher reports a change to `file`, or fails after 5 seconds. */
function changed(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      vite.watcher.off('change', onChange)
      reject(new Error(`Vite did not see ${file} change`))
    }, 5000)
    const onChange = (changedFile: string) => {
      if (path.resolve(changedFile) !== file) return
      clearTimeout(timer)
      vite.watcher.off('change', onChange)
      resolve()
    }
    vite.watcher.on('change', onChange)
  })
}

describe('manual edits on the demo app', () => {
  test('a class swap and a text edit land in Vite in under a second, and undo restores the file', async () => {
    const stamp = stampOf(await render(), /<h2 [^>]*class="text-3xl[^>]*>/)
    const location = await client.call<ResolvedLocation>('resolve', { stamp })
    assert.equal(location.file, 'src/components/pricing-section.tsx')
    assert.deepEqual(location.classAttr.editable, ['text-3xl', 'font-bold', 'tracking-tight', 'text-zinc-900'])
    assert.deepEqual(location.text, { editable: true, value: 'Pricing', reason: null })

    const file = path.join(root, location.file)
    const before = await readFile(file, 'utf8')
    const seen = changed(file)
    const started = performance.now()
    const result = await client.call<EditResult>('applyEdit', {
      stamp,
      fileHash: location.fileHash,
      tag: location.tag,
      change: { type: 'element', ops: [{ op: 'replace', from: 'text-3xl', to: 'text-5xl' }], text: { from: 'Pricing', to: 'Plans' } },
    })
    await seen
    const html = await render()
    const elapsed = performance.now() - started

    assert.match(html, /<h2 [^>]*class="text-5xl font-bold tracking-tight text-zinc-900"[^>]*>Plans<\/h2>/)
    const css = (await vite.transformRequest('/src/index.css?direct'))?.code ?? ''
    assert.match(css, /\.text-5xl\s*\{/, 'Tailwind generated CSS for the new class')
    assert.ok(elapsed < 1000, `edit to re-render took ${Math.round(elapsed)} ms`)
    assert.ok(result.ms < 1000)

    // Only the class and the text changed; every other byte is the same.
    const after = await readFile(file, 'utf8')
    assert.equal(after, before.replace('text-3xl font-bold', 'text-5xl font-bold').replace('>Pricing<', '>Plans<'))

    const undone = await client.call<UndoResult>('undo')
    assert.equal(undone.undid, result.historyId)
    assert.equal(await readFile(file, 'utf8'), before)
  })

  test('refuses the cva-built classes of a Button with a reason, and writes nothing', async () => {
    const stamp = stampOf(await render(), /<button [^>]*class="[^"]*bg-brand-600[^>]*>/)
    const location = await client.call<ResolvedLocation>('resolve', { stamp })
    assert.equal(location.file, 'src/components/ui/button.tsx')
    assert.deepEqual(location.classAttr.editable, [])
    assert.equal(location.classAttr.canAdd, false)

    const file = path.join(root, location.file)
    const before = await readFile(file, 'utf8')
    await assert.rejects(
      client.call('applyEdit', {
        stamp,
        fileHash: location.fileHash,
        tag: location.tag,
        change: { type: 'class', ops: [{ op: 'replace', from: 'bg-brand-600', to: 'bg-brand-700' }] },
      }),
      (error: unknown) => error instanceof RpcError && error.reason === 'dynamic' && /variant/.test(error.message),
    )
    assert.equal(await readFile(file, 'utf8'), before)
  })

  test('edits the plain literal of a cn() call and leaves its conditional classes alone', async () => {
    const stamp = stampOf(await render(), /<button [^>]*class="rounded-md px-4[^>]*>/)
    const location = await client.call<ResolvedLocation>('resolve', { stamp })
    assert.equal(location.classAttr.kind, 'call')
    assert.ok(location.classAttr.conditional.includes('bg-white'))

    await assert.rejects(
      client.call('applyEdit', { stamp, fileHash: location.fileHash, tag: location.tag, change: { type: 'class', ops: [{ op: 'remove', class: 'bg-white' }] } }),
      (error: unknown) => error instanceof RpcError && error.reason === 'conditional',
    )
    const file = path.join(root, location.file)
    const seen = changed(file)
    await client.call<EditResult>('applyEdit', {
      stamp,
      fileHash: location.fileHash,
      tag: location.tag,
      change: { type: 'class', ops: [{ op: 'replace', from: 'px-4', to: 'px-5' }] },
    })
    await seen
    assert.match(await render(), /<button [^>]*class="rounded-md px-5 py-1\.5/)
    await client.call('undo')
  })
})
