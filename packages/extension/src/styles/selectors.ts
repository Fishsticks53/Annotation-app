// Selector helpers for style provenance: splitting selector lists, working out
// specificity, removing state pseudo-classes (so a `hover:` rule can be shown
// as "applies on hover" while the element is not hovered), finding the classes
// a selector names, and reading Tailwind variants out of a class name.
//
// No DOM here, so the same code runs in the content script and in Node tests.

export type Specificity = readonly [number, number, number]

/**
 * Pseudo-classes that depend on what the user is doing or on form state. They
 * are removed to find rules that would apply in another state. Structural ones
 * such as :first-child stay, because they do not change while you look.
 */
export const STATE_PSEUDOS = new Set([
  'hover',
  'active',
  'focus',
  'focus-visible',
  'focus-within',
  'visited',
  'target',
  'checked',
  'indeterminate',
  'disabled',
  'enabled',
  'required',
  'optional',
  'invalid',
  'valid',
  'user-invalid',
  'user-valid',
  'placeholder-shown',
  'autofill',
  'read-only',
  'read-write',
  'open',
  'popover-open',
  'in-range',
  'out-of-range',
  'default',
])

/** Pseudo-classes whose argument is a selector list. */
const LIST_ARG = new Set(['is', 'where', 'not', 'has', 'matches', '-webkit-any'])
const NTH_OF = new Set(['nth-child', 'nth-last-child'])
/** Old pseudo-elements written with one colon. */
const LEGACY_ELEMENTS = new Set(['before', 'after', 'first-line', 'first-letter'])

function isIdentChar(ch: string): boolean {
  return /[-_a-zA-Z0-9]/.test(ch) || ch.charCodeAt(0) > 0x7f
}

/** Length of the escape starting at `i` (which holds the backslash). */
function escapeLength(text: string, i: number): number {
  const hex = /^[0-9a-fA-F]{1,6}[ \t\n\r\f]?/.exec(text.slice(i + 1, i + 8))
  if (hex) return 1 + hex[0].length
  return i + 1 < text.length ? 2 : 1
}

/** Reads an identifier (with escapes) starting at `i`. Returns its end index. */
function readIdent(text: string, i: number): number {
  let j = i
  while (j < text.length) {
    const ch = text[j]!
    if (ch === '\\') j += escapeLength(text, j)
    else if (isIdentChar(ch)) j++
    else break
  }
  return j
}

/** Index of the bracket that closes the one at `open` ("(" or "["), skipping strings and escapes. */
function closing(text: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '[': ']' }
  const stack: string[] = [pairs[text[open]!]!]
  let i = open + 1
  while (i < text.length && stack.length > 0) {
    const ch = text[i]!
    if (ch === '\\') {
      i += escapeLength(text, i)
      continue
    }
    if (ch === '"' || ch === "'") {
      i = skipString(text, i)
      continue
    }
    if (ch === '(' || ch === '[') stack.push(pairs[ch]!)
    else if (ch === stack[stack.length - 1]) stack.pop()
    i++
  }
  return i - 1
}

function skipString(text: string, i: number): number {
  const quote = text[i]
  let j = i + 1
  while (j < text.length && text[j] !== quote) j += text[j] === '\\' ? 2 : 1
  return j + 1
}

/** Splits a selector list at its top-level commas. */
export function splitSelectorList(text: string): string[] {
  const parts: string[] = []
  let start = 0
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\\') {
      i += escapeLength(text, i)
      continue
    }
    if (ch === '"' || ch === "'") {
      i = skipString(text, i)
      continue
    }
    if (ch === '(' || ch === '[') {
      i = closing(text, i) + 1
      continue
    }
    if (ch === ',') {
      parts.push(text.slice(start, i).trim())
      start = i + 1
    }
    i++
  }
  parts.push(text.slice(start).trim())
  return parts.filter((part) => part.length > 0)
}

function add(a: Specificity, b: Specificity): Specificity {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

export function compareSpecificity(a: Specificity, b: Specificity): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

function maxOf(list: string): Specificity {
  let best: Specificity = [0, 0, 0]
  for (const part of splitSelectorList(list)) {
    const s = specificity(part)
    if (compareSpecificity(s, best) > 0) best = s
  }
  return best
}

/** Specificity of one complex selector (no top-level commas), per Selectors Level 4. */
export function specificity(selector: string): Specificity {
  let total: Specificity = [0, 0, 0]
  let i = 0
  const text = selector
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '#') {
      total = add(total, [1, 0, 0])
      i = readIdent(text, i + 1)
    } else if (ch === '.') {
      total = add(total, [0, 1, 0])
      i = readIdent(text, i + 1)
    } else if (ch === '[') {
      total = add(total, [0, 1, 0])
      i = closing(text, i) + 1
    } else if (ch === ':') {
      const element = text[i + 1] === ':'
      const nameStart = i + (element ? 2 : 1)
      const nameEnd = readIdent(text, nameStart)
      const name = text.slice(nameStart, nameEnd).toLowerCase()
      const hasArg = text[nameEnd] === '('
      const argEnd = hasArg ? closing(text, nameEnd) : nameEnd - 1
      const arg = hasArg ? text.slice(nameEnd + 1, argEnd) : ''
      if (element) {
        total = add(total, [0, 0, 1])
        if (name === 'slotted' && hasArg) total = add(total, maxOf(arg))
      } else if (LEGACY_ELEMENTS.has(name)) {
        total = add(total, [0, 0, 1])
      } else if (name === 'where') {
        // adds nothing
      } else if (LIST_ARG.has(name) && hasArg) {
        total = add(total, maxOf(arg))
      } else if (NTH_OF.has(name) && hasArg) {
        total = add(total, [0, 1, 0])
        const of = /\sof\s/i.exec(arg)
        if (of) total = add(total, maxOf(arg.slice(of.index + of[0].length)))
      } else {
        total = add(total, [0, 1, 0])
      }
      i = argEnd + 1
    } else if (ch === '\\' || isIdentChar(ch)) {
      // A type selector (possibly with a namespace prefix handled by "|").
      const end = readIdent(text, i)
      if (text[end] !== '|') total = add(total, [0, 0, 1])
      i = end
    } else if (ch === '"' || ch === "'") {
      i = skipString(text, i)
    } else {
      // *, combinators, whitespace, "|", "&"
      i++
    }
  }
  return total
}

/** True when the selector's subject is a pseudo-element, so it styles ::before and the like, not the element. */
export function targetsPseudoElement(selector: string): boolean {
  let i = 0
  while (i < selector.length) {
    const ch = selector[i]!
    if (ch === '\\') {
      i += escapeLength(selector, i)
      continue
    }
    if (ch === '"' || ch === "'") {
      i = skipString(selector, i)
      continue
    }
    if (ch === '(' || ch === '[') {
      i = closing(selector, i) + 1
      continue
    }
    if (ch === ':') {
      if (selector[i + 1] === ':') return true
      const end = readIdent(selector, i + 1)
      if (LEGACY_ELEMENTS.has(selector.slice(i + 1, end).toLowerCase())) return true
      i = end
      continue
    }
    i++
  }
  return false
}

export interface StrippedSelector {
  /** The selector without state pseudo-classes, or the input when there were none. */
  selector: string
  /** The pseudo-classes removed, such as ":hover", in order and without repeats. */
  removed: string[]
}

/**
 * Removes state pseudo-classes such as :hover and :focus-visible, also inside
 * :is() and :where(), so the result matches the element in its resting state.
 * Arguments of :not() are left alone, since dropping a state there would flip
 * its meaning. A compound left empty becomes "*".
 */
export function stripStatePseudos(selector: string): StrippedSelector {
  const removed: string[] = []
  const result = strip(selector, removed)
  return { selector: result, removed: [...new Set(removed)] }
}

function strip(text: string, removed: string[]): string {
  let out = ''
  let compoundHasContent = false
  let compoundRemoved = false
  const endCompound = () => {
    if (compoundRemoved && !compoundHasContent) out += '*'
    compoundHasContent = false
    compoundRemoved = false
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === ':' && text[i + 1] !== ':') {
      const nameEnd = readIdent(text, i + 1)
      const name = text.slice(i + 1, nameEnd).toLowerCase()
      if (text[nameEnd] === '(') {
        const close = closing(text, nameEnd)
        const arg = text.slice(nameEnd + 1, close)
        const inner = name === 'is' || name === 'where' || name === 'has' || name === 'matches' || name === '-webkit-any'
        const newArg = inner ? splitSelectorList(arg).map((part) => strip(part, removed)).join(', ') : arg
        out += text.slice(i, nameEnd + 1) + newArg + ')'
        compoundHasContent = true
        i = close + 1
        continue
      }
      if (STATE_PSEUDOS.has(name)) {
        removed.push(`:${name}`)
        compoundRemoved = true
        i = nameEnd
        continue
      }
      out += text.slice(i, nameEnd)
      compoundHasContent = true
      i = nameEnd
      continue
    }
    if (ch === ' ' || ch === '>' || ch === '+' || ch === '~' || ch === '\n' || ch === '\t') {
      endCompound()
      out += ch
      i++
      continue
    }
    if (ch === '\\') {
      const len = escapeLength(text, i)
      out += text.slice(i, i + len)
      compoundHasContent = true
      i += len
      continue
    }
    if (ch === '[' || ch === '(') {
      const close = closing(text, i)
      out += text.slice(i, close + 1)
      compoundHasContent = true
      i = close + 1
      continue
    }
    if (ch === '"' || ch === "'") {
      const end = skipString(text, i)
      out += text.slice(i, end)
      i = end
      continue
    }
    out += ch
    compoundHasContent = true
    i++
  }
  endCompound()
  return out
}

/** Turns CSS escapes back into characters: "hover\:bg-x" gives "hover:bg-x", "\31 0" gives "10". */
export function cssUnescape(text: string): string {
  return text.replace(/\\([0-9a-fA-F]{1,6}[ \t\n\r\f]?|[\s\S])/g, (_, escaped: string) => {
    if (/^[0-9a-fA-F]/.test(escaped) && /^[0-9a-fA-F]{1,6}\s?$/.test(escaped)) {
      const code = parseInt(escaped.trim(), 16)
      return code === 0 || code > 0x10ffff ? '\uFFFD' : String.fromCodePoint(code)
    }
    return escaped
  })
}

/** Every class a selector names, in order, unescaped, including those inside :is(), :where() and :not(). */
export function selectorClasses(selector: string): string[] {
  const classes: string[] = []
  let i = 0
  while (i < selector.length) {
    const ch = selector[i]!
    if (ch === '\\') {
      i += escapeLength(selector, i)
      continue
    }
    if (ch === '"' || ch === "'") {
      i = skipString(selector, i)
      continue
    }
    if (ch === '[') {
      i = closing(selector, i) + 1
      continue
    }
    if (ch === '.') {
      const end = readIdent(selector, i + 1)
      if (end > i + 1) classes.push(cssUnescape(selector.slice(i + 1, end)))
      i = end
      continue
    }
    i++
  }
  return [...new Set(classes)]
}

export interface ClassVariants {
  /** Variants in the order written, such as ["md", "hover"] for "md:hover:bg-x". */
  variants: string[]
  /** The utility itself, such as "bg-x". */
  utility: string
  /** True for Tailwind's important modifier, "!bg-x" or "bg-x!". */
  important: boolean
}

/** Splits a Tailwind class into its variants and utility. Colons inside [] or () do not split. */
export function parseClassVariants(className: string): ClassVariants {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < className.length; i++) {
    const ch = className[i]
    if (ch === '[' || ch === '(') depth++
    else if (ch === ']' || ch === ')') depth = Math.max(0, depth - 1)
    else if (ch === ':' && depth === 0) {
      parts.push(className.slice(start, i))
      start = i + 1
    }
  }
  let utility = className.slice(start)
  let important = false
  if (utility.startsWith('!')) {
    important = true
    utility = utility.slice(1)
  } else if (utility.endsWith('!')) {
    important = true
    utility = utility.slice(0, -1)
  }
  return { variants: parts, utility, important }
}
