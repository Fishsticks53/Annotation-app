import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { scanComponents } from '../src/components.ts'

describe('scanComponents', () => {
  test('lists component elements with their position and enclosing component, and the imports', () => {
    const code = [
      "import { Button as B, type ButtonProps } from '@/components/ui/button'",
      "import Card from './card'",
      "import * as UI from './ui'",
      "import type { Theme } from './theme'",
      '',
      'export function Page() {',
      '  return (',
      '    <main>',
      '      <B>Go</B>',
      '      <Card />',
      '      <UI.Badge.Small />',
      '      <motion.div />',
      '      <svg:rect />',
      '      <>{null}</>',
      '    </main>',
      '  )',
      '}',
      'const Row = () => <Card />',
    ].join('\n')
    const scan = scanComponents(code, { filename: 'page.tsx' })
    assert.ok(scan)
    assert.deepEqual(scan.elements, [
      { name: 'B', line: 9, column: 7, component: 'Page' },
      { name: 'Card', line: 10, column: 7, component: 'Page' },
      { name: 'UI.Badge.Small', line: 11, column: 7, component: 'Page' },
      { name: 'motion.div', line: 12, column: 7, component: 'Page' },
      { name: 'Card', line: 18, column: 19, component: 'Row' },
    ])
    assert.deepEqual(scan.imports, [
      { local: 'B', imported: 'Button', source: '@/components/ui/button' },
      { local: 'Card', imported: 'default', source: './card' },
      { local: 'UI', imported: '*', source: './ui' },
    ])
  })

  test('returns null when the file does not parse', () => {
    assert.equal(scanComponents('export function A() { return <div> }', { filename: 'a.tsx' }), null)
  })

  test('reads .jsx files as JSX', () => {
    const scan = scanComponents('export default function A() { return <Card /> }', { filename: 'a.jsx' })
    assert.deepEqual(scan?.elements, [{ name: 'Card', line: 1, column: 38, component: 'A' }])
  })
})
