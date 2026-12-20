import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { sanitizePicked } from '../src/picked.ts'
import type { StyleReport } from '../src/styles/report.ts'
import { LIMITS, sanitizeStyleReport } from '../src/styles/sanitize.ts'

const source = { kind: 'tailwind', className: 'p-4', utility: 'p-4', variants: [], classOwner: null, selector: '.p-4', sheet: 0, layer: 'utilities' }
const entry = { source, value: 'calc(var(--spacing) * 4)', important: false, viaShorthand: 'padding', states: [], conditions: [] }

function report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    properties: [
      { property: 'padding-top', group: 'layout', computed: '16px', winner: entry, inheritedFrom: null, overridden: [], inactive: [], tokens: ['--spacing'], via: [] },
    ],
    sheets: [{ id: '/home/me/app/src/index.css', label: 'index.css' }],
    classes: [{ name: 'p-4', styled: true }],
    tokens: { '--spacing': '0.25rem' },
    viewport: { width: 1280, breakpoint: 'lg' },
    state: { active: [':hover'], colorScheme: 'dark' },
    skippedSheets: 0,
    readAt: 1,
    ...overrides,
  }
}

describe('style reports from the page', () => {
  test('keeps a well-formed report as is', () => {
    const clean = sanitizeStyleReport(report()) as StyleReport
    assert.deepEqual(clean, report())
  })

  test('refuses what is not an object', () => {
    assert.equal(sanitizeStyleReport(null), null)
    assert.equal(sanitizeStyleReport('x'), null)
    assert.equal(sanitizeStyleReport([]), null)
  })

  test('drops entries that point at a stylesheet that does not exist', () => {
    const bad = { ...entry, source: { ...source, sheet: 5 } }
    const clean = sanitizeStyleReport(report({ properties: [{ property: 'color', group: 'typography', computed: 'red', winner: bad }] }))!
    assert.equal(clean.properties[0]!.winner, null)
  })

  test('drops properties with odd names or groups, and unknown fields', () => {
    const clean = sanitizeStyleReport(
      report({
        properties: [
          { property: 'color<script>', group: 'typography', computed: 'red' },
          { property: 'color', group: 'evil', computed: 'red' },
          { property: 'color', group: 'typography', computed: 'red', extra: 'x' },
        ],
      }),
    )!
    assert.equal(clean.properties.length, 1)
    assert.equal('extra' in clean.properties[0]!, false)
  })

  test('bounds long strings and long lists', () => {
    const many = Array.from({ length: LIMITS.properties + 50 }, () => ({ property: 'color', group: 'typography', computed: 'x'.repeat(5000) }))
    const clean = sanitizeStyleReport(report({ properties: many }))!
    assert.equal(clean.properties.length, LIMITS.properties)
    assert.equal(clean.properties[0]!.computed.length, LIMITS.value)
  })

  test('keeps only valid tokens, states and breakpoints', () => {
    const clean = sanitizeStyleReport(
      report({ tokens: { '--ok': 'a', 'not a var': 'b' }, state: { active: [':hover', 'hover', ':x y'], colorScheme: 'sepia' }, viewport: { width: -4, breakpoint: 'l g' } }),
    )!
    assert.deepEqual(clean.tokens, { '--ok': 'a' })
    assert.deepEqual(clean.state, { active: [':hover'], colorScheme: 'light' })
    assert.deepEqual(clean.viewport, { width: 0, breakpoint: null })
  })
})

describe('picked elements', () => {
  test('carry a pick id', () => {
    assert.equal(sanitizePicked({ tag: 'div', pickId: 7, stamp: null })?.pickId, 7)
    assert.equal(sanitizePicked({ tag: 'div', pickId: -1, stamp: null })?.pickId, 0)
    assert.equal(sanitizePicked({ tag: 'div', pickId: 'x', stamp: null })?.pickId, 0)
  })
})
