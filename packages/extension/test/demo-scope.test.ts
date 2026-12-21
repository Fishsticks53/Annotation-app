// Milestone 9's done-when check on the demo app, end to end except the
// browser: a copy of the demo runs under its own Vite dev server and a client
// that speaks like the service worker saves edits in each scope. "This use"
// overrides the Newsletter's Subscribe button without touching button.tsx or
// the other buttons; "the token" changes a theme value in index.css; and the
// check after saving (verify.ts) tells the reloaded page apart from the old one.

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
import { usagePlan } from '../src/edit/scope.ts'
import { domReady, usageExpectation, type VerifyExpectation } from '../src/edit/verify.ts'
import { HelperConnection, RpcError, type EditResult, type ResolvedLocation, type TokenLookup, type UndoResult, type UsageTarget } from '../src/helper-client.ts'

const demo = path.resolve(import.meta.dirname, '../../../apps/demo')
const ORIGIN = `chrome-extension://${'e'.repeat(32)}`

let root = ''
let vite: ViteDevServer
let helper: RunningHelper
let client: HelperConnection

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'annotate-demo-scope-')))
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

/** The opening tag of the first element matching `pattern`, and its stamp. */
function find(html: string, pattern: RegExp): { tag: string; stamp: string; classes: string[] } {
  const tag = html.match(pattern)?.[0]
  assert.ok(tag, `nothing matches ${pattern}`)
  const stamp = tag.match(/data-ann-loc="([^"]+)"/)?.[1]
  assert.ok(stamp, `${tag} has no stamp`)
  return { tag, stamp, classes: (tag.match(/class="([^"]*)"/)?.[1] ?? '').split(/\s+/).filter(Boolean) }
}

/** 1-based line and column of the first occurrence of `text` in a file of the copy. */
async function positionOf(file: string, text: string): Promise<{ line: number; column: number }> {
  const code = await readFile(path.join(root, file), 'utf8')
  const at = code.indexOf(text)
  assert.ok(at >= 0, `${text} is not in ${file}`)
  const before = code.slice(0, at)
  return { line: before.split('\n').length, column: at - before.lastIndexOf('\n') }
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

const SUBSCRIBE = /<button [^>]*type="submit"[^>]*>/

describe('scope picker on the demo app', () => {
  test('"this use" overrides the Subscribe button at its usage site, leaving button.tsx and every other Button alone', async () => {
    const html = await render()
    const button = find(html, SUBSCRIBE)
    const location = await client.call<ResolvedLocation>('resolve', { stamp: button.stamp })
    assert.equal(location.file, 'src/components/ui/button.tsx')
    assert.equal(location.component, 'Button')
    assert.equal(location.classAttr.forwardsClassName, true)
    assert.equal(location.classAttr.mergesClassName, true)
    assert.ok((location.sharedUse?.count ?? 0) >= 3, 'Button is shared')

    const site = await positionOf('src/components/newsletter.tsx', '<Button type="submit">')
    const target = await client.call<UsageTarget>('usageTarget', { stamp: button.stamp, site: { file: 'src/components/newsletter.tsx', ...site } })
    assert.equal(target.name, 'Button')
    assert.equal(target.component, 'Newsletter')
    assert.equal(target.classAttr.kind, 'none')
    assert.deepEqual(target.text, { editable: true, value: 'Subscribe', reason: null })

    // The draft as the panel would stage it: two swaps of classes set by Button's cva variants, and the label.
    const plan = usagePlan({
      draft: { changes: { 'px-4': { kind: 'replace', to: 'px-8' }, 'bg-brand-600': { kind: 'replace', to: 'bg-emerald-600' } }, added: [], text: 'Sign up' },
      definition: location.classAttr,
      tag: location.tag,
      component: 'Button',
      target,
    })
    assert.deepEqual(plan.refusals, [])
    assert.ok(plan.change)
    const expect: VerifyExpectation = { scope: 'usage', ...usageExpectation(plan.preview, true), text: 'Sign up', tokens: [] }

    const usageFile = path.join(root, 'src/components/newsletter.tsx')
    const buttonFile = path.join(root, 'src/components/ui/button.tsx')
    const newsletterBefore = await readFile(usageFile, 'utf8')
    const buttonBefore = await readFile(buttonFile, 'utf8')
    const seen = changed(usageFile)
    const result = await client.call<EditResult>('applyEdit', {
      stamp: button.stamp,
      fileHash: location.fileHash,
      tag: location.tag,
      change: plan.change,
      target: { file: target.file, line: target.line, column: target.column, fileHash: target.fileHash },
    })
    assert.equal(result.scope, 'usage')
    assert.equal(result.file, 'src/components/newsletter.tsx')
    await seen

    const after = await render()
    const updated = find(after, SUBSCRIBE)
    // tailwind-merge (through cn) drops the clashing classes from the cva variants.
    assert.ok(updated.classes.includes('px-8') && !updated.classes.includes('px-4'), updated.tag)
    assert.ok(updated.classes.includes('bg-emerald-600') && !updated.classes.includes('bg-brand-600'), updated.tag)
    assert.match(after, /<button [^>]*type="submit"[^>]*>Sign up<\/button>/)
    // The check after saving sees the new page, and would have waited on the old one.
    const textOf = (page: string) => page.match(/<button [^>]*type="submit"[^>]*>([^<]*)<\/button>/)?.[1] ?? ''
    const readingOf = (page: string, classes: string[]) => ({
      found: true,
      classes,
      text: textOf(page),
      styles: null,
      tokenValues: {},
      before: {},
      others: { total: 0, matching: 0 },
    })
    assert.equal(domReady(expect, readingOf(after, updated.classes)), true)
    assert.equal(domReady(expect, readingOf(html, button.classes)), false)
    // The other Buttons still have Button's own padding and colour.
    const others = [...after.matchAll(/<button [^>]*data-ann-loc="src\/components\/ui\/button\.tsx[^"]*"[^>]*>/g)].map((m) => m[0]).filter((t) => !/type="submit"/.test(t))
    assert.ok(others.length >= 3)
    for (const tag of others) assert.doesNotMatch(tag, /px-8|bg-emerald-600/)

    const css = (await vite.transformRequest('/src/index.css?direct'))?.code ?? ''
    assert.match(css, /\.px-8\s*\{/, 'Tailwind generated CSS for the override')
    assert.match(css, /\.bg-emerald-600\s*\{/)

    assert.equal(await readFile(buttonFile, 'utf8'), buttonBefore, 'button.tsx is untouched')
    assert.equal(
      await readFile(usageFile, 'utf8'),
      newsletterBefore.replace('<Button type="submit">Subscribe</Button>', '<Button className="px-8 bg-emerald-600" type="submit">Sign up</Button>'),
    )
    const undone = await client.call<UndoResult>('undo')
    assert.equal(undone.undid, result.historyId)
    assert.equal(await readFile(usageFile, 'utf8'), newsletterBefore)
  })

  test('"this use" is refused for an element whose component does not pass className to it', async () => {
    const list = find(await render(), /<ul [^>]*class="mt-6 space-y-2[^>]*>/)
    const location = await client.call<ResolvedLocation>('resolve', { stamp: list.stamp })
    assert.equal(location.component, 'PlanCard')
    assert.equal(location.classAttr.forwardsClassName, false)
    const site = await positionOf('src/components/pricing-section.tsx', '<PlanCard')
    const target = await client.call<UsageTarget>('usageTarget', { stamp: list.stamp, site: { file: 'src/components/pricing-section.tsx', ...site } })
    const usageFile = path.join(root, 'src/components/pricing-section.tsx')
    const before = await readFile(usageFile, 'utf8')
    await assert.rejects(
      client.call('applyEdit', {
        stamp: list.stamp,
        fileHash: location.fileHash,
        tag: location.tag,
        change: { type: 'class', ops: [{ op: 'add', class: 'mt-8' }] },
        target: { file: target.file, line: target.line, column: target.column, fileHash: target.fileHash },
      }),
      (error: unknown) => error instanceof RpcError && error.reason === 'not-forwarded',
    )
    assert.equal(await readFile(usageFile, 'utf8'), before)
  })

  test('"the token" changes --color-brand-600 in index.css, Tailwind serves the new value, and undo restores it', async () => {
    const [token] = await client.call<{ tokens: TokenLookup[] }>('theme.lookup', { names: ['--color-brand-600'] }).then((a) => a.tokens)
    assert.ok(token?.defined)
    assert.equal(token.file, 'src/index.css')
    assert.equal(token.value, 'oklch(0.51 0.22 270)')

    const file = path.join(root, 'src/index.css')
    const before = await readFile(file, 'utf8')
    const seen = changed(file)
    const result = await client.call<EditResult>('applyTokenEdit', {
      file: 'src/index.css',
      changes: [{ name: '--color-brand-600', from: token.value, to: 'oklch(0.55 0.2 150)' }],
    })
    await seen
    assert.equal(result.file, 'src/index.css')
    const css = (await vite.transformRequest('/src/index.css?direct'))?.code ?? ''
    assert.match(css, /--color-brand-600:\s*oklch\(0\.55 0\.2 150\)/)
    assert.equal(await readFile(file, 'utf8'), before.replace('--color-brand-600: oklch(0.51 0.22 270)', '--color-brand-600: oklch(0.55 0.2 150)'))

    await client.call<UndoResult>('undo')
    assert.equal(await readFile(file, 'utf8'), before)
  })
})
