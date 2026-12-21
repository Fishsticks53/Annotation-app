// Milestone 9: the scope picker's writes. "This use" writes on the component
// element at the usage site; "the token" writes a theme value in a stylesheet.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { EditError, EditManager } from '../src/edits.ts'
import { analyzeElement, elementAt, offsetAt } from '../src/jsx-edit.ts'
import { RpcErrorCode } from '../src/rpc.ts'
import { startHelper, type RunningHelper } from '../src/server.ts'
import { applyTokenChanges, checkTokenValue, lookupTokens, parseTokenEdit, scanTheme, TokenError } from '../src/theme.ts'
import { locateUsage, usageTarget } from '../src/usage.ts'
import { EXTENSION_ORIGIN, connect, makeProject } from './util.ts'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

const BUTTON = [
  "import { cn } from '../../lib/utils'",
  '',
  'export function Button({ className, ...props }: React.ComponentProps<"button">) {',
  '  return <button className={cn("inline-flex px-4 py-2", className)} {...props} />',
  '}',
  '',
  'export function Plain({ children }: { children?: React.ReactNode }) {',
  '  return <span className="px-2">{children}</span>',
  '}',
  '',
].join('\n')

const PAGE = [
  "import { Button, Plain } from '@/components/ui/button'",
  "import { Button as Other } from 'some-library'",
  '',
  'export function Page() {',
  '  return (',
  '    <main>',
  '      <Button>Save</Button>',
  '      <Button className="w-full">Buy now</Button>',
  '      <Plain>Note</Plain>',
  '      <Other>Not ours</Other>',
  '    </main>',
  '  )',
  '}',
  '',
].join('\n')

const CSS = [
  '@import "tailwindcss";',
  '',
  '/* Project theme: --color-fake: red; in a comment is not a token */',
  '@theme {',
  '  --color-brand-500: oklch(0.58 0.2 270);',
  '  --color-brand-600: oklch(0.51 0.22 270); /* main */',
  '  --font-display: "Inter Display", sans-serif;',
  '  @keyframes spin {',
  '    to { --nested: 1; }',
  '  }',
  '  --radius-card: 0.875rem',
  '}',
  '',
  '@theme inline {',
  '  --spacing-gutter: 1.5rem;',
  '}',
  '',
  '.title { --not-theme: 1px; }',
  '',
].join('\n')

async function project(extra: Record<string, string> = {}) {
  const root = await makeProject({ 'src/components/ui/button.tsx': BUTTON, 'src/pages/page.tsx': PAGE, 'src/index.css': CSS, ...extra })
  return { root, edits: new EditManager(root), read: (file: string) => readFile(path.join(root, file), 'utf8') }
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof Error && 'code' in error, String(error))
    assert.equal((error as { code: string }).code, code, (error as Error).message)
    return true
  })
}

function classAttrOf(code: string, line: number, column: number) {
  const offset = offsetAt(code, line, column)
  return analyzeElement(code, elementAt(code, 'x.tsx', offset)!).classAttr
}

describe('forwardsClassName', () => {
  test('is true when the className reads a className prop, and says whether tailwind-merge resolves clashes', () => {
    const cases: Array<[string, boolean, boolean]> = [
      ['<b className={cn("p-4", className)} />', true, true],
      ['<b className={twMerge("p-4", props.className)} />', true, true],
      ['<b className={clsx("p-4", className)} />', true, false],
      ['<b className={className} />', true, false],
      ['<b className={`p-4 ${className ?? ""}`} />', true, false],
      ['<b className="p-4" />', false, false],
      ['<b className={cn("p-4", active && "bg-blue-500")} />', false, false],
      ['<b />', false, false],
    ]
    for (const [jsx, forwards, merges] of cases) {
      const info = classAttrOf(`const x = ${jsx}\n`, 1, 11)
      assert.equal(info.forwardsClassName, forwards, jsx)
      assert.equal(info.mergesClassName, merges, jsx)
    }
  })
})

describe('usage targets', () => {
  test('reads the className and text of the component element at a usage site', async () => {
    const { root } = await project()
    const definition = { file: 'src/components/ui/button.tsx', component: 'Button' }
    const bare = await usageTarget(root, definition, { file: 'src/pages/page.tsx', line: 7, column: 7 })
    assert.equal(bare.name, 'Button')
    assert.equal(bare.component, 'Page')
    assert.equal(bare.classAttr.kind, 'none')
    assert.equal(bare.classAttr.canAdd, true)
    assert.deepEqual(bare.text, { editable: true, value: 'Save', reason: null })
    assert.equal(bare.fileHash, sha(PAGE))

    const withClass = await usageTarget(root, definition, { file: 'src/pages/page.tsx', line: 8, column: 7 })
    assert.deepEqual(withClass.classAttr.editable, ['w-full'])
  })

  test('refuses a site that is not an element of that component, or no element at all', async () => {
    const { root } = await project()
    const definition = { file: 'src/components/ui/button.tsx', component: 'Button' }
    await rejectsWith(locateUsage(root, definition, { file: 'src/pages/page.tsx', line: 10, column: 7 }), 'not-usage')
    await rejectsWith(locateUsage(root, definition, { file: 'src/pages/page.tsx', line: 9, column: 7 }), 'not-usage')
    await rejectsWith(locateUsage(root, definition, { file: 'src/pages/page.tsx', line: 7, column: 8 }), 'stale')
    await rejectsWith(locateUsage(root, definition, { file: '../outside.tsx', line: 1, column: 1 }), 'not-allowed')
    await rejectsWith(locateUsage(root, definition, { file: 'src/pages/page.tsx', line: 'x', column: 1 }), 'invalid-stamp')
  })
})

describe('writing at the usage site', () => {
  const base = { stamp: 'src/components/ui/button.tsx:4:10', fileHash: sha(BUTTON), tag: 'button' }

  test('adds a className to the usage element, leaving the component file alone', async () => {
    const { edits, read } = await project()
    const result = await edits.apply({
      ...base,
      change: { type: 'element', ops: [{ op: 'add', class: 'px-8' }] },
      target: { file: 'src/pages/page.tsx', line: 7, column: 7, fileHash: sha(PAGE) },
    })
    assert.equal(result.scope, 'usage')
    assert.equal(result.file, 'src/pages/page.tsx')
    assert.equal(result.line, 7)
    assert.equal(await read('src/pages/page.tsx'), PAGE.replace('<Button>Save</Button>', '<Button className="px-8">Save</Button>'))
    assert.equal(await read('src/components/ui/button.tsx'), BUTTON)
    assert.match(result.after, /className="px-8"/)

    // Undo takes it back byte for byte.
    await edits.undo()
    assert.equal(await read('src/pages/page.tsx'), PAGE)
  })

  test('appends to an existing className and edits the usage text', async () => {
    const { edits, read } = await project()
    await edits.apply({
      ...base,
      change: { type: 'element', ops: [{ op: 'add', class: 'shadow-md' }], text: { from: 'Buy now', to: 'Start trial' } },
      target: { file: 'src/pages/page.tsx', line: 8, column: 7, fileHash: sha(PAGE) },
    })
    assert.equal(
      await read('src/pages/page.tsx'),
      PAGE.replace('<Button className="w-full">Buy now</Button>', '<Button className="w-full shadow-md">Start trial</Button>'),
    )
  })

  test('refuses classes when the component does not pass className to the element', async () => {
    const { edits, read } = await project()
    await rejectsWith(
      edits.apply({
        stamp: 'src/components/ui/button.tsx:8:10',
        fileHash: sha(BUTTON),
        tag: 'span',
        change: { type: 'class', ops: [{ op: 'add', class: 'px-4' }] },
        target: { file: 'src/pages/page.tsx', line: 9, column: 7, fileHash: sha(PAGE) },
      }),
      'not-forwarded',
    )
    // Text at the usage site needs no className, so it is allowed.
    await edits.apply({
      stamp: 'src/components/ui/button.tsx:8:10',
      fileHash: sha(BUTTON),
      tag: 'span',
      change: { type: 'text', from: 'Note', to: 'Tip' },
      target: { file: 'src/pages/page.tsx', line: 9, column: 7, fileHash: sha(PAGE) },
    })
    assert.match(await read('src/pages/page.tsx'), /<Plain>Tip<\/Plain>/)
  })

  test('refuses a usage site that renders another component, and a bad target', async () => {
    const { edits } = await project()
    await rejectsWith(
      edits.apply({ ...base, change: { type: 'class', ops: [{ op: 'add', class: 'px-8' }] }, target: { file: 'src/pages/page.tsx', line: 10, column: 7, fileHash: sha(PAGE) } }),
      'not-usage',
    )
    await rejectsWith(
      edits.apply({ ...base, change: { type: 'class', ops: [{ op: 'add', class: 'px-8' }] }, target: { file: 'src/pages/page.tsx', line: 7 } }),
      'invalid-edit',
    )
  })

  test('checks the usage file again when it changed since the panel read it', async () => {
    const { root, edits, read } = await project()
    const moved = PAGE.replace('<Button>Save</Button>', '<Button>Save changes</Button>')
    await writeFile(path.join(root, 'src/pages/page.tsx'), moved)
    const result = await edits.apply({
      ...base,
      change: { type: 'class', ops: [{ op: 'add', class: 'px-8' }] },
      target: { file: 'src/pages/page.tsx', line: 7, column: 7, fileHash: sha(PAGE) },
    })
    assert.equal(result.reresolved, true)
    assert.match(await read('src/pages/page.tsx'), /<Button className="px-8">Save changes<\/Button>/)
    // The text check still guards a stale text edit.
    await rejectsWith(
      edits.apply({ ...base, change: { type: 'text', from: 'Save', to: 'Keep' }, target: { file: 'src/pages/page.tsx', line: 7, column: 7, fileHash: sha(PAGE) } }),
      'stale',
    )
  })
})

describe('theme tokens', () => {
  test('scanTheme lists top-level declarations of @theme blocks only', () => {
    const found = scanTheme(CSS)
    assert.deepEqual(
      found.map((d) => [d.name, d.value, d.line, d.modifiers.join(' ')]),
      [
        ['--color-brand-500', 'oklch(0.58 0.2 270)', 5, ''],
        ['--color-brand-600', 'oklch(0.51 0.22 270)', 6, ''],
        ['--font-display', '"Inter Display", sans-serif', 7, ''],
        ['--radius-card', '0.875rem', 11, ''],
        ['--spacing-gutter', '1.5rem', 15, 'inline'],
      ].map(([name, value, line, mods]) => [name, value, line, mods]),
    )
    for (const d of found) assert.equal(CSS.slice(d.start, d.end), d.value)
  })

  test('checkTokenValue refuses anything that could end the declaration or the block', () => {
    for (const ok of ['oklch(0.6 0.2 250)', '#2563eb', '"Inter", sans-serif', 'calc(1rem + 2px)', '0.5rem']) assert.equal(checkTokenValue(ok), null, ok)
    for (const bad of ['', 'red; color: blue', 'red }', 'url(a', 'a)', 'red /* x */', 'red !important', '"open', 'a\nb', 'a\\62', 123]) {
      assert.notEqual(checkTokenValue(bad), null, String(bad))
    }
  })

  test('lookupTokens finds each token once, and says when it is Tailwind\'s own or defined twice', async () => {
    const { root } = await project({ 'src/extra.css': '@theme { --radius-card: 1rem; }\n', 'node_modules/x/theme.css': '@theme { --color-lib: red; }\n' })
    const tokens = await lookupTokens(root, ['--color-brand-600', '--color-blue-500', '--radius-card', '--spacing-gutter', '--color-lib', 'not-a-token'])
    assert.deepEqual(tokens, [
      { name: '--color-brand-600', defined: true, file: 'src/index.css', line: 6, value: 'oklch(0.51 0.22 270)', inline: false },
      { name: '--color-blue-500', defined: false, reason: 'default', places: [] },
      {
        name: '--radius-card',
        defined: false,
        reason: 'ambiguous',
        places: [
          { file: 'src/extra.css', line: 1 },
          { file: 'src/index.css', line: 11 },
        ],
      },
      { name: '--spacing-gutter', defined: true, file: 'src/index.css', line: 15, value: '1.5rem', inline: true },
      { name: '--color-lib', defined: false, reason: 'default', places: [] },
    ])
  })

  test('applyTokenChanges rewrites only the values, and refuses a value that changed since', () => {
    const next = applyTokenChanges(CSS, 'src/index.css', [
      { name: '--color-brand-500', from: 'oklch(0.58 0.2 270)', to: 'oklch(0.6 0.25 250)' },
      { name: '--radius-card', from: '0.875rem', to: '1rem' },
    ])
    assert.equal(next, CSS.replace('oklch(0.58 0.2 270)', 'oklch(0.6 0.25 250)').replace('--radius-card: 0.875rem', '--radius-card: 1rem'))
    assert.throws(() => applyTokenChanges(CSS, 'src/index.css', [{ name: '--color-brand-500', from: 'red', to: 'blue' }]), (e: unknown) => e instanceof TokenError && e.code === 'stale')
    assert.throws(() => applyTokenChanges(CSS, 'src/index.css', [{ name: '--color-none', from: 'red', to: 'blue' }]), (e: unknown) => e instanceof TokenError && e.code === 'not-found')
    assert.throws(() => parseTokenEdit({ file: 'src/index.css', changes: [{ name: '--x', from: 'a', to: 'b; c: d' }] }), (e: unknown) => e instanceof TokenError && e.code === 'invalid-value')
    assert.throws(() => parseTokenEdit({ file: 'src/index.css', changes: [] }), (e: unknown) => e instanceof TokenError)
  })

  test('writeChecked writes a stylesheet atomically, and undo puts it back', async () => {
    const { edits, read } = await project()
    const result = await edits.writeChecked('src/index.css', 'css', (css) =>
      applyTokenChanges(css, 'src/index.css', [{ name: '--color-brand-500', from: 'oklch(0.58 0.2 270)', to: '#2563eb' }]),
    )
    assert.equal(result.file, 'src/index.css')
    assert.equal(result.line, 5)
    assert.match(await read('src/index.css'), /--color-brand-500: #2563eb;/)
    const undone = await edits.undo()
    assert.equal(undone.file, 'src/index.css')
    assert.equal(await read('src/index.css'), CSS)
    await assert.rejects(edits.writeChecked('../x.css', 'css', (c) => c), (e: unknown) => e instanceof EditError && e.code === 'not-allowed')
    await assert.rejects(edits.writeChecked('src/pages/page.tsx', 'css', (c) => c), (e: unknown) => e instanceof EditError && e.code === 'not-allowed')
  })
})

const running: RunningHelper[] = []
after(async () => {
  for (const helper of running) await helper.close()
})

describe('scope RPCs', () => {
  test('usageTarget, applyEdit with a target, theme.lookup and applyTokenEdit over the paired WebSocket', async () => {
    const { root, read } = await project()
    const helper = await startHelper({ root, portRange: { first: 0, last: 0 }, git: async () => null })
    running.push(helper)
    const client = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    assert.ok((await client.call('pair', { code: helper.pairing.newCode().code })).result)

    const target = await client.call('usageTarget', { stamp: 'src/components/ui/button.tsx:4:10', site: { file: 'src/pages/page.tsx', line: 8, column: 7 } })
    assert.equal(target.result?.name, 'Button')
    assert.deepEqual(target.result?.classAttr.editable, ['w-full'])
    const refused = await client.call('usageTarget', { stamp: 'src/components/ui/button.tsx:4:10', site: { file: 'src/pages/page.tsx', line: 10, column: 7 } })
    assert.equal(refused.error?.code, RpcErrorCode.ResolveFailed)
    assert.equal(refused.error?.data?.reason, 'not-usage')

    const edited = await client.call('applyEdit', {
      stamp: 'src/components/ui/button.tsx:4:10',
      fileHash: sha(BUTTON),
      tag: 'button',
      change: { type: 'element', ops: [{ op: 'replace', from: 'w-full', to: 'w-1/2' }] },
      target: { file: 'src/pages/page.tsx', line: 8, column: 7, fileHash: target.result.fileHash },
    })
    assert.equal(edited.result?.scope, 'usage')
    assert.match(await read('src/pages/page.tsx'), /<Button className="w-1\/2">Buy now<\/Button>/)

    const lookup = await client.call('theme.lookup', { names: ['--color-brand-600', '--color-red-500'] })
    assert.deepEqual(
      lookup.result?.tokens.map((t: { name: string; defined: boolean }) => [t.name, t.defined]),
      [
        ['--color-brand-600', true],
        ['--color-red-500', false],
      ],
    )
    const token = await client.call('applyTokenEdit', {
      file: 'src/index.css',
      changes: [{ name: '--color-brand-600', from: 'oklch(0.51 0.22 270)', to: 'oklch(0.55 0.24 260)' }],
    })
    assert.equal(token.result?.file, 'src/index.css')
    assert.match(await read('src/index.css'), /--color-brand-600: oklch\(0\.55 0\.24 260\);/)
    const stale = await client.call('applyTokenEdit', { file: 'src/index.css', changes: [{ name: '--color-brand-600', from: 'old', to: 'red' }] })
    assert.equal(stale.error?.code, RpcErrorCode.EditFailed)
    assert.equal(stale.error?.data?.reason, 'stale')
    const bad = await client.call('applyTokenEdit', { file: 'src/index.css', changes: [{ name: '--color-brand-600', from: 'x', to: 'red}' }] })
    assert.equal(bad.error?.data?.reason, 'invalid-value')
    client.close()
  })

  test('a usage-site edit is refused while an agent holds an annotation on the usage file', async () => {
    const { root } = await project()
    const helper = await startHelper({ root, portRange: { first: 0, last: 0 }, git: async () => null })
    running.push(helper)
    const client = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    assert.ok((await client.call('pair', { code: helper.pairing.newCode().code })).result)
    const id = `ann_${'01JFSC0PE'.padEnd(26, '0')}`
    await helper.queue.add({
      id,
      request: { text: 'Change the page' },
      page: { url: 'http://localhost:5173/', route: '/' },
      targets: [{ tag: 'main', anchor: { stamp: 'src/pages/page.tsx:6:5', own: true, nth: 0, selector: 'main', fingerprint: 'main|' } }],
    })
    assert.equal((await helper.queue.claim('codex'))?.id, id)
    const refused = await client.call('applyEdit', {
      stamp: 'src/components/ui/button.tsx:4:10',
      fileHash: sha(BUTTON),
      tag: 'button',
      change: { type: 'class', ops: [{ op: 'add', class: 'px-8' }] },
      target: { file: 'src/pages/page.tsx', line: 7, column: 7, fileHash: sha(PAGE) },
    })
    assert.equal(refused.error?.data?.reason, 'agent-working')
    client.close()
  })
})
