// A small CSS parser for tests: turns stylesheet text into the RuleTree that
// the content script builds from the CSSOM. It splits shorthands into
// longhands the way Chrome's CSSOM lists them, including the case where a
// shorthand holds var() and each longhand carries the shorthand's value.
// Enough for Tailwind v4 output and hand-written snippets; not a full parser.

import type { Declaration, RuleTree } from '../../src/styles/model.ts'

const BOX = (name: string) => [`${name}-top`, `${name}-right`, `${name}-bottom`, `${name}-left`]
const LOGICAL_PAIR = (name: string, axis: 'inline' | 'block') => [`${name}-${axis}-start`, `${name}-${axis}-end`]

/** Longhands each shorthand expands to, in Chrome's order. */
const SHORTHANDS: Record<string, string[]> = {
  padding: BOX('padding'),
  margin: BOX('margin'),
  inset: ['top', 'right', 'bottom', 'left'],
  'padding-inline': LOGICAL_PAIR('padding', 'inline'),
  'padding-block': LOGICAL_PAIR('padding', 'block'),
  'margin-inline': LOGICAL_PAIR('margin', 'inline'),
  'margin-block': LOGICAL_PAIR('margin', 'block'),
  'inset-inline': ['inset-inline-start', 'inset-inline-end'],
  'inset-block': ['inset-block-start', 'inset-block-end'],
  'border-width': ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'],
  'border-style': ['border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style'],
  'border-color': ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'],
  'border-radius': ['border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'],
  gap: ['row-gap', 'column-gap'],
  overflow: ['overflow-x', 'overflow-y'],
  outline: ['outline-color', 'outline-style', 'outline-width'],
  'text-decoration': ['text-decoration-line', 'text-decoration-thickness', 'text-decoration-style', 'text-decoration-color'],
  'list-style': ['list-style-position', 'list-style-image', 'list-style-type'],
  font: ['font-style', 'font-variant-ligatures', 'font-variant-caps', 'font-variant-numeric', 'font-variant-east-asian', 'font-weight', 'font-stretch', 'font-size', 'line-height', 'font-family'],
  flex: ['flex-grow', 'flex-shrink', 'flex-basis'],
}

const BORDER_SIDES = ['top', 'right', 'bottom', 'left']

function splitWords(value: string): string[] {
  const out: string[] = []
  let depth = 0
  let current = ''
  for (const ch of value.trim()) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (/\s/.test(ch) && depth === 0) {
      if (current) out.push(current)
      current = ''
    } else current += ch
  }
  if (current) out.push(current)
  return out
}

/** Expands one declaration as Chrome's CSSOM lists it. */
export function expand(property: string, value: string, important: boolean): Declaration[] {
  const make = (p: string, v: string, via: string | null = null): Declaration => ({ property: p, value: v, important, viaShorthand: via })
  if (property === 'border') {
    const longhands = BORDER_SIDES.flatMap((s) => [`border-${s}-width`, `border-${s}-style`, `border-${s}-color`])
    if (value.includes('var(')) return longhands.map((l) => make(l, value, 'border'))
    const words = splitWords(value)
    const width = words.find((w) => /^\d|^thin|^medium|^thick/.test(w)) ?? 'medium'
    const style = words.find((w) => /^(none|hidden|solid|dashed|dotted|double|groove|ridge|inset|outset)$/.test(w)) ?? 'none'
    const color = words.find((w) => w !== width && w !== style) ?? 'currentcolor'
    return BORDER_SIDES.flatMap((s) => [make(`border-${s}-width`, width), make(`border-${s}-style`, style), make(`border-${s}-color`, color)])
  }
  const longhands = SHORTHANDS[property]
  if (!longhands) return [make(property, value)]
  if (value.includes('var(')) return longhands.map((l) => make(l, value, property))
  if (/^(inherit|initial|unset|revert|revert-layer)$/.test(value.trim())) return longhands.map((l) => make(l, value.trim()))
  const words = splitWords(value)
  if (longhands.length === 4 && words.length <= 4) {
    const [a, b = a, c = a, d = b] = words
    return longhands.map((l, i) => make(l, [a, b, c, d][i]!))
  }
  if (longhands.length === 2 && words.length <= 2) {
    const [a, b = a] = words
    return longhands.map((l, i) => make(l, [a, b][i]!))
  }
  // Other shorthands: each longhand keeps the whole value. Tests only look at where it came from.
  return longhands.map((l) => make(l, value, property))
}

/** Parses "a: b; c: d !important" into declarations. */
export function parseDeclarations(text: string): Declaration[] {
  const out: Declaration[] = []
  for (const part of splitTop(text, ';')) {
    const colon = part.indexOf(':')
    if (colon < 0) continue
    const property = part.slice(0, colon).trim().toLowerCase().startsWith('--') ? part.slice(0, colon).trim() : part.slice(0, colon).trim().toLowerCase()
    let value = part.slice(colon + 1).trim()
    const important = /!\s*important\s*$/i.test(value)
    if (important) value = value.replace(/!\s*important\s*$/i, '').trim()
    if (!property) continue
    out.push(...expand(property, value, important))
  }
  return out
}

function splitTop(text: string, separator: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (ch === separator && depth === 0) {
      out.push(text.slice(start, i))
      start = i + 1
    }
  }
  out.push(text.slice(start))
  return out.map((s) => s.trim()).filter(Boolean)
}

export function parseCss(css: string): RuleTree[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const [rules] = parseBlock(text, 0)
  return rules
}

/** Parses rules until a "}" at this depth or the end. Returns the rules and the index after the "}". */
function parseBlock(text: string, start: number): [RuleTree[], number] {
  const rules: RuleTree[] = []
  let i = start
  let prelude = ''
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '"' || ch === "'") {
      const end = text.indexOf(ch, i + 1)
      prelude += text.slice(i, end + 1)
      i = end + 1
      continue
    }
    if (ch === '\\') {
      prelude += text.slice(i, i + 2)
      i += 2
      continue
    }
    if (ch === '}') return [rules, i + 1]
    if (ch === ';') {
      const statement = prelude.trim()
      const layer = /^@layer\s+(.+)$/s.exec(statement)
      if (layer) rules.push({ type: 'layer-statement', names: layer[1]!.split(',').map((n) => n.trim()) })
      prelude = ''
      i++
      continue
    }
    if (ch === '{') {
      const head = prelude.trim()
      prelude = ''
      const bodyStart = i + 1
      if (head.startsWith('@')) {
        const [, name = '', rest = ''] = /^@([\w-]+)\s*(.*)$/s.exec(head) ?? []
        if (name === 'property') {
          const end = matchingBrace(text, i)
          const body = parseDeclarations(text.slice(bodyStart, end))
          const inherits = body.find((d) => d.property === 'inherits')?.value.trim() !== 'false'
          rules.push({ type: 'property', name: rest.trim(), inherits })
          i = end + 1
          continue
        }
        if (name === 'layer' || name === 'media' || name === 'supports' || name === 'container') {
          const [children, next] = parseBlock(text, bodyStart)
          if (name === 'layer') rules.push({ type: 'layer', name: rest.trim(), children })
          else rules.push({ type: 'condition', kind: name as 'media' | 'supports' | 'container', text: rest.trim(), children })
          i = next
          continue
        }
        // @keyframes, @font-face and the rest: skipped.
        i = matchingBrace(text, i) + 1
        continue
      }
      const [declarations, children, next] = parseStyleBody(text, bodyStart)
      rules.push({ type: 'style', selector: head.replace(/\s+/g, ' '), declarations, children })
      i = next
      continue
    }
    prelude += ch
    i++
  }
  return [rules, i]
}

/** A style rule's body: declarations and nested rules. */
function parseStyleBody(text: string, start: number): [Declaration[], RuleTree[], number] {
  const declarations: Declaration[] = []
  const children: RuleTree[] = []
  let i = start
  let current = ''
  let depth = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === '}' && depth === 0) {
      declarations.push(...parseDeclarations(current))
      return [declarations, children, i + 1]
    }
    if (ch === ';' && depth === 0) {
      declarations.push(...parseDeclarations(current))
      current = ''
      i++
      continue
    }
    if (ch === '{' && depth === 0) {
      const [nested, next] = parseBlock(`${current}{${text.slice(i + 1, matchingBrace(text, i) + 1)}`, 0)
      children.push(...nested)
      i = matchingBrace(text, i) + 1
      current = ''
      void next
      continue
    }
    current += ch
    i++
  }
  return [declarations, children, i]
}

function matchingBrace(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return text.length - 1
}
