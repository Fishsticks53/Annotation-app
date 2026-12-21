// Manual mode's edits as the side panel stages them, before they are saved.
// Kept free of chrome.* APIs and React so it can be tested in Node.

/** One class change, as the helper's applyEdit takes it. */
export type ClassOp =
  | { op: 'add'; class: string }
  | { op: 'remove'; class: string }
  | { op: 'replace'; from: string; to: string }

/** A change to the selected element, as the service worker sends it to the helper. */
export interface ElementChange {
  type: 'element'
  ops: ClassOp[]
  text: { from: string; to: string } | null
}

/** What the helper's resolve says about the element's className (mirrors ClassAttrInfo in @annotate/helper). */
export interface ClassAttrInfo {
  kind: 'string' | 'template' | 'call' | 'dynamic' | 'none'
  callee: string | null
  staticParts: string[]
  editable: string[]
  conditional: string[]
  dynamic: boolean
  canAdd: boolean
  addRefusal: string | null
  spreadAfter: boolean
  /** The className reads a className prop, so classes set where the component is used reach this element. */
  forwardsClassName: boolean
  /** That prop goes through tailwind-merge, so a class set at the usage site replaces a clashing one. */
  mergesClassName: boolean
}

/** What the helper's resolve says about the element's text (mirrors TextInfo in @annotate/helper). */
export interface TextInfo {
  editable: boolean
  value: string | null
  reason: string | null
}

/** State changes the panel offers when adding a class. Empty means always. */
export const VARIANTS: ReadonlyArray<{ prefix: string; label: string }> = [
  { prefix: '', label: 'always' },
  { prefix: 'hover:', label: 'hover' },
  { prefix: 'focus:', label: 'focus' },
  { prefix: 'focus-visible:', label: 'keyboard focus' },
  { prefix: 'active:', label: 'pressed' },
  { prefix: 'sm:', label: 'sm and up' },
  { prefix: 'md:', label: 'md and up' },
  { prefix: 'lg:', label: 'lg and up' },
  { prefix: 'xl:', label: 'xl and up' },
  { prefix: 'dark:', label: 'dark mode' },
]

/** A class the user typed: one token, no quotes or backslashes, like the helper accepts. */
export function isValidClass(value: string): boolean {
  return value.length > 0 && value.length <= 200 && !/[\s"'`\\]/.test(value) && !value.includes('${') && !/&[#a-z0-9]+;/i.test(value)
}

/** True for arbitrary values such as p-[17px], which skip the theme. */
export function isRawValue(value: string): boolean {
  return /\[[^\]]*\]/.test(value.replace(/^\[[^\]]*\]:/, ''))
}

/** Puts a variant prefix in front of a class, unless the class already starts with it. */
export function withVariant(prefix: string, value: string): string {
  const name = value.trim()
  return !prefix || name.startsWith(prefix) ? name : `${prefix}${name}`
}

/** Per source class: kept, removed, or swapped for another. */
export interface ClassDraft {
  changes: Record<string, { kind: 'remove' } | { kind: 'replace'; to: string }>
  added: string[]
  text: string | null
}

export const EMPTY_DRAFT: ClassDraft = { changes: {}, added: [], text: null }

export function draftOps(draft: ClassDraft, info: ClassAttrInfo): ClassOp[] {
  const ops: ClassOp[] = []
  for (const name of info.editable) {
    const change = draft.changes[name]
    if (!change) continue
    if (change.kind === 'remove') ops.push({ op: 'remove', class: name })
    else if (change.to !== name) ops.push({ op: 'replace', from: name, to: change.to })
  }
  for (const name of draft.added) ops.push({ op: 'add', class: name })
  return ops
}

/** The change to save, or null when the draft changes nothing. */
export function draftChange(draft: ClassDraft, info: ClassAttrInfo, text: TextInfo): ElementChange | null {
  const ops = draftOps(draft, info)
  const textChange =
    text.editable && text.value !== null && draft.text !== null && draft.text.trim() !== text.value
      ? { from: text.value, to: draft.text.trim() }
      : null
  return ops.length > 0 || textChange ? { type: 'element', ops, text: textChange } : null
}

/** Applies class ops to a class list read from the page, for the live preview. */
export function previewClasses(classes: readonly string[], ops: readonly ClassOp[]): string[] {
  let next = [...classes]
  for (const op of ops) {
    if (op.op === 'remove') next = next.filter((name) => name !== op.class)
    else if (op.op === 'add') {
      if (!next.includes(op.class)) next.push(op.class)
    } else {
      const index = next.indexOf(op.from)
      if (index === -1) {
        if (!next.includes(op.to)) next.push(op.to)
      } else if (next.includes(op.to)) next.splice(index, 1)
      else next[index] = op.to
    }
  }
  return next
}

/** Classes on the page that the element's own source does not write: they come from a variant, a prop or a variable. */
export function pageOnlyClasses(pageClasses: readonly string[], info: ClassAttrInfo): string[] {
  const known = new Set([...info.editable, ...info.conditional])
  return pageClasses.filter((name) => !known.has(name))
}

/** The class an edited chip would show, for the draft list. */
export function draftedName(draft: ClassDraft, name: string): string | null {
  const change = draft.changes[name]
  if (!change) return name
  return change.kind === 'remove' ? null : change.to
}
