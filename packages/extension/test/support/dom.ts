// A stand-in DOM for tests: parses simple HTML (React's server output or
// hand-written snippets) and matches selectors against it. It is written
// separately from src/styles/selectors.ts so the two check each other.

import type { ElementView } from '../../src/styles/engine.ts'
import type { Declaration } from '../../src/styles/model.ts'
import { parseDeclarations } from './css.ts'

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'])

export class FakeElement {
  readonly tag: string
  readonly attributes = new Map<string, string>()
  readonly children: FakeElement[] = []
  parent: FakeElement | null = null
  /** State pseudo-classes the element has, such as ":hover". */
  readonly states = new Set<string>()
  text = ''

  constructor(tag: string) {
    this.tag = tag
  }

  get classes(): string[] {
    return (this.attributes.get('class') ?? '').split(/\s+/).filter(Boolean)
  }

  append(child: FakeElement): void {
    child.parent = this
    this.children.push(child)
  }

  /** Depth-first list of this element and everything inside it. */
  all(): FakeElement[] {
    return [this, ...this.children.flatMap((c) => c.all())]
  }
}

function decode(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** Parses markup into <html><body>…</body></html>, unless it already starts with <html>. */
export function parseHtml(markup: string): FakeElement {
  const html = new FakeElement('html')
  const body = new FakeElement('body')
  html.append(body)
  const stack: FakeElement[] = [body]
  const tagPattern = /<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g
  for (const match of markup.matchAll(tagPattern)) {
    if (match[4] !== undefined) {
      stack[stack.length - 1]!.text += decode(match[4])
      continue
    }
    const tag = match[1]!.toLowerCase()
    if (match[0].startsWith('</')) {
      if (stack.length > 1 && stack[stack.length - 1]!.tag === tag) stack.pop()
      continue
    }
    const element = new FakeElement(tag)
    for (const attr of match[2]!.matchAll(/([^\s=>/]+)(?:="([^"]*)")?/g)) element.attributes.set(attr[1]!.toLowerCase(), decode(attr[2] ?? ''))
    stack[stack.length - 1]!.append(element)
    if (!VOID.has(tag) && match[3] !== '/') stack.push(element)
  }
  return html
}

// --- selector matching ---------------------------------------------------

type Simple =
  | { kind: 'type'; name: string }
  | { kind: 'universal' }
  | { kind: 'class'; name: string }
  | { kind: 'id'; name: string }
  | { kind: 'attr'; name: string; op: string | null; value: string }
  | { kind: 'pseudo'; name: string; arg: string | null }

interface Step {
  compound: Simple[]
  /** Combinator to the step on the left: " ", ">", "+", "~", or null for the first. */
  combinator: string | null
}

function unescape(text: string): string {
  return text.replace(/\\([0-9a-fA-F]{1,6}\s?|.)/g, (_, e: string) => (/^[0-9a-fA-F]+\s?$/.test(e) ? String.fromCodePoint(parseInt(e, 16)) : e))
}

function ident(text: string, i: number): number {
  while (i < text.length) {
    if (text[i] === '\\') i += 2
    else if (/[-_a-zA-Z0-9]/.test(text[i]!) || text.charCodeAt(i) > 127) i++
    else break
  }
  return i
}

function close(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '\\') {
      i++
      continue
    }
    if (text[i] === '(' || text[i] === '[') depth++
    else if (text[i] === ')' || text[i] === ']') {
      depth--
      if (depth === 0) return i
    }
  }
  throw new Error(`Unclosed bracket in ${text}`)
}

export function splitList(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++
      continue
    }
    if (text[i] === '(' || text[i] === '[') depth++
    else if (text[i] === ')' || text[i] === ']') depth--
    else if (text[i] === ',' && depth === 0) {
      out.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  out.push(text.slice(start).trim())
  return out.filter(Boolean)
}

function parseComplex(selector: string): Step[] {
  const steps: Step[] = []
  let current: Step | null = null
  let next = ' '
  const flush = () => {
    if (current && current.compound.length > 0) steps.push(current)
    current = null
  }
  const push = (simple: Simple) => {
    if (!current) {
      current = { compound: [], combinator: steps.length > 0 ? next : null }
      next = ' '
    }
    current.compound.push(simple)
  }
  let i = 0
  const text = selector.trim()
  while (i < text.length) {
    const ch = text[i]!
    if (/\s/.test(ch)) {
      if (current) {
        flush()
        next = ' '
      }
      i++
      continue
    }
    if (ch === '>' || ch === '+' || ch === '~') {
      flush()
      next = ch
      i++
      continue
    }
    if (ch === '*') {
      push({ kind: 'universal' })
      i++
    } else if (ch === '.') {
      const end = ident(text, i + 1)
      push({ kind: 'class', name: unescape(text.slice(i + 1, end)) })
      i = end
    } else if (ch === '#') {
      const end = ident(text, i + 1)
      push({ kind: 'id', name: unescape(text.slice(i + 1, end)) })
      i = end
    } else if (ch === '[') {
      const end = close(text, i)
      const body = text.slice(i + 1, end)
      const m = /^\s*([^\s~|^$*=\]]+)\s*(?:([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))\s*(i)?)?\s*$/.exec(body)
      if (!m) throw new Error(`Unsupported attribute selector [${body}]`)
      push({ kind: 'attr', name: m[1]!.toLowerCase(), op: m[2] ?? null, value: m[3] ?? m[4] ?? m[5] ?? '' })
      i = end + 1
    } else if (ch === ':') {
      if (text[i + 1] === ':') throw new Error(`Pseudo-elements are filtered out before matching: ${selector}`)
      const end = ident(text, i + 1)
      const name = text.slice(i + 1, end).toLowerCase()
      if (text[end] === '(') {
        const argEnd = close(text, end)
        push({ kind: 'pseudo', name, arg: text.slice(end + 1, argEnd) })
        i = argEnd + 1
      } else {
        push({ kind: 'pseudo', name, arg: null })
        i = end
      }
    } else if (/[-_a-zA-Z\\]/.test(ch)) {
      const end = ident(text, i)
      push({ kind: 'type', name: unescape(text.slice(i, end)).toLowerCase() })
      i = end
    } else {
      throw new Error(`Unsupported selector syntax at "${text.slice(i)}" in ${selector}`)
    }
  }
  flush()
  return steps
}

/** Selectors the fake DOM cannot evaluate. They count as not matching, and tests can check the list. */
export const unsupported = new Set<string>()

export function matches(element: FakeElement, selector: string): boolean {
  return splitList(selector).some((complex) => {
    try {
      return matchSteps(element, parseComplex(complex), parseComplex(complex).length - 1)
    } catch (error) {
      unsupported.add(`${complex}: ${(error as Error).message}`)
      return false
    }
  })
}

function matchSteps(element: FakeElement, steps: Step[], index: number): boolean {
  const step = steps[index]!
  if (!matchCompound(element, step.compound)) return false
  if (index === 0) return true
  const combinator = step.combinator ?? ' '
  if (combinator === '>') return element.parent !== null && matchSteps(element.parent, steps, index - 1)
  if (combinator === ' ') {
    for (let p = element.parent; p; p = p.parent) if (matchSteps(p, steps, index - 1)) return true
    return false
  }
  const siblings = element.parent?.children ?? []
  const at = siblings.indexOf(element)
  if (combinator === '+') return at > 0 && matchSteps(siblings[at - 1]!, steps, index - 1)
  if (combinator === '~') return siblings.slice(0, at).some((s) => matchSteps(s, steps, index - 1))
  return false
}

function matchCompound(element: FakeElement, compound: Simple[]): boolean {
  return compound.every((simple) => {
    switch (simple.kind) {
      case 'universal':
        return true
      case 'type':
        return element.tag === simple.name
      case 'class':
        return element.classes.includes(simple.name)
      case 'id':
        return element.attributes.get('id') === simple.name
      case 'attr': {
        const value = element.attributes.get(simple.name)
        if (value === undefined) return false
        if (simple.op === null) return true
        if (simple.op === '=') return value === simple.value
        if (simple.op === '~=') return value.split(/\s+/).includes(simple.value)
        if (simple.op === '^=') return value.startsWith(simple.value)
        if (simple.op === '$=') return value.endsWith(simple.value)
        if (simple.op === '*=') return value.includes(simple.value)
        if (simple.op === '|=') return value === simple.value || value.startsWith(`${simple.value}-`)
        return false
      }
      case 'pseudo':
        return matchPseudo(element, simple.name, simple.arg)
    }
  })
}

const STATES = new Set(['hover', 'active', 'focus', 'focus-visible', 'focus-within', 'checked', 'visited', 'open'])

function matchPseudo(element: FakeElement, name: string, arg: string | null): boolean {
  const siblings = element.parent?.children ?? [element]
  switch (name) {
    case 'is':
    case 'where':
    case 'matches':
      return matches(element, arg ?? '')
    case 'not':
      return !matches(element, arg ?? '')
    case 'first-child':
      return siblings[0] === element
    case 'last-child':
      return siblings[siblings.length - 1] === element
    case 'only-child':
      return siblings.length === 1
    case 'nth-of-type': {
      // Plain numbers only, which is all the annotation anchors write.
      if (!arg || !/^\d+$/.test(arg.trim())) throw new Error(`Unsupported :nth-of-type(${arg})`)
      return siblings.filter((s) => s.tag === element.tag).indexOf(element) === Number(arg.trim()) - 1
    }
    case 'root':
      return element.parent === null
    case 'disabled':
      return element.attributes.has('disabled') && ['button', 'input', 'select', 'textarea', 'fieldset'].includes(element.tag)
    case 'enabled':
      return !element.attributes.has('disabled') && ['button', 'input', 'select', 'textarea'].includes(element.tag)
    case 'host':
      return false
    default:
      if (STATES.has(name)) return element.states.has(`:${name}`)
      throw new Error(`Unsupported pseudo-class :${name}`)
  }
}

export interface ViewOptions {
  computed?: (element: FakeElement, property: string) => string
}

/** ElementView over the fake DOM, cached per element so the engine's cache works. */
export function viewFactory(options: ViewOptions = {}): (element: FakeElement) => ElementView {
  const views = new Map<FakeElement, ElementView>()
  const view = (element: FakeElement): ElementView => {
    let found = views.get(element)
    if (found) return found
    found = {
      tag: element.tag,
      classes: element.classes,
      stamp: element.attributes.get('data-ann-loc') ?? null,
      matches: (selector) => matches(element, selector),
      parent: () => (element.parent ? view(element.parent) : null),
      computed: (property) => options.computed?.(element, property) ?? '',
      writingMode: () => ({ direction: element.attributes.get('dir') === 'rtl' ? 'rtl' : 'ltr', writingMode: 'horizontal-tb' }),
      inline: (): Declaration[] => parseDeclarations(element.attributes.get('style') ?? ''),
    }
    views.set(element, found)
    return found
  }
  return view
}
