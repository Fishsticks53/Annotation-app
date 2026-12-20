import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, test } from 'node:test'
import { findHostElements } from '@annotate/vite-plugin'
import {
  EditRefusal,
  analyzeElement,
  applyChange,
  decodeJsxText,
  elementAt,
  encodeJsxText,
  offsetAt,
  validateChange,
  type EditChange,
} from '../src/jsx-edit.ts'
import { changedRange } from '../src/edits.ts'

const FILE = '/project/src/Thing.tsx'

/** Wraps JSX in a component and returns the source with the offset of the first `<tag`. */
function source(jsx: string, tag = jsx.match(/^<([a-z][a-z0-9-]*)/)![1]!) {
  const code = `import { cn } from './cn'\n\nexport function Thing({ on, styles, ...props }: any) {\n  return (\n    ${jsx}\n  )\n}\n`
  return { code, offset: code.indexOf(`<${tag}`) }
}

function analyze(jsx: string) {
  const { code, offset } = source(jsx)
  return analyzeElement(code, elementAt(code, FILE, offset)!)
}

function edit(jsx: string, change: EditChange) {
  const { code, offset } = source(jsx)
  const next = applyChange(code, FILE, offset, change)
  return { code, next, jsx: next.slice(offset, next.indexOf('\n', offset)) }
}

function refuses(jsx: string, change: EditChange, code: string) {
  const { code: text, offset } = source(jsx)
  assert.throws(
    () => applyChange(text, FILE, offset, change),
    (error: unknown) => {
      assert.ok(error instanceof EditRefusal, String(error))
      assert.equal(error.code, code, error.message)
      return true
    },
  )
}

const swap = (from: string, to: string): EditChange => ({ type: 'class', ops: [{ op: 'replace', from, to }] })
const remove = (name: string): EditChange => ({ type: 'class', ops: [{ op: 'remove', class: name }] })
const add = (name: string): EditChange => ({ type: 'class', ops: [{ op: 'add', class: name }] })

describe('reading className', () => {
  test('a string literal is static and editable', () => {
    const info = analyze('<div className="p-4 bg-white">x</div>').classAttr
    assert.equal(info.kind, 'string')
    assert.deepEqual(info.editable, ['p-4', 'bg-white'])
    assert.deepEqual(info.staticParts, ['p-4 bg-white'])
    assert.equal(info.dynamic, false)
    assert.equal(info.canAdd, true)
  })

  test('a template literal with no ${} is static; with ${} it is computed', () => {
    assert.equal(analyze('<div className={`p-4 bg-white`} />').classAttr.kind, 'template')
    assert.deepEqual(analyze('<div className={`p-4 bg-white`} />').classAttr.editable, ['p-4', 'bg-white'])
    const computed = analyze('<div className={`p-4 ${styles}`} />').classAttr
    assert.equal(computed.kind, 'dynamic')
    assert.deepEqual(computed.editable, [])
    assert.equal(computed.canAdd, false)
  })

  test('cn() keeps plain literals editable and marks conditional ones', () => {
    const info = analyze(`<div className={cn('p-4 rounded', on && 'bg-blue-500', on ? 'ring' : 'ring-0', { shadow: on }, ['m-2'], styles)} />`).classAttr
    assert.equal(info.kind, 'call')
    assert.equal(info.callee, 'cn')
    assert.deepEqual(info.editable, ['p-4', 'rounded', 'm-2'])
    assert.deepEqual(info.conditional, ['bg-blue-500', 'ring', 'ring-0', 'shadow'])
    assert.equal(info.dynamic, true, 'styles is a variable')
  })

  test('a cva call inside cn() is computed, with nothing to edit', () => {
    const info = analyze('<button className={cn(buttonVariants({ variant }), className)} {...props} />').classAttr
    assert.equal(info.kind, 'call')
    assert.deepEqual(info.editable, [])
    assert.equal(info.dynamic, true)
    assert.equal(info.canAdd, false)
    assert.match(info.addRefusal!, /no plain string literal/)
    assert.equal(info.spreadAfter, true)
  })

  test('a variable or other function is computed', () => {
    for (const jsx of ['<div className={styles} />', '<div className={make("p-4")} />', '<div className={on ? "a" : "b"} />']) {
      const info = analyze(jsx).classAttr
      assert.equal(info.kind, 'dynamic', jsx)
      assert.equal(info.canAdd, false, jsx)
    }
  })

  test('no className can take one, unless props are spread in', () => {
    assert.deepEqual(
      { kind: analyze('<div>x</div>').classAttr.kind, canAdd: analyze('<div>x</div>').classAttr.canAdd },
      { kind: 'none', canAdd: true },
    )
    const spread = analyze('<div {...props} />').classAttr
    assert.equal(spread.canAdd, false)
    assert.match(spread.addRefusal!, /spread/)
  })

  test('literals with escapes or entities are read but not rewritten', () => {
    assert.deepEqual(analyze('<div className={"p-4\\tm-2"} />').classAttr.editable, [])
    assert.deepEqual(analyze('<div className="p-4 &amp; m-2" />').classAttr.editable, [])
  })
})

describe('reading text', () => {
  test('a plain text child is editable, with entities decoded', () => {
    assert.deepEqual(analyze('<h2>Pricing &amp; plans</h2>').text, { editable: true, value: 'Pricing & plans', reason: null })
    assert.deepEqual(analyze('<a href="#">\n      Lumen\n    </a>').text, { editable: true, value: 'Lumen', reason: null })
  })

  test('mixed children, several lines, unknown entities and no text are refused with a reason', () => {
    assert.match(analyze('<p>${on} / month</p>').text.reason!, /mixed/)
    assert.match(analyze('<p>\n  one\n  two\n</p>').text.reason!, /several lines/)
    assert.match(analyze('<p>A &hellip;</p>').text.reason!, /entity/)
    assert.match(analyze('<div><span>x</span></div>').text.reason!, /no text/)
    assert.match(analyze('<div />').text.reason!, /no text/)
  })

  test('encodes and decodes the characters JSX text cannot hold', () => {
    const text = 'a < b > c {d} & e &amp; f\u00a0g'
    const encoded = encodeJsxText(text)
    assert.doesNotMatch(encoded, /[<>{}\u00a0]/)
    assert.equal(decodeJsxText(encoded), text)
    assert.equal(decodeJsxText('&#123;&#x7D;'), '{}')
  })
})

describe('class edits', () => {
  test('swaps one class in place and leaves every other byte alone', () => {
    const { code, next } = edit('<div className="p-4  bg-white\tshadow">x</div>', swap('p-4', 'p-6'))
    const diff = changedRange(code, next)
    assert.deepEqual({ before: diff.before, after: diff.after }, { before: '4', after: '6' })
    assert.ok(next.includes('className="p-6  bg-white\tshadow"'))
  })

  test('removes the first, a middle, the last and the only class, keeping the spacing around the rest', () => {
    assert.match(edit('<div className="a  b c" />', remove('a')).jsx, /className="b c"/)
    assert.match(edit('<div className="a b  c" />', remove('b')).jsx, /className="a  c"/)
    assert.match(edit('<div className="a b c" />', remove('c')).jsx, /className="a b"/)
    assert.match(edit('<div className="a" />', remove('a')).jsx, /className=""/)
  })

  test('adds after the last class of the first plain literal, or adds a className', () => {
    assert.match(edit('<div className="p-4">x</div>', add('md:p-6')).jsx, /className="p-4 md:p-6"/)
    assert.match(edit('<div className="">x</div>', add('p-6')).jsx, /className="p-6"/)
    assert.match(edit(`<div className={cn(on && 'x', 'p-4', 'm-2')} />`, add('shadow')).jsx, /'p-4 shadow', 'm-2'/)
    assert.match(edit('<div id="a">x</div>', add('p-6')).jsx, /<div className="p-6" id="a">/)
  })

  test('edits plain literals inside cn() and refuses conditional and computed classes', () => {
    const jsx = `<div className={cn('p-4 rounded', on && 'bg-blue-500', buttonVariants({ size }))} />`
    assert.match(edit(jsx, swap('rounded', 'rounded-lg')).jsx, /cn\('p-4 rounded-lg', on && 'bg-blue-500'/)
    refuses(jsx, remove('bg-blue-500'), 'conditional')
    refuses(jsx, swap('h-10', 'h-12'), 'dynamic')
    refuses('<div className="p-4" />', remove('m-2'), 'not-found')
    refuses('<div className={styles} />', add('m-2'), 'cannot-add')
  })

  test('a class written plainly and under a condition is edited where it is plain', () => {
    assert.match(edit(`<div className={cn(on && 'p-4', 'p-4 m-2')} />`, swap('p-4', 'p-6')).jsx, /cn\(on && 'p-4', 'p-6 m-2'\)/)
  })

  test('applies several ops in order, and a swap to a class already there drops the old one', () => {
    const change: EditChange = {
      type: 'class',
      ops: [
        { op: 'replace', from: 'p-4', to: 'p-6' },
        { op: 'add', class: 'shadow' },
        { op: 'remove', class: 'bg-white' },
      ],
    }
    assert.match(edit('<div className="p-4 bg-white">x</div>', change).jsx, /className="p-6 shadow"/)
    assert.match(edit('<div className="p-4 p-6">x</div>', swap('p-4', 'p-6')).jsx, /className="p-6"/)
    refuses('<div className="p-4">x</div>', add('p-4'), 'already-present')
  })

  test('edits a class string that spans lines', () => {
    const { next } = edit('<div className={`\n      p-4\n      bg-white\n    `} />', swap('bg-white', 'bg-zinc-50'))
    assert.ok(next.includes('`\n      p-4\n      bg-zinc-50\n    `'))
  })

  test('refuses class names that are not one plain class', () => {
    for (const bad of ['', 'a b', 'a"b', "a'b", 'a`b', 'a\\b', '${x}', 'a&amp;b', 'x'.repeat(201)]) {
      assert.throws(() => validateChange(add(bad)), EditRefusal, JSON.stringify(bad))
    }
    // Arbitrary values and variants with brackets, slashes and & are fine.
    validateChange(add('[&>*]:p-[17px]'))
    validateChange(add('w-1/2'))
    assert.throws(() => validateChange({ type: 'class', ops: Array.from({ length: 21 }, () => ({ op: 'add', class: 'x' })) }), EditRefusal)
    assert.throws(() => validateChange({ type: 'style' }), EditRefusal)
  })
})

describe('text edits', () => {
  test('replaces only the text, keeping the indentation around it', () => {
    const { code, next } = edit('<a href="#">\n      Lumen\n    </a>', { type: 'text', from: 'Lumen', to: 'Lumen Labs' })
    const diff = changedRange(code, next)
    assert.deepEqual({ before: diff.before, after: diff.after }, { before: '', after: ' Labs' })
  })

  test('encodes braces, angle brackets and entities so the page shows exactly the new text', () => {
    const { next } = edit('<h2>Pricing</h2>', { type: 'text', from: 'Pricing', to: 'Plans {new} & <more> &copy;' })
    assert.ok(next.includes('<h2>Plans &#123;new&#125; & &lt;more&gt; &amp;copy;</h2>'))
  })

  test('refuses stale, empty, multi-line and non-plain text', () => {
    refuses('<h2>Pricing</h2>', { type: 'text', from: 'Plans', to: 'X' }, 'stale')
    refuses('<h2>Pricing</h2>', { type: 'text', from: 'Pricing', to: '   ' }, 'invalid-edit')
    refuses('<h2>Pricing</h2>', { type: 'text', from: 'Pricing', to: 'a\nb' }, 'invalid-edit')
    refuses('<p>{on} items</p>', { type: 'text', from: 'items', to: 'X' }, 'text-not-editable')
  })
})

describe('the demo app', () => {
  const demo = path.resolve(import.meta.dirname, '../../../apps/demo/src')

  async function demoFiles(dir = demo): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true })
    const nested = await Promise.all(
      entries.map((entry) => {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) return demoFiles(full)
        return Promise.resolve(/\.[jt]sx$/.test(entry.name) ? [full] : [])
      }),
    )
    return nested.flat()
  }

  test('every static class swaps and every plain text edits without touching anything else', async () => {
    let classes = 0
    let texts = 0
    for (const file of await demoFiles()) {
      const code = await readFile(file, 'utf8')
      for (const element of findHostElements(code, { filename: file, attribute: 'data-ann-loc' }) ?? []) {
        const offset = offsetAt(code, element.line, element.column)
        const info = analyzeElement(code, elementAt(code, file, offset)!)
        for (const name of info.classAttr.editable) {
          const next = applyChange(code, file, offset, swap(name, `${name}-x`))
          const diff = changedRange(code, next)
          assert.equal(diff.after, `${diff.before}-x`, `${file} ${name}`)
          classes++
        }
        if (info.text.editable) {
          const next = applyChange(code, file, offset, { type: 'text', from: info.text.value!, to: 'Changed' })
          assert.equal(next.length - code.length, 'Changed'.length - info.text.value!.length)
          texts++
        }
      }
    }
    assert.ok(classes > 100, `swapped ${classes} classes`)
    assert.ok(texts >= 6, `edited ${texts} texts`)
  })

  test('refuses the cva-built classes of Button and Badge with a reason', async () => {
    const file = path.join(demo, 'components/ui/button.tsx')
    const code = await readFile(file, 'utf8')
    const element = findHostElements(code, { filename: file, attribute: 'data-ann-loc' })![0]!
    const offset = offsetAt(code, element.line, element.column)
    assert.throws(
      () => applyChange(code, file, offset, swap('bg-brand-600', 'bg-brand-700')),
      (error: unknown) => error instanceof EditRefusal && error.code === 'dynamic' && /variant/.test(error.message),
    )
  })
})

describe('element changes', () => {
  test('class ops and a text change land together, in one write', () => {
    const { next } = edit('<h2 className="text-xl">Pricing</h2>', {
      type: 'element',
      ops: [{ op: 'replace', from: 'text-xl', to: 'text-2xl' }],
      text: { from: 'Pricing', to: 'Plans' },
    })
    assert.ok(next.includes('<h2 className="text-2xl">Plans</h2>'))
    assert.throws(() => validateChange({ type: 'element' }), EditRefusal)
    assert.deepEqual(validateChange({ type: 'element', text: { from: 'a', to: 'b' } }), { ops: [], text: { from: 'a', to: 'b' } })
  })
})
