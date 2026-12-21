import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, test } from 'node:test'
import { findHostElements } from '@annotate/vite-plugin'
import { ResolveError, parseStamp, resolveStamp } from '../src/resolve.ts'
import { CARD_TSX, makeProject } from './util.ts'

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ResolveError, String(error))
    assert.equal(error.code, code, error.message)
    return true
  })
}

describe('parseStamp', () => {
  test('splits file, line and column, keeping colons inside the path', () => {
    assert.deepEqual(parseStamp('src/App.tsx:12:5'), { file: 'src/App.tsx', line: 12, column: 5 })
    assert.deepEqual(parseStamp('src/a:b.tsx:1:1'), { file: 'src/a:b.tsx', line: 1, column: 1 })
  })

  test('refuses anything that is not a stamp', () => {
    for (const value of ['', 'src/App.tsx', 'src/App.tsx:0:1', 'src/App.tsx:1', 'src/App.tsx:1:x', 42, null, 'a'.repeat(1100) + '.tsx:1:1']) {
      assert.throws(() => parseStamp(value), (error: unknown) => error instanceof ResolveError && error.code === 'invalid-stamp')
    }
  })
})

describe('resolveStamp', () => {
  test('returns the element, its component and an exact grade', async () => {
    const root = await makeProject()
    const location = await resolveStamp(root, 'src/components/Card.tsx:5:5')
    assert.deepEqual(location, {
      file: 'src/components/Card.tsx',
      line: 5,
      column: 5,
      tag: 'section',
      component: 'Card',
      grade: 'exact',
      usage: null,
      sharedUse: null,
      fileHash: createHash('sha256').update(CARD_TSX).digest('hex'),
      classAttr: {
        kind: 'call',
        callee: 'cn',
        staticParts: ['rounded-lg'],
        editable: ['rounded-lg'],
        conditional: [],
        dynamic: true,
        canAdd: true,
        addRefusal: null,
        spreadAfter: false,
        forwardsClassName: true,
        mergesClassName: true,
      },
      text: { editable: false, value: null, reason: 'This element has no text of its own.' },
    })
    const heading = await resolveStamp(root, 'src/components/Card.tsx:6:7')
    assert.deepEqual(heading.text, { editable: true, value: 'Title', reason: null })
    assert.equal(heading.classAttr.kind, 'none')
    assert.equal((await resolveStamp(root, 'src/components/Card.tsx:6:7')).tag, 'h2')
  })

  test('refuses paths that leave the project or are not plain relative paths', async () => {
    const root = await makeProject()
    await rejectsWith(resolveStamp(root, '../outside.tsx:1:1'), 'not-allowed')
    await rejectsWith(resolveStamp(root, 'src/../../outside.tsx:1:1'), 'not-allowed')
    await rejectsWith(resolveStamp(root, '/etc/passwd.tsx:1:1'), 'not-allowed')
    await rejectsWith(resolveStamp(root, 'C:/Windows/a.tsx:1:1'), 'not-allowed')
    await rejectsWith(resolveStamp(root, 'src\\components\\Card.tsx:5:5'), 'not-allowed')
    await rejectsWith(resolveStamp(root, 'src/./components/Card.tsx:5:5'), 'not-allowed')
    await rejectsWith(resolveStamp(root, 'src//components/Card.tsx:5:5'), 'not-allowed')
  })

  test('refuses node_modules and files that are not .tsx or .jsx', async () => {
    const root = await makeProject({
      'node_modules/lib/index.tsx': 'export const A = () => <div />\n',
      'src/util.ts': 'export const x = 1\n',
    })
    await rejectsWith(resolveStamp(root, 'node_modules/lib/index.tsx:1:24'), 'not-allowed')
    await rejectsWith(resolveStamp(root, 'src/util.ts:1:1'), 'not-allowed')
  })

  test('follows symlinks and refuses targets outside the project or in node_modules', async () => {
    const outside = await makeProject({ 'Evil.tsx': 'export const A = () => <div />\n' })
    const root = await makeProject({
      ...{ 'src/components/Card.tsx': CARD_TSX },
      'node_modules/lib/index.tsx': 'export const A = () => <div />\n',
    })
    await symlink(path.join(outside, 'Evil.tsx'), path.join(root, 'src/Evil.tsx'))
    await symlink(path.join(root, 'node_modules/lib/index.tsx'), path.join(root, 'src/Lib.tsx'))
    await symlink(path.join(root, 'src/components/Card.tsx'), path.join(root, 'src/Alias.tsx'))
    await rejectsWith(resolveStamp(root, 'src/Evil.tsx:1:24'), 'outside-project')
    await rejectsWith(resolveStamp(root, 'src/Lib.tsx:1:24'), 'not-allowed')
    // A symlink inside the project resolves to the real file.
    assert.equal((await resolveStamp(root, 'src/Alias.tsx:5:5')).file, 'src/components/Card.tsx')
  })

  test('reports missing files, unparsable files and locations with no element', async () => {
    const root = await makeProject({
      'src/components/Card.tsx': CARD_TSX,
      'src/Broken.tsx': 'export const A = () => <div',
    })
    await rejectsWith(resolveStamp(root, 'src/Missing.tsx:1:1'), 'not-found')
    await rejectsWith(resolveStamp(root, 'src/Broken.tsx:1:24'), 'parse-error')
    await rejectsWith(resolveStamp(root, 'src/components/Card.tsx:3:1'), 'stale')
    await rejectsWith(resolveStamp(root, 'src/components/Card.tsx:5:6'), 'stale')
    await mkdir(path.join(root, 'src/Dir.tsx'))
    await rejectsWith(resolveStamp(root, 'src/Dir.tsx:1:1'), 'not-found')
  })

  test('refuses files over 2 MB', async () => {
    const root = await makeProject()
    await writeFile(path.join(root, 'src/Big.tsx'), `export const A = () => <div />\n//${'x'.repeat(2 * 1024 * 1024)}\n`)
    await rejectsWith(resolveStamp(root, 'src/Big.tsx:1:24'), 'too-large')
  })

  test('resolves every host element in the demo app exactly', async () => {
    const demoRoot = path.resolve(import.meta.dirname, '../../../apps/demo')
    const files = (await readdir(path.join(demoRoot, 'src'), { recursive: true }))
      .filter((name) => name.endsWith('.tsx'))
      .map((name) => `src/${name.split(path.sep).join('/')}`)
    let count = 0
    for (const file of files) {
      const code = await readFile(path.join(demoRoot, file), 'utf8')
      for (const element of findHostElements(code, { filename: file, attribute: 'data-ann-loc' }) ?? []) {
        const location = await resolveStamp(demoRoot, `${file}:${element.line}:${element.column}`)
        assert.equal(location.grade, 'exact')
        assert.equal(location.tag, element.tag)
        assert.equal(location.component, element.component)
        count++
      }
    }
    // 37 host tags in the source today (they render as 85 elements, since lists repeat them).
    assert.ok(count >= 30, `expected the demo's host tags, got ${count}`)
  })
})
