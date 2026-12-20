import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { findHostElements, isHostTag, stampJsx } from '../src/stamp.ts'

const ATTR = 'data-ann-loc'

function stamp(code: string, filename = '/project/src/App.tsx', relativePath = 'src/App.tsx') {
  return stampJsx(code, { filename, relativePath, attribute: ATTR })
}

/** Every `data-ann-loc` value in the output, in source order. */
function locs(code: string | undefined): string[] {
  return [...(code ?? '').matchAll(/data-ann-loc=(?:"([^"]*)"|\{("(?:[^"\\]|\\.)*")\})/g)].map(
    (m) => m[1] ?? (JSON.parse(m[2]!) as string),
  )
}

describe('stampJsx', () => {
  test('stamps a host element with 1-based line and column of its <', () => {
    const out = stamp('export const A = () => (\n  <div className="p-4">hi</div>\n)\n')
    assert.ok(out)
    assert.equal(out.count, 1)
    assert.equal(out.code, 'export const A = () => (\n  <div data-ann-loc="src/App.tsx:2:3" className="p-4">hi</div>\n)\n')
  })

  test('stamps host elements inside a component definition but not the component usage', () => {
    const code = [
      'function Button(props) {',
      '  return <button {...props} />',
      '}',
      'export function App() {',
      '  return <main><Button>Go</Button></main>',
      '}',
    ].join('\n')
    const out = stamp(code)
    assert.deepEqual(locs(out?.code), ['src/App.tsx:2:10', 'src/App.tsx:5:10'])
    assert.match(out!.code, /<Button>Go<\/Button>/)
    assert.match(out!.code, /<button data-ann-loc="src\/App.tsx:2:10" \{\.\.\.props\} \/>/)
  })

  test('skips fragments, member tags and namespaced tags', () => {
    const code = [
      'import { Fragment } from "react"',
      'export const A = () => (',
      '  <>',
      '    <Fragment key="a"><span /></Fragment>',
      '    <React.Fragment><motion.div /></React.Fragment>',
      '    <svg:rect />',
      '  </>',
      ')',
    ].join('\n')
    const out = stamp(code)
    assert.deepEqual(locs(out?.code), ['src/App.tsx:4:23'])
  })

  test('stamps conditional, mapped and attribute-nested elements once at their own tag', () => {
    const code = [
      'export const L = ({ items, open }) => (',
      '  <ul>',
      '    {open && <li>open</li>}',
      '    {open ? <b>yes</b> : <i>no</i>}',
      '    {items.map((item) => <li key={item}>{item}</li>)}',
      '    <Card icon={<svg><path d="M0 0" /></svg>} />',
      '  </ul>',
      ')',
    ].join('\n')
    const out = stamp(code)
    assert.deepEqual(locs(out?.code), [
      'src/App.tsx:2:3',
      'src/App.tsx:3:14',
      'src/App.tsx:4:13',
      'src/App.tsx:4:26',
      'src/App.tsx:5:26',
      'src/App.tsx:6:17',
      'src/App.tsx:6:22',
    ])
  })

  test('stamps custom elements and lowercase SVG tags', () => {
    const out = stamp('export const A = () => <my-widget><circle r="1" /></my-widget>')
    assert.deepEqual(locs(out?.code), ['src/App.tsx:1:24', 'src/App.tsx:1:35'])
  })

  test('leaves an element alone when it already has the attribute', () => {
    const out = stamp('export const A = () => <div data-ann-loc="mine"><p /></div>')
    assert.ok(out)
    assert.equal(out.count, 1)
    assert.deepEqual(locs(out.code), ['mine', 'src/App.tsx:1:49'])
  })

  test('returns null when there are no host elements', () => {
    assert.equal(stamp('export const A = () => <Button><Icon /></Button>'), null)
    assert.equal(stamp('export const n = 1'), null)
  })

  test('returns null for code that does not parse', () => {
    assert.equal(stamp('export const A = () => <div>'), null)
  })

  test('handles TypeScript syntax, including generic arrow functions', () => {
    const code = [
      'type P = { n: number }',
      'const id = <T,>(x: T): T => x',
      'export const A = ({ n }: P) => <span>{id<number>(n)}</span>',
    ].join('\n')
    assert.deepEqual(locs(stamp(code)?.code), ['src/App.tsx:3:32'])
  })

  test('parses .jsx files as JSX', () => {
    const out = stamp('export const A = () => <div />', '/project/src/A.jsx', 'src/A.jsx')
    assert.deepEqual(locs(out?.code), ['src/A.jsx:1:24'])
  })

  test('counts columns correctly after non-ASCII text', () => {
    const code = 'const s = "é😀"; export const A = () => <div />'
    const out = stamp(code)
    const column = code.indexOf('<div') + 1
    assert.deepEqual(locs(out?.code), [`src/App.tsx:1:${column}`])
    assert.match(out!.code, /<div data-ann-loc=/)
  })

  test('counts lines correctly with CRLF line endings and keeps them', () => {
    const code = 'export const A = () => (\r\n  <section>\r\n    <h2>Hi</h2>\r\n  </section>\r\n)\r\n'
    const out = stamp(code)
    assert.deepEqual(locs(out?.code), ['src/App.tsx:2:3', 'src/App.tsx:3:5'])
    assert.equal(out!.code.split('\r\n').length, code.split('\r\n').length)
  })

  test('puts paths with & or quotes in an expression container', () => {
    const out = stampJsx('export const A = () => <div />', {
      filename: '/p/src/a&b.tsx',
      relativePath: 'src/a&b "x".tsx',
      attribute: ATTR,
    })
    assert.equal(out?.code, 'export const A = () => <div data-ann-loc={"src/a&b \\"x\\".tsx:1:24"} />')
    assert.deepEqual(locs(out?.code), ['src/a&b "x".tsx:1:24'])
  })

  test('uses a custom attribute name', () => {
    const out = stampJsx('export const A = () => <div />', {
      filename: '/p/src/A.tsx',
      relativePath: 'src/A.tsx',
      attribute: 'data-src',
    })
    assert.equal(out?.code, 'export const A = () => <div data-src="src/A.tsx:1:24" />')
  })

  test('returns a source map for the edited code', () => {
    const out = stamp('export const A = () => <div />')
    assert.ok(out)
    assert.equal(out.map.version, 3)
    assert.deepEqual(out.map.sources, ['/project/src/App.tsx'])
    assert.ok(out.map.mappings.length > 0)
  })
})

describe('isHostTag', () => {
  test('treats lowercase names as host tags', () => {
    for (const name of ['div', 'svg', 'my-widget', 'foreignObject']) assert.equal(isHostTag(name), true, name)
    for (const name of ['Button', 'Fragment', '_x', '$x', 'this']) assert.equal(isHostTag(name), false, name)
  })
})

describe('findHostElements', () => {
  const find = (code: string, filename = '/project/src/App.tsx') => findHostElements(code, { filename, attribute: ATTR })

  test('lists the same locations stampJsx writes, with tag names', () => {
    const code = 'export function Card() {\n  return <section>\n    <h2>Title</h2>\n  </section>\n}\n'
    const elements = find(code)
    assert.ok(elements)
    assert.deepEqual(
      elements.map((e) => `${e.tag}@${e.line}:${e.column}`),
      ['section@2:10', 'h2@3:5'],
    )
    assert.deepEqual(locs(stamp(code)?.code), ['src/App.tsx:2:10', 'src/App.tsx:3:5'])
  })

  test('names the innermost PascalCase function, variable or class around each element', () => {
    const code = [
      'export function Page() {',
      '  const renderItem = (x) => <li>{x}</li>',
      '  return <ul>{items.map(renderItem)}</ul>',
      '}',
      'export const Button = forwardRef(function Inner(props, ref) {',
      '  return <button ref={ref} />',
      '})',
      'class Legacy extends Component { render() { return <div /> } }',
      'const tree = <p />',
    ].join('\n')
    const elements = find(code)
    assert.ok(elements)
    assert.deepEqual(
      elements.map((e) => [e.tag, e.component]),
      [['li', 'Page'], ['ul', 'Page'], ['button', 'Button'], ['div', 'Legacy'], ['p', null]],
    )
  })

  test('skips elements that already carry the attribute and returns null when the file does not parse', () => {
    assert.deepEqual(find(`const A = () => <div ${ATTR}="x" />`), [])
    assert.equal(find('const A = () => <div'), null)
  })
})
