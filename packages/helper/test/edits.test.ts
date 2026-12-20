import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { EditError, EditManager, MIN_WRITE_GAP_MS, type EditResult } from '../src/edits.ts'
import { RpcErrorCode } from '../src/rpc.ts'
import { resolveStamp } from '../src/resolve.ts'
import { startHelper, type RunningHelper } from '../src/server.ts'
import { EXTENSION_ORIGIN, connect, makeProject } from './util.ts'

const PAGE = [
  'export function Page() {',
  '  return (',
  '    <main className="mx-auto max-w-5xl px-6">',
  '      <h1 className="text-3xl font-bold">Pricing</h1>',
  '      {/* a comment that must survive */}',
  "      <p className={`text-zinc-600`}>Pick a plan — any plan ✓</p>",
  '    </main>',
  '  )',
  '}',
  '',
].join('\n')

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

async function project(content = PAGE) {
  const root = await makeProject({ 'src/Page.tsx': content })
  const file = path.join(root, 'src/Page.tsx')
  return { root, file, edits: new EditManager(root), read: () => readFile(file, 'utf8') }
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof EditError, String(error))
    assert.equal(error.code, code, error.message)
    return true
  })
}

/** Text of the file outside the range that changed, so tests can check every other byte stayed the same. */
function outside(text: string, start: number, length: number) {
  return text.slice(0, start) + text.slice(start + length)
}

describe('EditManager', () => {
  test('swaps a class in under a second, changing only that class', async () => {
    const { edits, read } = await project()
    const result = await edits.apply({
      stamp: 'src/Page.tsx:4:7',
      fileHash: sha(PAGE),
      tag: 'h1',
      change: { type: 'class', ops: [{ op: 'replace', from: 'text-3xl', to: 'text-4xl' }] },
    })
    const after = await read()
    assert.equal(after, PAGE.replace('text-3xl font-bold', 'text-4xl font-bold'))
    const at = PAGE.indexOf('text-3xl') + 'text-'.length
    assert.equal(outside(after, at, 1), outside(PAGE, at, 1))
    assert.equal(result.file, 'src/Page.tsx')
    assert.equal(result.line, 4)
    assert.equal(result.fileHash, sha(after))
    assert.equal(result.reresolved, false)
    assert.equal(result.before, '<h1 className="text-3xl font-bold">Pricing</h1>')
    assert.equal(result.after, '<h1 className="text-4xl font-bold">Pricing</h1>')
    assert.ok(result.ms < 1000, `took ${result.ms} ms`)
  })

  test('edits text with non-ASCII characters around it, byte for byte', async () => {
    const { edits, read, file } = await project()
    await edits.apply({
      stamp: 'src/Page.tsx:6:7',
      fileHash: sha(PAGE),
      tag: 'p',
      change: { type: 'text', from: 'Pick a plan — any plan ✓', to: 'Choose a plan — any plan ✓' },
    })
    assert.equal(await read(), PAGE.replace('Pick a plan', 'Choose a plan'))
    assert.deepEqual(await readFile(file), Buffer.from(PAGE.replace('Pick a plan', 'Choose a plan'), 'utf8'))
  })

  test('keeps Windows line endings and a byte order mark', async () => {
    const crlf = `\ufeff${PAGE.replace(/\n/g, '\r\n')}`
    const { edits, read } = await project(crlf)
    await edits.apply({
      stamp: 'src/Page.tsx:3:5',
      fileHash: sha(crlf),
      tag: 'main',
      change: { type: 'class', ops: [{ op: 'remove', class: 'px-6' }] },
    })
    assert.equal(await read(), crlf.replace(' px-6', ''))
  })

  test('undo restores the exact bytes, newest edit first, across files', async () => {
    const root = await makeProject({ 'src/Page.tsx': PAGE, 'src/Other.tsx': PAGE })
    const edits = new EditManager(root)
    const read = (name: string) => readFile(path.join(root, 'src', name), 'utf8')
    const swap = (from: string, to: string) => ({ type: 'class', ops: [{ op: 'replace', from, to }] })

    const first = await edits.apply({ stamp: 'src/Page.tsx:4:7', fileHash: sha(PAGE), tag: 'h1', change: swap('font-bold', 'font-black') })
    const second = await edits.apply({ stamp: 'src/Page.tsx:4:7', fileHash: first.fileHash, tag: 'h1', change: swap('text-3xl', 'text-2xl') })
    await edits.apply({ stamp: 'src/Other.tsx:3:5', fileHash: sha(PAGE), tag: 'main', change: swap('px-6', 'px-8') })
    assert.equal(await edits.canUndo(), true)

    const undoOther = await edits.undo()
    assert.equal(undoOther.file, 'src/Other.tsx')
    assert.equal(await read('Other.tsx'), PAGE)

    const undoSecond = await edits.undo()
    assert.equal(undoSecond.undid, second.historyId)
    assert.equal(undoSecond.fileHash, first.fileHash)
    assert.equal(undoSecond.line, 4)
    assert.equal(await read('Page.tsx'), PAGE.replace('font-bold', 'font-black'))

    await edits.undo()
    assert.equal(await read('Page.tsx'), PAGE)
    assert.equal(await edits.canUndo(), false)
    await rejectsWith(edits.undo(), 'nothing-to-undo')

    // The history survives a helper restart.
    const lines = (await readFile(path.join(root, '.annotate/history.jsonl'), 'utf8')).trim().split('\n')
    assert.equal(lines.length, 6)
  })

  test('undo refuses when the file changed after the edit, and leaves it alone', async () => {
    const { edits, read, file } = await project()
    await edits.apply({
      stamp: 'src/Page.tsx:4:7',
      fileHash: sha(PAGE),
      tag: 'h1',
      change: { type: 'class', ops: [{ op: 'add', class: 'underline' }] },
    })
    const handEdited = `${await read()}// edited by hand\n`
    await writeFile(file, handEdited)
    await rejectsWith(edits.undo(), 'changed-since')
    assert.equal(await read(), handEdited)
    // A fresh manager reads the same history from disk.
    await rejectsWith(new EditManager(path.dirname(path.dirname(file))).undo(), 'changed-since')
  })

  test('checks the element again when the file changed since it was picked', async () => {
    const { edits, read, file } = await project()
    const pickedHash = sha(PAGE)
    // Someone else edits another line: the stamp still points at the same <h1>, so the edit goes ahead.
    await writeFile(file, PAGE.replace('max-w-5xl', 'max-w-6xl'))
    const result = await edits.apply({
      stamp: 'src/Page.tsx:4:7',
      fileHash: pickedHash,
      tag: 'h1',
      change: { type: 'class', ops: [{ op: 'replace', from: 'font-bold', to: 'font-medium' }] },
    })
    assert.equal(result.reresolved, true)
    assert.equal(await read(), PAGE.replace('max-w-5xl', 'max-w-6xl').replace('font-bold', 'font-medium'))

    // Lines moved: the stamp now lands on another element or none.
    await writeFile(file, `// a line added above\n${PAGE}`)
    await rejectsWith(
      edits.apply({ stamp: 'src/Page.tsx:4:7', fileHash: pickedHash, tag: 'h1', change: { type: 'class', ops: [{ op: 'add', class: 'x' }] } }),
      'stale',
    )
    await writeFile(file, PAGE.replace('    <main className="mx-auto max-w-5xl px-6">', '    <main className="mx-auto max-w-5xl px-6">\n'))
    await rejectsWith(
      edits.apply({ stamp: 'src/Page.tsx:4:7', fileHash: pickedHash, tag: 'h1', change: { type: 'class', ops: [{ op: 'add', class: 'x' }] } }),
      'stale',
    )
  })

  test('refuses computed classes with a reason and writes nothing', async () => {
    const card = 'export const Card = ({ v }: any) => <div className={variants({ v })}>x</div>\n'
    const { edits, read } = await project(card)
    await assert.rejects(
      edits.apply({
        stamp: 'src/Page.tsx:1:37',
        fileHash: sha(card),
        tag: 'div',
        change: { type: 'class', ops: [{ op: 'remove', class: 'p-4' }] },
      }),
      (error: unknown) => error instanceof EditError && error.code === 'dynamic' && /agent mode/.test(error.message),
    )
    assert.equal(await read(), card)
    assert.equal(await new EditManager((await project()).root).canUndo(), false)
  })

  test('refuses stamps outside the project, in node_modules or at places it did not stamp', async () => {
    const { root, edits } = await project()
    await mkdir(path.join(root, 'node_modules/lib'), { recursive: true })
    await writeFile(path.join(root, 'node_modules/lib/x.tsx'), PAGE)
    const outsideRoot = await makeProject({ 'src/Page.tsx': PAGE })
    await symlink(path.join(outsideRoot, 'src/Page.tsx'), path.join(root, 'src/Link.tsx'))
    const change = { type: 'class', ops: [{ op: 'add', class: 'x' }] }
    const base = { fileHash: sha(PAGE), tag: 'h1', change }
    await rejectsWith(edits.apply({ ...base, stamp: '../x/src/Page.tsx:4:7' }), 'not-allowed')
    await rejectsWith(edits.apply({ ...base, stamp: 'node_modules/lib/x.tsx:4:7' }), 'not-allowed')
    await rejectsWith(edits.apply({ ...base, stamp: 'src/Link.tsx:4:7' }), 'outside-project')
    await rejectsWith(edits.apply({ ...base, stamp: 'src/Page.tsx:4:8' }), 'stale')
    await rejectsWith(edits.apply({ ...base, stamp: 'src/Page.tsx:4:7', fileHash: 'nope' }), 'invalid-edit')
    await rejectsWith(edits.apply({ ...base, stamp: 'src/Page.tsx:4:7', change: { type: 'class', ops: [{ op: 'add', class: 'a b' }] } }), 'invalid-edit')
    assert.equal(await readFile(path.join(outsideRoot, 'src/Page.tsx'), 'utf8'), PAGE)
  })

  test('refuses files that are not plain UTF-8', async () => {
    const { edits, file } = await project()
    const bytes = Buffer.concat([Buffer.from(PAGE.replace('Pricing', 'Pricing X'), 'utf8')])
    bytes[bytes.indexOf('X')] = 0xff
    await writeFile(file, bytes)
    const code = await readFile(file, 'utf8')
    await rejectsWith(
      edits.apply({ stamp: 'src/Page.tsx:4:7', fileHash: sha(code), tag: 'h1', change: { type: 'class', ops: [{ op: 'add', class: 'x' }] } }),
      'unsupported-file',
    )
    assert.deepEqual(await readFile(file), bytes)
  })

  test('runs edits to the same file one at a time, spaced so Vite sees each, and none is lost', async () => {
    const { edits, read } = await project()
    const started = performance.now()
    const results = await Promise.all(
      ['a', 'b', 'c', 'd'].map((name) =>
        edits.apply({ stamp: 'src/Page.tsx:4:7', fileHash: sha(PAGE), tag: 'h1', change: { type: 'class', ops: [{ op: 'add', class: name }] } }),
      ),
    )
    assert.equal((await read()).match(/className="text-3xl font-bold (\w) (\w) (\w) (\w)"/)?.slice(1).sort().join(''), 'abcd')
    assert.equal(results.filter((r: EditResult) => r.reresolved).length, 3)
    assert.ok(performance.now() - started >= 3 * MIN_WRITE_GAP_MS - 5, 'writes to one file are spaced out')
  })

  test('leaves no temp files behind and keeps the file mode', async () => {
    const { edits, root, file } = await project()
    if (process.platform !== 'win32') {
      const { chmod, stat } = await import('node:fs/promises')
      await chmod(file, 0o640)
      await edits.apply({ stamp: 'src/Page.tsx:4:7', fileHash: sha(PAGE), tag: 'h1', change: { type: 'class', ops: [{ op: 'add', class: 'x' }] } })
      assert.equal((await stat(file)).mode & 0o777, 0o640)
    }
    assert.deepEqual(await readdir(path.join(root, 'src')), ['Page.tsx'])
  })
})

describe('edit RPCs', () => {
  const running: RunningHelper[] = []
  after(async () => {
    await Promise.all(running.map((helper) => helper.close()))
  })

  test('resolve, applyEdit and undo over the paired WebSocket', async () => {
    const root = await makeProject({ 'src/Page.tsx': PAGE })
    const lines: string[] = []
    const helper = await startHelper({ root, portRange: { first: 0, last: 0 }, log: (line) => lines.push(line) })
    running.push(helper)

    const stranger = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    const unauthorized = await stranger.call('applyEdit', {})
    assert.equal(unauthorized.error?.code, RpcErrorCode.Unauthorized)
    stranger.close()

    const client = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    assert.ok((await client.call('pair', { code: helper.pairing.newCode().code })).result)

    const resolved = (await client.call('resolve', { stamp: 'src/Page.tsx:4:7' })).result
    assert.deepEqual(resolved.classAttr.editable, ['text-3xl', 'font-bold'])
    assert.deepEqual(resolved.text, { editable: true, value: 'Pricing', reason: null })

    const edited = await client.call('applyEdit', {
      stamp: 'src/Page.tsx:4:7',
      fileHash: resolved.fileHash,
      tag: 'h1',
      change: { type: 'text', from: 'Pricing', to: 'Plans' },
    })
    assert.ok(edited.result, JSON.stringify(edited.error))
    assert.equal(edited.result.line, 4)
    assert.ok(lines.some((line) => /^Edited src\/Page\.tsx:4 in \d+ ms$/.test(line)))
    assert.equal((await resolveStamp(root, 'src/Page.tsx:4:7')).text.value, 'Plans')

    const refused = await client.call('applyEdit', {
      stamp: 'src/Page.tsx:4:7',
      fileHash: edited.result.fileHash,
      tag: 'h1',
      change: { type: 'class', ops: [{ op: 'remove', class: 'p-4' }] },
    })
    assert.equal(refused.error?.code, RpcErrorCode.EditFailed)
    assert.equal(refused.error?.data?.reason, 'not-found')

    assert.deepEqual((await client.call('canUndo')).result, { canUndo: true })
    const undone = await client.call('undo')
    assert.equal(undone.result.undid, edited.result.historyId)
    assert.equal(await readFile(path.join(root, 'src/Page.tsx'), 'utf8'), PAGE)
    const nothing = await client.call('undo')
    assert.equal(nothing.error?.data?.reason, 'nothing-to-undo')
    client.close()
  })

  test('applyEdit refuses a file an agent has claimed an annotation on, until it is closed', async () => {
    const root = await makeProject({ 'src/Page.tsx': PAGE })
    const helper = await startHelper({ root, portRange: { first: 0, last: 0 }, git: async () => null })
    running.push(helper)
    const client = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    assert.ok((await client.call('pair', { code: helper.pairing.newCode().code })).result)

    const id = `ann_${'01JFAGENT'.padEnd(26, '0')}`
    await helper.queue.add({
      id,
      request: { text: 'Bigger heading' },
      page: { url: 'http://localhost:5173/', route: '/' },
      targets: [{ tag: 'h1', anchor: { stamp: 'src/Page.tsx:4:7', own: true, nth: 0, selector: 'h1', fingerprint: 'h1|Pricing' } }],
    })
    assert.equal((await helper.queue.claim('codex'))?.id, id)

    const edit = async () => {
      const resolved = (await client.call('resolve', { stamp: 'src/Page.tsx:4:7' })).result
      return client.call('applyEdit', { stamp: 'src/Page.tsx:4:7', fileHash: resolved.fileHash, tag: 'h1', change: { type: 'text', from: 'Pricing', to: 'Plans' } })
    }
    const refused = await edit()
    assert.equal(refused.error?.code, RpcErrorCode.EditFailed)
    assert.equal(refused.error?.data?.reason, 'agent-working')
    assert.match(refused.error!.message, /codex is working on src\/Page\.tsx/)
    assert.equal(await readFile(path.join(root, 'src/Page.tsx'), 'utf8'), PAGE)

    await helper.queue.close(id, { status: 'done', summary: 'ok' })
    assert.ok((await edit()).result)
    client.close()
  })
})
