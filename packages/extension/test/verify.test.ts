// Milestone 9: comparing what the page shows after a save with what was asked for.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { sanitizeExpectation, sanitizeVerifyResult } from '../src/edit/verify-sanitize.ts'
import { classExpectation, domReady, evaluate, normalizeValue, usageExpectation, type VerifyExpectation, type VerifyReading } from '../src/edit/verify.ts'
import type { DeclarationSource, PropertyReport, StyleEntry, StyleReport } from '../src/styles/report.ts'

function source(className: string | null): DeclarationSource {
  return { kind: className ? 'tailwind' : 'rule', className, utility: className, variants: [], classOwner: null, selector: className ? `.${className}` : 'button', sheet: 0, layer: 'utilities' }
}

function entry(className: string | null, extra: Partial<StyleEntry> = {}): StyleEntry {
  return { source: source(className), value: 'x', important: false, viaShorthand: null, states: [], conditions: [], ...extra }
}

function property(name: string, computed: string, winner: string | null, extra: Partial<PropertyReport> = {}): PropertyReport {
  return { property: name, group: 'layout', computed, winner: winner ? entry(winner) : null, inheritedFrom: null, overridden: [], inactive: [], tokens: [], via: [], ...extra }
}

function report(properties: PropertyReport[], classes: Array<[string, boolean]> = []): StyleReport {
  return {
    properties,
    sheets: [],
    classes: classes.map(([name, styled]) => ({ name, styled })),
    tokens: {},
    viewport: { width: 1280, breakpoint: 'xl' },
    state: { active: [], colorScheme: 'light' },
    skippedSheets: 0,
    readAt: 0,
  }
}

function reading(extra: Partial<VerifyReading> = {}): VerifyReading {
  return { found: true, classes: [], text: '', styles: null, tokenValues: {}, before: {}, others: { total: 0, matching: 0 }, ...extra }
}

const expectation = (extra: Partial<VerifyExpectation> = {}): VerifyExpectation => ({ scope: 'definition', present: [], absent: [], text: null, tokens: [], ...extra })

describe('expectations from a save', () => {
  test('a swap expects the new class and the old one gone, except an override without tailwind-merge', () => {
    const ops = [
      { op: 'replace' as const, from: 'p-4', to: 'p-6' },
      { op: 'add' as const, class: 'shadow-md' },
      { op: 'remove' as const, class: 'rounded' },
    ]
    assert.deepEqual(classExpectation(ops, 'definition', false), { present: ['p-6', 'shadow-md'], absent: ['p-4', 'rounded'] })
    assert.deepEqual(usageExpectation([{ op: 'replace', from: 'px-4', to: 'px-8' }], true), { present: ['px-8'], absent: ['px-4'] })
    assert.deepEqual(usageExpectation([{ op: 'add', class: 'px-8' }], false), { present: ['px-8'], absent: [] })
  })
})

describe('evaluating a reading', () => {
  test('verified when the new class wins a style, the old class is gone and the text matches', () => {
    const expect = expectation({ present: ['p-6'], absent: ['p-4'], text: 'Plans' })
    const read = reading({ classes: ['p-6', 'flex'], text: ' Plans ', styles: report([property('padding-top', '24px', 'p-6'), property('padding-left', '24px', 'p-6')]) })
    assert.equal(domReady(expect, read), true)
    const result = evaluate(expect, read, false)
    assert.equal(result.status, 'verified')
    assert.deepEqual(
      result.checks.map((c) => c.label),
      ['p-6 sets padding-top to 24px and 1 more.', 'p-4 is gone.', 'The text reads "Plans".'],
    )
  })

  test('waits while the page has not reloaded, and times out at the end', () => {
    const expect = expectation({ present: ['p-6'] })
    const old = reading({ classes: ['p-4'] })
    assert.equal(domReady(expect, old), false)
    assert.equal(evaluate(expect, old, false).summary, 'Waiting for the page to reload…')
    const last = evaluate(expect, old, true)
    assert.equal(last.status, 'timeout')
    assert.match(last.summary, /did not show the change in time/)
    assert.equal(evaluate(expect, reading({ found: false }), true).status, 'lost')
  })

  test('a class that loses to another, or that no rule styles, is a mismatch with the reason', () => {
    const expect = expectation({ scope: 'usage', present: ['px-8'] })
    const losing = evaluate(
      expect,
      reading({ classes: ['px-4', 'px-8'], styles: report([property('padding-left', '16px', 'px-4', { overridden: [entry('px-8')] })]) }),
      true,
    )
    assert.equal(losing.status, 'mismatch')
    assert.match(losing.summary, /px-8 is on the element but loses to px-4 for padding-left/)

    const unstyled = evaluate(expectation({ present: ['shadow-mdd'] }), reading({ classes: ['shadow-mdd'], styles: report([], [['shadow-mdd', false]]) }), true)
    assert.equal(unstyled.status, 'mismatch')
    assert.match(unstyled.summary, /no CSS rule styles it/)

    // A class whose property the panel does not list is fine when a rule styles it.
    assert.equal(evaluate(expectation({ present: ['isolate'] }), reading({ classes: ['isolate'], styles: report([], [['isolate', true]]) }), true).status, 'verified')
  })

  test('a class for another state or breakpoint counts as applied', () => {
    const styles = report([
      property('background-color', 'rgb(0, 0, 0)', 'bg-black', {
        inactive: [entry('hover:bg-zinc-800', { states: [':hover'] }), entry('md:bg-white', { conditions: [{ kind: 'media', text: '(width >= 48rem)', active: false }] })],
      }),
    ])
    const result = evaluate(expectation({ present: ['hover:bg-zinc-800', 'md:bg-white'] }), reading({ classes: ['bg-black', 'hover:bg-zinc-800', 'md:bg-white'], styles }), true)
    assert.equal(result.status, 'verified')
    assert.match(result.checks[0]!.label, /applies when hover/)
    assert.match(result.checks[1]!.label, /applies when \(width >= 48rem\)/)
  })

  test('the component scope expects every element from the line to change; this use reports the others left alone', () => {
    const styles = report([property('padding-left', '24px', 'p-6')])
    const partial = evaluate(expectation({ present: ['p-6'] }), reading({ classes: ['p-6'], styles, others: { total: 2, matching: 1 } }), true)
    assert.equal(partial.status, 'mismatch')
    assert.match(partial.summary, /Only 2 of the 3 elements/)
    const usage = evaluate(expectation({ scope: 'usage', present: ['p-6'] }), reading({ classes: ['p-6'], styles, others: { total: 3, matching: 0 } }), true)
    assert.equal(usage.status, 'verified')
    assert.match(usage.checks.at(-1)!.label, /3 other elements from the same line are unchanged/)
  })

  test('a token is verified when :root holds the new value and the element changed', () => {
    const expect = expectation({ scope: 'token', tokens: [{ name: '--color-brand-600', value: '#2563EB' }] })
    const styles = report([property('background-color', 'rgb(37, 99, 235)', 'bg-brand-600', { tokens: ['--color-brand-600'] })])
    const ok = evaluate(expect, reading({ tokenValues: { '--color-brand-600': '#2563eb' }, styles, before: { 'background-color': 'oklch(0.51 0.22 270)' } }), true)
    assert.equal(ok.status, 'verified')
    assert.match(ok.checks[1]!.label, /background-color is now rgb\(37, 99, 235\)/)

    const inline = evaluate(expect, reading({ tokenValues: { '--color-brand-600': '#2563eb' }, styles, before: { 'background-color': 'rgb(37, 99, 235)' } }), true)
    assert.equal(inline.status, 'mismatch')
    assert.match(inline.summary, /@theme inline/)

    const stale = evaluate(expect, reading({ tokenValues: { '--color-brand-600': 'oklch(0.51 0.22 270)' } }), true)
    assert.equal(stale.status, 'timeout')
  })

  test('normalizeValue ignores case and spacing around punctuation', () => {
    assert.equal(normalizeValue(' oklch( 0.5 0.2 270 ) '), normalizeValue('OKLCH(0.5 0.2 270)'))
    assert.equal(normalizeValue('rgb(1, 2, 3)'), normalizeValue('rgb(1,2,3)'))
  })
})

describe('sanitizing', () => {
  test('keeps only well-formed expectations and results, cut to size', () => {
    assert.equal(sanitizeExpectation({ scope: 'everything' }), null)
    assert.deepEqual(sanitizeExpectation({ scope: 'token', present: ['a', 3], tokens: [{ name: 'nope', value: 'x' }, { name: '--c', value: 'red' }] }), {
      scope: 'token',
      present: ['a'],
      absent: [],
      text: null,
      tokens: [{ name: '--c', value: 'red' }],
    })
    assert.equal(sanitizeVerifyResult({ status: 'great' }), null)
    const result = sanitizeVerifyResult({ status: 'mismatch', summary: 'x'.repeat(1000), checks: [{ ok: true, label: 'fine' }, { ok: 'yes' }] })
    assert.equal(result?.summary.length, 400)
    assert.deepEqual(result?.checks, [{ ok: true, label: 'fine' }])
  })
})
