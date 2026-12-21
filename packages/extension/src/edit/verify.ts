// Milestone 9: verify-after-edit. Once a save lands, the content script reads
// the element again and this module compares what it sees with what was
// asked for: the classes and text on the element, whether each new class
// actually wins a style, and for a token, whether the theme value and the
// element's styles changed. Kept free of DOM and chrome.* APIs for tests.

import type { ClassOp } from './model.ts'
import type { EditScope } from './scope.ts'
import type { PropertyReport, StyleReport } from '../styles/report.ts'

/** What the page should show once the edit has reloaded. Built by the panel when it saves. */
export interface VerifyExpectation {
  scope: EditScope
  /** Classes that must be on the element. */
  present: string[]
  /** Classes that must be gone from it. */
  absent: string[]
  /** The text the element must show, when the edit changed it. */
  text: string | null
  /** Theme values that must have changed, with the new value. */
  tokens: Array<{ name: string; value: string }>
}

/** What the content script read from the page. */
export interface VerifyReading {
  /** False when the element could not be found after the reload. */
  found: boolean
  classes: string[]
  /** The element's visible text, whitespace collapsed. */
  text: string
  styles: StyleReport | null
  /** Each expected token's value on :root, as getComputedStyle gives it. */
  tokenValues: Record<string, string>
  /** For tokens: the element's computed values before the edit, by property. */
  before: Record<string, string>
  /** Other elements rendered from the same line, and how many of them carry every expected class. */
  others: { total: number; matching: number }
}

export interface VerifyCheck {
  /** True when it matches, false when it does not. */
  ok: boolean
  label: string
}

export type VerifyStatus =
  /** Everything asked for shows on the page. */
  | 'verified'
  /** The page reloaded, but part of the edit does not show as asked. */
  | 'mismatch'
  /** The page never showed the change before the check gave up. */
  | 'timeout'
  /** The element was not on the page after the reload. */
  | 'lost'

export interface VerifyResult {
  status: VerifyStatus
  checks: VerifyCheck[]
  /** One line for the panel. */
  summary: string
}

/** What a class edit should leave on the element, by scope. */
export function classExpectation(ops: readonly ClassOp[], scope: EditScope, merges: boolean): Pick<VerifyExpectation, 'present' | 'absent'> {
  const present: string[] = []
  const absent: string[] = []
  for (const op of ops) {
    if (op.op === 'add') present.push(op.class)
    else if (op.op === 'remove') absent.push(op.class)
    else {
      present.push(op.to)
      // At the usage site a swap is an override: the old class goes only when tailwind-merge drops it.
      if (scope !== 'usage' || merges) absent.push(op.from)
    }
  }
  return { present: unique(present), absent: unique(absent).filter((name) => !present.includes(name)) }
}

/** For the usage scope: the swaps as the element sees them (A to B), so the check expects A gone when tailwind-merge drops it. */
export function usageExpectation(preview: readonly ClassOp[], merges: boolean): Pick<VerifyExpectation, 'present' | 'absent'> {
  return classExpectation(preview, merges ? 'definition' : 'usage', merges)
}

/** Whether the parts that only need the DOM (classes, text) show yet. The style checks wait for these. */
export function domReady(expect: VerifyExpectation, reading: VerifyReading): boolean {
  if (!reading.found) return false
  if (expect.present.some((name) => !reading.classes.includes(name))) return false
  if (expect.absent.some((name) => reading.classes.includes(name))) return false
  if (expect.text !== null && collapse(reading.text) !== collapse(expect.text)) return false
  for (const token of expect.tokens) {
    if (normalizeValue(reading.tokenValues[token.name] ?? '') !== normalizeValue(token.value)) return false
  }
  return true
}

/** Compares a reading with the expectation. `final` is true for the last try, when anything still missing is a failure. */
export function evaluate(expect: VerifyExpectation, reading: VerifyReading, final: boolean): VerifyResult {
  if (!reading.found) {
    return {
      status: final ? 'lost' : 'timeout',
      checks: [],
      summary: 'The element was not on the page after the reload, so the edit could not be checked. Pick it again to look.',
    }
  }
  const checks: VerifyCheck[] = []

  for (const name of expect.present) {
    if (!reading.classes.includes(name)) {
      checks.push({ ok: false, label: `${name} is not on the element.` })
      continue
    }
    checks.push(classEffect(name, reading.styles))
  }
  for (const name of expect.absent) {
    checks.push(
      reading.classes.includes(name)
        ? { ok: false, label: `${name} is still on the element.` }
        : { ok: true, label: `${name} is gone.` },
    )
  }
  if (expect.text !== null) {
    checks.push(
      collapse(reading.text) === collapse(expect.text)
        ? { ok: true, label: `The text reads "${short(expect.text)}".` }
        : { ok: false, label: `The text reads "${short(reading.text)}", not "${short(expect.text)}".` },
    )
  }
  for (const token of expect.tokens) checks.push(...tokenChecks(token, reading))

  if (expect.present.length + expect.absent.length > 0 && reading.others.total > 0) {
    const { total, matching } = reading.others
    if (expect.scope === 'usage') {
      if (matching < total) checks.push({ ok: true, label: `${total - matching} other ${plural(total - matching, 'element')} from the same line ${total - matching === 1 ? 'is' : 'are'} unchanged.` })
    } else if (expect.scope === 'definition') {
      checks.push(
        matching === total
          ? { ok: true, label: `All ${total + 1} elements rendered from this line changed.` }
          : { ok: false, label: `Only ${matching + 1} of the ${total + 1} elements rendered from this line changed.` },
      )
    }
  }

  const failed = checks.filter((c) => !c.ok)
  if (failed.length === 0) return { status: 'verified', checks, summary: 'Checked on the page: the element now shows what you asked for.' }
  const dom = domReady(expect, reading)
  if (!dom && !final) return { status: 'timeout', checks, summary: 'Waiting for the page to reload…' }
  if (!dom) {
    return {
      status: 'timeout',
      checks,
      summary: 'The file was written, but the page did not show the change in time. Vite may not have reloaded it; reload the page to look.',
    }
  }
  return { status: 'mismatch', checks, summary: `The file was written, but the page does not show all of it: ${failed[0]!.label}` }
}

/** Does a class on the element win a style, wait on a state or breakpoint, or lose to another declaration? */
function classEffect(name: string, styles: StyleReport | null): VerifyCheck {
  if (!styles) return { ok: true, label: `${name} is on the element (its styles could not be read).` }
  const wins = styles.properties.filter((p) => p.winner?.source.className === name)
  if (wins.length > 0) {
    const first = wins[0]!
    const more = wins.length > 1 ? ` and ${wins.length - 1} more` : ''
    return { ok: true, label: `${name} sets ${first.property} to ${first.computed}${more}.` }
  }
  const waiting = styles.properties.find((p) => p.inactive.some((e) => e.source.className === name))
  if (waiting) {
    const entry = waiting.inactive.find((e) => e.source.className === name)!
    const when = [...entry.states.map((s) => s.replace(/^:/, '')), ...entry.conditions.filter((c) => c.active === false).map((c) => c.text)].join(', ')
    return { ok: true, label: `${name} is on the element and applies ${when ? `when ${when}` : 'in another state'}.` }
  }
  const losing = styles.properties.find((p) => p.overridden.some((e) => e.source.className === name))
  if (losing) {
    return { ok: false, label: `${name} is on the element but loses to ${describeWinner(losing)} for ${losing.property}.` }
  }
  const report = styles.classes.find((c) => c.name === name)
  if (report?.styled) return { ok: true, label: `${name} is on the element and styled.` }
  return {
    ok: false,
    label: `${name} is on the element, but no CSS rule styles it. The class name may be wrong, or Tailwind has not generated it yet.`,
  }
}

function describeWinner(property: PropertyReport): string {
  const source = property.winner?.source
  if (!source) return 'another declaration'
  if (source.className) return source.className
  if (source.kind === 'inline') return 'the style attribute'
  return source.selector ?? 'another rule'
}

function tokenChecks(token: { name: string; value: string }, reading: VerifyReading): VerifyCheck[] {
  const now = reading.tokenValues[token.name] ?? ''
  if (normalizeValue(now) !== normalizeValue(token.value)) {
    return [{ ok: false, label: `${token.name} is ${now ? short(now) : 'not set'} on the page, not ${short(token.value)}.` }]
  }
  const checks: VerifyCheck[] = [{ ok: true, label: `${token.name} is now ${short(token.value)}.` }]
  const using = reading.styles?.properties.filter((p) => p.tokens.includes(token.name)) ?? []
  const changed = using.filter((p) => reading.before[p.property] !== undefined && reading.before[p.property] !== p.computed)
  const same = using.filter((p) => reading.before[p.property] !== undefined && reading.before[p.property] === p.computed)
  if (changed.length > 0) checks.push({ ok: true, label: `This element's ${changed[0]!.property} is now ${changed[0]!.computed}.` })
  else if (same.length > 0) {
    checks.push({
      ok: false,
      label: `This element's ${same[0]!.property} did not change. If the theme uses @theme inline, classes copy the value and need Tailwind to rebuild.`,
    })
  }
  return checks
}

/** A starting point for the polling loop, before the page has reloaded. */
export const PENDING: VerifyResult = { status: 'timeout', checks: [], summary: 'Checking the page…' }

/** Compares CSS values loosely: case of hex digits, spaces around commas and parentheses. */
export function normalizeValue(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),/])\s*/g, '$1')
    .toLowerCase()
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function short(text: string): string {
  const clean = collapse(text)
  return clean.length > 60 ? `${clean.slice(0, 59)}…` : clean
}

function plural(n: number, word: string): string {
  return n === 1 ? word : `${word}s`
}

function unique<T>(list: T[]): T[] {
  return [...new Set(list)]
}
