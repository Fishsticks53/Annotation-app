import { parseSync, Visitor } from 'vite'

// Reads and rewrites the className and text of one JSX element, by character
// range only, so the rest of the file stays byte-for-byte the same. Pure
// functions over source text; edits.ts does the file system part.

/** Functions whose plain string arguments are treated as static classes. */
export const CLASS_FUNCTIONS: ReadonlySet<string> = new Set(['cn', 'clsx', 'cx', 'twMerge', 'twJoin', 'classnames', 'classNames'])

export type ClassAttrKind =
  /** className="p-4" or className={'p-4'} */
  | 'string'
  /** className={`p-4`} with no ${} */
  | 'template'
  /** className={cn('p-4', active && 'bg-blue-500')} */
  | 'call'
  /** className={styles}, a template with ${}, a cva call and anything else computed */
  | 'dynamic'
  /** No className on the element */
  | 'none'

/** What the helper found in an element's className, for the side panel and for checking edits. */
export interface ClassAttrInfo {
  kind: ClassAttrKind
  /** Name of the class function for kind "call", such as "cn". */
  callee: string | null
  /** Each plain string literal, as written, in source order. Their classes can be swapped and removed. */
  staticParts: string[]
  /** Classes in plain literals: the ones manual mode can change. */
  editable: string[]
  /** Classes in literals that only apply under a condition (`active && 'x'`, `a ? 'x' : 'y'`, `{ x: on }`). */
  conditional: string[]
  /** True when part of the className is computed (a variable, a cva call, a prop), so some classes on the page are not in this file. */
  dynamic: boolean
  /** Whether a class can be added here, and if not, why. */
  canAdd: boolean
  addRefusal: string | null
  /** A `{...props}` spread comes after className and may replace it. */
  spreadAfter: boolean
  /**
   * The className reads a `className` prop (`cn(base, className)`,
   * `className={className}`, `props.className`), so classes set where the
   * component is used reach this element. Only that name is recognised.
   */
  forwardsClassName: boolean
  /** The forwarded prop goes through tailwind-merge (`cn` or `twMerge`), so a class set at the usage site replaces a clashing one here. */
  mergesClassName: boolean
}

/** The element's text, when it is a plain JSX text child. */
export interface TextInfo {
  editable: boolean
  /** The text as the page shows it (entities decoded), when there is one. */
  value: string | null
  /** Why it cannot be edited, when it cannot. */
  reason: string | null
}

export type ClassOp =
  | { op: 'add'; class: string }
  | { op: 'remove'; class: string }
  | { op: 'replace'; from: string; to: string }

export interface TextChange {
  /** The text the panel showed, checked against the file before writing. */
  from: string
  to: string
}

/** A change to one element, as the extension sends it. "element" carries class ops and a text change together. */
export type EditChange =
  | { type: 'class'; ops: ClassOp[] }
  | ({ type: 'text' } & TextChange)
  | { type: 'element'; ops?: ClassOp[]; text?: TextChange | null }

/** A checked change: class ops first, then the text. */
export interface CheckedChange {
  ops: ClassOp[]
  text: TextChange | null
}

export type EditRefusalCode =
  | 'invalid-edit'
  | 'not-found'
  | 'dynamic'
  | 'conditional'
  | 'unsupported-literal'
  | 'already-present'
  | 'cannot-add'
  | 'text-not-editable'
  | 'stale'
  | 'parse-error'

export class EditRefusal extends Error {
  readonly code: EditRefusalCode
  constructor(code: EditRefusalCode, message: string) {
    super(message)
    this.name = 'EditRefusal'
    this.code = code
  }
}

export const MAX_OPS = 20
export const MAX_CLASS_LENGTH = 200
export const MAX_TEXT_LENGTH = 2000

// --- finding the element -------------------------------------------------

interface Span {
  start: number
  end: number
}
type Node = Span & { type: string; [key: string]: any }

export function lineStarts(code: string): number[] {
  const starts = [0]
  for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 10) starts.push(i + 1)
  return starts
}

/** UTF-16 offset of a 1-based line and column, or -1 when out of range. */
export function offsetAt(code: string, line: number, column: number): number {
  const starts = lineStarts(code)
  const start = starts[line - 1]
  if (start === undefined) return -1
  const offset = start + column - 1
  const lineEnd = starts[line] ?? code.length + 1
  return offset < lineEnd ? offset : -1
}

export function parses(code: string, filename: string): boolean {
  return parseSync(filename, code, { lang: langFor(filename) }).errors.length === 0
}

/** The JSX element whose opening tag starts at `offset`, or null. */
export function elementAt(code: string, filename: string, offset: number): Node | null {
  const parsed = parseSync(filename, code, { lang: langFor(filename) })
  if (parsed.errors.length > 0) return null
  let found: Node | null = null
  new Visitor({
    JSXElement(node) {
      if (!found && (node as unknown as Node).openingElement.start === offset) found = node as unknown as Node
    },
  }).visit(parsed.program)
  return found
}

function langFor(filename: string): 'jsx' | 'tsx' {
  return /\.jsx$/i.test(filename) ? 'jsx' : 'tsx'
}

// --- reading className ---------------------------------------------------

interface LiteralPart {
  /** Range of the literal's content, inside its quotes. */
  start: number
  end: number
  raw: string
  conditional: boolean
  /** Why this literal cannot be rewritten safely (escapes, entities), if it cannot. */
  unsafe: string | null
}

interface ClassAttrModel {
  info: ClassAttrInfo
  parts: LiteralPart[]
  /** Where to insert a new className attribute, for an element with none. */
  insertAt: number
}

function classAttrModel(code: string, element: Node): ClassAttrModel {
  const opening = element.openingElement as Node
  const attributes = opening.attributes as Node[]
  let classIndex = -1
  attributes.forEach((attr, index) => {
    if (attr.type === 'JSXAttribute' && attr.name.type === 'JSXIdentifier' && attr.name.name === 'className') classIndex = index
  })
  const hasSpread = attributes.some((attr) => attr.type === 'JSXSpreadAttribute')
  const spreadAfter = classIndex >= 0 && attributes.slice(classIndex + 1).some((attr) => attr.type === 'JSXSpreadAttribute')
  const insertAt = (opening.name as Node).end

  const parts: LiteralPart[] = []
  let kind: ClassAttrKind = 'none'
  let callee: string | null = null
  let dynamic = false

  const literal = (node: Node, conditional: boolean, jsxAttribute = false): boolean => {
    if (node.type === 'Literal' && typeof node.value === 'string') {
      const raw = code.slice(node.start + 1, node.end - 1)
      let unsafe: string | null = null
      if (raw.includes('\\')) unsafe = 'it contains escape sequences'
      else if (jsxAttribute && /&[#a-z0-9]+;/i.test(raw)) unsafe = 'it contains HTML entities'
      parts.push({ start: node.start + 1, end: node.end - 1, raw, conditional, unsafe })
      return true
    }
    if (node.type === 'TemplateLiteral' && (node.expressions as Node[]).length === 0) {
      const raw = code.slice(node.start + 1, node.end - 1)
      parts.push({ start: node.start + 1, end: node.end - 1, raw, conditional, unsafe: raw.includes('\\') ? 'it contains escape sequences' : null })
      return true
    }
    return false
  }

  const visit = (raw: Node, conditional: boolean): void => {
    const node = unwrap(raw)
    if (literal(node, conditional)) return
    switch (node.type) {
      case 'ArrayExpression':
        for (const item of node.elements as Array<Node | null>) if (item) visit(item, conditional)
        return
      case 'LogicalExpression':
        // `on && 'x'`: the left side is a condition. `a || 'x'` and `a ?? 'x'`: either side may be classes.
        if (node.operator !== '&&') visit(node.left, true)
        visit(node.right, true)
        return
      case 'ConditionalExpression':
        visit(node.consequent, true)
        visit(node.alternate, true)
        return
      case 'ObjectExpression':
        for (const property of node.properties as Node[]) {
          if (property.type !== 'Property' || property.computed) {
            dynamic = true
            continue
          }
          const key = property.key as Node
          if (key.type === 'Literal' && typeof key.value === 'string') literal(key, true)
          else if (key.type === 'Identifier') {
            parts.push({ start: key.start, end: key.end, raw: key.name as string, conditional: true, unsafe: 'it is an object key' })
          } else dynamic = true
        }
        return
      case 'Literal':
        // false, null, undefined-like values add no classes.
        return
      case 'Identifier':
        if (node.name !== 'undefined') dynamic = true
        return
      default:
        dynamic = true
    }
  }

  if (classIndex >= 0) {
    const value = attributes[classIndex]!.value as Node | null
    if (value === null) {
      kind = 'string'
    } else if (value.type === 'Literal') {
      kind = 'string'
      literal(value, false, true)
    } else if (value.type === 'JSXExpressionContainer') {
      const expression = unwrap(value.expression as Node)
      if (expression.type === 'Literal' && typeof expression.value === 'string') {
        kind = 'string'
        literal(expression, false)
      } else if (expression.type === 'TemplateLiteral' && (expression.expressions as Node[]).length === 0) {
        kind = 'template'
        literal(expression, false)
      } else if (
        expression.type === 'CallExpression' &&
        expression.callee.type === 'Identifier' &&
        CLASS_FUNCTIONS.has(expression.callee.name as string)
      ) {
        kind = 'call'
        callee = expression.callee.name as string
        for (const arg of expression.arguments as Node[]) {
          if (arg.type === 'SpreadElement') dynamic = true
          else visit(arg, false)
        }
      } else if (expression.type === 'ConditionalExpression' || expression.type === 'LogicalExpression') {
        kind = 'dynamic'
        visit(expression, false)
        dynamic = true
      } else {
        kind = 'dynamic'
        dynamic = true
      }
    } else {
      kind = 'dynamic'
      dynamic = true
    }
  }

  const plain = parts.filter((p) => !p.conditional)
  const editable = plain.filter((p) => !p.unsafe).flatMap((p) => tokens(p.raw).map((t) => t.value))
  const conditional = parts.filter((p) => p.conditional).flatMap((p) => tokens(p.raw).map((t) => t.value))

  let addRefusal: string | null = null
  if (kind === 'none') {
    if (hasSpread) addRefusal = 'This element has no className of its own and takes props from a {...spread}, so a new className could clash with it.'
  } else if (!plain.some((p) => !p.unsafe)) {
    addRefusal =
      kind === 'dynamic'
        ? 'This className is computed (a variable, variant or expression), so there is no plain string to add to.'
        : 'This className has no plain string literal to add to.'
  }

  const forwardsClassName = classIndex >= 0 && mentionsClassName(attributes[classIndex]!.value as Node | null)
  return {
    info: {
      kind,
      callee,
      staticParts: plain.map((p) => p.raw),
      editable,
      conditional,
      dynamic,
      canAdd: addRefusal === null,
      addRefusal,
      spreadAfter,
      forwardsClassName,
      mergesClassName: forwardsClassName && (callee === 'cn' || callee === 'twMerge'),
    },
    parts,
    insertAt,
  }
}

/** Whether an expression reads a `className` variable or a `.className` property anywhere inside it. */
function mentionsClassName(node: Node | null): boolean {
  if (!node || typeof node !== 'object') return false
  if (node.type === 'Identifier' && node.name === 'className') return true
  if (node.type === 'MemberExpression' && !node.computed && node.property?.type === 'Identifier' && node.property.name === 'className') {
    return true
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue
    if (Array.isArray(value)) {
      if (value.some((item) => item && typeof item === 'object' && typeof item.type === 'string' && mentionsClassName(item as Node))) return true
    } else if (value && typeof value === 'object' && typeof (value as Node).type === 'string' && mentionsClassName(value as Node)) {
      return true
    }
  }
  return false
}

/** Looks through parentheses and TypeScript-only wrappers (`as const`, `satisfies`, `!`). */
function unwrap(node: Node): Node {
  let current = node
  while (
    current.type === 'ParenthesizedExpression' ||
    current.type === 'TSAsExpression' ||
    current.type === 'TSSatisfiesExpression' ||
    current.type === 'TSNonNullExpression'
  ) {
    current = current.expression as Node
  }
  return current
}

function tokens(raw: string): Array<{ value: string; start: number; end: number }> {
  const found: Array<{ value: string; start: number; end: number }> = []
  for (const match of raw.matchAll(/\S+/g)) found.push({ value: match[0], start: match.index, end: match.index + match[0].length })
  return found
}

// --- reading text --------------------------------------------------------

interface TextModel {
  info: TextInfo
  /** Range of the trimmed text in the source, when editable. */
  start: number
  end: number
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }

/** Decodes the entities JSX text commonly uses. Returns null when it holds one this helper does not know. */
export function decodeJsxText(raw: string): string | null {
  let unknown = false
  const decoded = raw.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const point = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      if (Number.isFinite(point) && point > 0 && point <= 0x10ffff) return String.fromCodePoint(point)
      unknown = true
      return whole
    }
    const named = NAMED_ENTITIES[body]
    if (named === undefined) unknown = true
    return named ?? whole
  })
  return unknown ? null : decoded
}

/** Writes text so JSX reads it back unchanged: braces and angle brackets become entities. */
export function encodeJsxText(text: string): string {
  return text
    .replace(/&(?=#?[a-z0-9]+;)/gi, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\{/g, '&#123;')
    .replace(/\}/g, '&#125;')
    .replace(/\u00a0/g, '&nbsp;')
}

function textModel(code: string, element: Node): TextModel {
  const none = (reason: string, value: string | null = null): TextModel => ({ info: { editable: false, value, reason }, start: -1, end: -1 })
  const children = (element.children as Node[]) ?? []
  if (children.length === 0) return none('This element has no text of its own.')
  if (!children.every((child) => child.type === 'JSXText')) {
    const onlyWhitespace = children.every((child) => child.type !== 'JSXText' || code.slice(child.start, child.end).trim() === '')
    return none(
      onlyWhitespace
        ? 'This element has no text of its own.'
        : 'This text is mixed with expressions or other elements, so it is not a plain text child.',
    )
  }
  const child = children[0]!
  const raw = code.slice(child.start, child.end)
  const core = raw.trim()
  if (!core) return none('This element has no text of its own.')
  const decoded = decodeJsxText(core)
  if (/[\r\n]/.test(core)) return none('This text spans several lines in the source.', decoded === null ? null : decoded.replace(/\s+/g, ' '))
  if (decoded === null) return none('This text uses an HTML entity the helper does not rewrite.')
  const start = child.start + raw.indexOf(core)
  return { info: { editable: true, value: decoded, reason: null }, start, end: start + core.length }
}

// --- analysis for the panel ----------------------------------------------

export interface ElementEditInfo {
  classAttr: ClassAttrInfo
  text: TextInfo
}

export function analyzeElement(code: string, element: Node): ElementEditInfo {
  return { classAttr: classAttrModel(code, element).info, text: textModel(code, element).info }
}

// --- applying edits ------------------------------------------------------

export function validateChange(raw: unknown): CheckedChange {
  if (typeof raw !== 'object' || raw === null) throw new EditRefusal('invalid-edit', 'change must be an object')
  const change = raw as Record<string, unknown>
  if (change.type === 'text') return { ops: [], text: checkText(change) }
  if (change.type === 'class') return { ops: checkOps(change.ops, true), text: null }
  if (change.type === 'element') {
    const ops = change.ops === undefined ? [] : checkOps(change.ops, false)
    const text = change.text === undefined || change.text === null ? null : checkText(change.text)
    if (ops.length === 0 && !text) throw new EditRefusal('invalid-edit', 'The change has no class ops and no text')
    return { ops, text }
  }
  throw new EditRefusal('invalid-edit', 'change.type must be "class", "text" or "element"')
}

function checkText(raw: unknown): TextChange {
  const value = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  if (typeof value.from !== 'string' || typeof value.to !== 'string') {
    throw new EditRefusal('invalid-edit', 'A text change needs "from" and "to" strings')
  }
  return { from: value.from, to: value.to }
}

function checkOps(raw: unknown, required: boolean): ClassOp[] {
  if (!Array.isArray(raw) || raw.length > MAX_OPS || (required && raw.length === 0)) {
    throw new EditRefusal('invalid-edit', `A class change needs ${required ? 1 : 0} to ${MAX_OPS} ops`)
  }
  return raw.map((value: unknown): ClassOp => {
    const op = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
    if (op.op === 'add' || op.op === 'remove') return { op: op.op, class: checkClass(op.class) }
    if (op.op === 'replace') return { op: 'replace', from: checkClass(op.from), to: checkClass(op.to) }
    throw new EditRefusal('invalid-edit', 'Each op must be add, remove or replace')
  })
}

/** A class name that can go into any string literal or JSX attribute without escaping. */
function checkClass(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CLASS_LENGTH) {
    throw new EditRefusal('invalid-edit', `Class names must be 1 to ${MAX_CLASS_LENGTH} characters`)
  }
  if (/[\s"'`\\]/.test(value) || value.includes('${') || /&[#a-z0-9]+;/i.test(value)) {
    throw new EditRefusal('invalid-edit', `${JSON.stringify(value)} is not a single class name (no spaces, quotes, backslashes or entities)`)
  }
  return value
}

/**
 * Applies a change to the element whose opening tag starts at `offset`, one op
 * at a time, parsing again after each so every op sees real offsets. Only the
 * characters of the targeted literal or text change.
 */
export function applyChange(code: string, filename: string, offset: number, change: EditChange | CheckedChange): string {
  const checked = 'type' in change ? validateChange(change) : change
  let next = code
  for (const op of checked.ops) next = applyClassOp(next, mustFind(next, filename, offset), op)
  if (checked.text) next = applyText(next, mustFind(next, filename, offset), checked.text.from, checked.text.to)
  if (!parses(next, filename)) throw new EditRefusal('parse-error', 'The edited file would not parse, so nothing was written.')
  return next
}

function mustFind(code: string, filename: string, offset: number): Node {
  const element = elementAt(code, filename, offset)
  if (!element) throw new EditRefusal('stale', 'The element is no longer at that place in the file. Pick it again.')
  return element
}

function splice(code: string, start: number, end: number, text: string): string {
  return code.slice(0, start) + text + code.slice(end)
}

function applyClassOp(code: string, element: Node, op: ClassOp): string {
  const model = classAttrModel(code, element)

  if (op.op === 'add') {
    const where = findToken(model, op.class)
    if (where && !where.part.conditional && !where.part.unsafe) {
      throw new EditRefusal('already-present', `${op.class} is already in this className.`)
    }
    if (!model.info.canAdd) throw new EditRefusal('cannot-add', model.info.addRefusal ?? 'A class cannot be added here.')
    if (model.info.kind === 'none') return splice(code, model.insertAt, model.insertAt, ` className="${op.class}"`)
    const part = model.parts.find((p) => !p.conditional && !p.unsafe)!
    const last = tokens(part.raw).at(-1)
    if (!last) return splice(code, part.start, part.end, op.class)
    const at = part.start + last.end
    return splice(code, at, at, ` ${op.class}`)
  }

  const target = op.op === 'remove' ? op.class : op.from
  const where = findToken(model, target)
  if (!where) throw notInSource(model.info, target)
  if (where.part.conditional) {
    throw new EditRefusal('conditional', `${target} only applies under a condition in the source, so it is left to agent mode.`)
  }
  if (where.part.unsafe) {
    throw new EditRefusal('unsupported-literal', `${target} is in a string the helper does not rewrite, because ${where.part.unsafe}.`)
  }
  const { part, token } = where

  if (op.op === 'replace') {
    const existing = findToken(model, op.to)
    // Swapping to a class that is already there would list it twice: drop the old one instead.
    if (existing && !existing.part.conditional && !existing.part.unsafe && op.to !== op.from) {
      return removeToken(code, part, token)
    }
    return splice(code, part.start + token.start, part.start + token.end, op.to)
  }
  return removeToken(code, part, token)
}

function removeToken(code: string, part: LiteralPart, token: { start: number; end: number }): string {
  const list = tokens(part.raw)
  const index = list.findIndex((t) => t.start === token.start)
  const previous = list[index - 1]
  const next = list[index + 1]
  // Take the gap before the class, or after it when it is the first, so the rest keeps its spacing.
  if (previous) return splice(code, part.start + previous.end, part.start + token.end, '')
  if (next) return splice(code, part.start + token.start, part.start + next.start, '')
  return splice(code, part.start + token.start, part.start + token.end, '')
}

function findToken(model: ClassAttrModel, value: string) {
  // Plain, safe literals first, so a class written both plainly and under a condition is edited where it is plain.
  const ordered = [...model.parts].sort((a, b) => rank(a) - rank(b))
  for (const part of ordered) {
    const token = tokens(part.raw).find((t) => t.value === value)
    if (token) return { part, token }
  }
  return null
}

function rank(part: LiteralPart): number {
  return (part.conditional ? 2 : 0) + (part.unsafe ? 1 : 0)
}

function notInSource(info: ClassAttrInfo, value: string): EditRefusal {
  if (info.kind === 'none') return new EditRefusal('not-found', `This element has no className in its source, so ${value} comes from somewhere else.`)
  if (info.dynamic) {
    return new EditRefusal(
      'dynamic',
      `${value} is not written in this element's className; it comes from a variable, a variant (such as cva) or a prop, so it is left to agent mode.`,
    )
  }
  return new EditRefusal('not-found', `${value} is not in this element's className in the source.`)
}

function applyText(code: string, element: Node, from: string, to: string): string {
  const model = textModel(code, element)
  if (!model.info.editable) throw new EditRefusal('text-not-editable', model.info.reason ?? 'This text cannot be edited here.')
  if (model.info.value !== from) {
    throw new EditRefusal('stale', 'The text in the file is not what the panel showed. It may have changed; pick the element again.')
  }
  const text = to.trim()
  if (!text) throw new EditRefusal('invalid-edit', 'The new text is empty. Removing text is left to agent mode.')
  if (text.length > MAX_TEXT_LENGTH) throw new EditRefusal('invalid-edit', `Text edits are limited to ${MAX_TEXT_LENGTH} characters.`)
  if (/[\r\n]/.test(text)) throw new EditRefusal('invalid-edit', 'The new text must be a single line.')
  return splice(code, model.start, model.end, encodeJsxText(text))
}
