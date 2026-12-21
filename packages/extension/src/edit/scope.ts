// Milestone 9: the scope picker. Before saving, the panel asks where the edit
// goes (spec, Build order: "this instance, the component, or the token"):
// - usage: on the <Component> where this one is rendered, such as
//   <Button className="…"> in newsletter.tsx, so only this use changes.
// - definition: on the element itself, inside the component, so every use
//   changes (what milestone 5 always did).
// - token: a theme value in the project's @theme block, so every class that
//   uses it changes, across the app.
// Kept free of React and chrome.* APIs for tests.

import type { SharedUse, TokenLookup, UsageSite, UsageTarget } from '../helper-client.ts'
import type { ClassAttrInfo, ClassDraft, ClassOp, ElementChange, TextInfo } from './model.ts'

export type EditScope = 'usage' | 'definition' | 'token'

export interface ScopeOption {
  scope: EditScope
  label: string
  /** One line on what saving in this scope changes. */
  detail: string
  available: boolean
  /** Why it is not available, when it is not. */
  reason: string | null
}

/** What the panel knows when it works out the scopes. */
export interface ScopeInput {
  location: { file: string; line: number; tag: string; component: string | null; sharedUse: SharedUse | null; classAttr: ClassAttrInfo }
  /** Elements on the page rendered from the same line. */
  instances: number
  /** The checked usage site (first of the owner chain), or null when none was found. */
  site: UsageSite | null
  /** The helper's reading of that site for writing, or why it could not read it. */
  target: { value: UsageTarget | null; error: string | null; loading: boolean }
  /** Theme tokens behind the element's styles that the project defines. */
  tokens: TokenLookup[]
}

export function scopeOptions(input: ScopeInput): ScopeOption[] {
  const { location, site, target } = input
  const component = location.component
  const shared = location.sharedUse && location.sharedUse.count > 1 ? location.sharedUse : null

  let usageReason: string | null = null
  if (!component) usageReason = 'This element is not inside a component, so there is no other place it is used from.'
  else if (!site) usageReason = `The page did not say where this ${component} is rendered, so only the component can be edited.`
  else if (site.grade !== 'likely') usageReason = `Where this ${component} is rendered is only a guess, so the helper will not write there.`
  else if (target.loading) usageReason = 'Checking the usage site…'
  else if (!target.value) usageReason = target.error ?? `The usage site of this ${component} could not be read.`

  const places = shared ? `${shared.count}${shared.truncated || shared.partial ? ' or more' : ''} places` : null
  const definedTokens = input.tokens.filter((t) => t.defined)

  return [
    {
      scope: 'usage',
      label: 'This use',
      detail: site ? `Writes to <${site.name}> in ${site.file}:${site.line}. Other uses of ${component ?? 'it'} stay as they are.` : 'Writes where this component is used.',
      available: usageReason === null,
      reason: usageReason,
    },
    {
      scope: 'definition',
      label: component ? `The component` : 'This element',
      detail: shared
        ? `Writes to ${location.file}:${location.line}, which changes every ${component} (${places}).`
        : input.instances > 1
          ? `Writes to ${location.file}:${location.line}, which renders ${input.instances} elements on this page.`
          : `Writes to ${location.file}:${location.line}.`,
      available: true,
      reason: null,
    },
    {
      scope: 'token',
      label: 'The token',
      detail:
        definedTokens.length > 0
          ? `Changes a theme value in ${[...new Set(definedTokens.map((t) => (t.defined ? t.file : '')))].join(', ')}, for every class that uses it.`
          : 'Changes a theme value, for every class that uses it.',
      available: definedTokens.length > 0,
      reason:
        definedTokens.length > 0
          ? null
          : input.tokens.length > 0
            ? "The theme values behind this element are Tailwind's own or defined in more than one place, so there is none in your @theme block to change."
            : 'No style of this element comes from a theme value in your @theme block.',
    },
  ]
}

/**
 * The scope the picker starts on: this use when the component is shared and
 * the usage site can be written, else the component. The token is never the
 * default, because it reaches furthest.
 */
export function defaultScope(options: readonly ScopeOption[], sharedCount: number): EditScope {
  const usage = options.find((o) => o.scope === 'usage')
  return sharedCount > 1 && usage?.available ? 'usage' : 'definition'
}

// --- "this use": chips and ops ---------------------------------------------

/** A class chip in the usage scope. */
export interface UsageChip {
  name: string
  /**
   * usage: written in the usage element's own className, so it can be swapped or removed there.
   * override: set inside the component (its literal, a variant or a prop); a swap adds the new class at the usage site.
   */
  kind: 'usage' | 'override'
}

/** The element's classes as the usage scope shows them, in page order, with the usage site's own classes marked. */
export function usageChips(pageClasses: readonly string[], target: UsageTarget): UsageChip[] {
  const own = new Set(target.classAttr.editable)
  const seen = new Set<string>()
  const chips: UsageChip[] = []
  for (const name of pageClasses) {
    if (seen.has(name)) continue
    seen.add(name)
    chips.push({ name, kind: own.has(name) ? 'usage' : 'override' })
  }
  // Classes the usage site writes that the page does not show yet (a conditional render, a fresh edit).
  for (const name of target.classAttr.editable) if (!seen.has(name)) chips.push({ name, kind: 'usage' })
  return chips
}

export interface UsagePlan {
  /** The change to send with the usage site as the target, or null when there is nothing to write. */
  change: ElementChange | null
  /** What the page should show while drafting: swaps as swaps when tailwind-merge resolves them, else as additions. */
  preview: ClassOp[]
  /** Parts of the draft that cannot be written at the usage site, each with the reason. */
  refusals: string[]
  /** Things worth saying before saving that do not stop it. */
  notes: string[]
}

/**
 * Turns a draft made on the element's classes into ops on the usage
 * element's className. A class written at the usage site is changed there; a
 * class set inside the component is overridden by adding the new one, which
 * tailwind-merge (through cn or twMerge) lets win.
 */
export function usagePlan(input: {
  draft: ClassDraft
  definition: ClassAttrInfo
  tag: string
  component: string
  target: UsageTarget
}): UsagePlan {
  const { draft, definition, target, component, tag } = input
  const own = new Set(target.classAttr.editable)
  const ops: ClassOp[] = []
  const preview: ClassOp[] = []
  const refusals: string[] = []
  const notes: string[] = []
  const classChanges = Object.entries(draft.changes).length + draft.added.length > 0

  if (classChanges && !definition.forwardsClassName) {
    refusals.push(
      `${component} does not pass its className prop to this <${tag}>, so classes set where it is used would not reach it. Save to the component instead, or ask your agent.`,
    )
  } else {
    const adding = (name: string) => {
      if (own.has(name) || ops.some((op) => op.op === 'add' && op.class === name)) return
      if (!target.classAttr.canAdd) {
        refusals.push(target.classAttr.addRefusal ?? `A class cannot be added to <${target.name}> in ${target.file}.`)
        return
      }
      ops.push({ op: 'add', class: name })
    }
    for (const [name, change] of Object.entries(draft.changes)) {
      if (own.has(name)) {
        if (change.kind === 'remove') ops.push({ op: 'remove', class: name })
        else if (change.to !== name) ops.push(own.has(change.to) ? { op: 'remove', class: name } : { op: 'replace', from: name, to: change.to })
        preview.push(change.kind === 'remove' ? { op: 'remove', class: name } : { op: 'replace', from: name, to: change.to })
        continue
      }
      if (change.kind === 'remove') {
        refusals.push(`${name} is set inside ${component}, so it cannot be removed for this use only. Swap it for another class, save to the component, or ask your agent.`)
        continue
      }
      if (change.to === name) continue
      adding(change.to)
      preview.push(definition.mergesClassName ? { op: 'replace', from: name, to: change.to } : { op: 'add', class: change.to })
      if (!definition.mergesClassName) {
        notes.push(
          `${component} joins classes without tailwind-merge, so ${name} and ${change.to} both apply and the stylesheet's order decides which wins. The check after saving will say.`,
        )
      }
    }
    for (const name of draft.added) {
      adding(name)
      preview.push({ op: 'add', class: name })
    }
  }

  let text: ElementChange['text'] = null
  if (draft.text !== null) {
    if (target.text.editable && target.text.value !== null) {
      if (draft.text.trim() !== target.text.value) text = { from: target.text.value, to: draft.text.trim() }
    } else {
      refusals.push(target.text.reason ?? `The text of <${target.name}> in ${target.file} cannot be edited by hand.`)
    }
  }

  const unique = [...new Set(refusals)]
  return {
    change: unique.length === 0 && (ops.length > 0 || text) ? { type: 'element', ops, text } : null,
    preview,
    refusals: unique,
    notes: [...new Set(notes)],
  }
}

/** The text the usage scope edits: the usage element's plain text child, such as "Subscribe" in <Button>Subscribe</Button>. */
export function usageText(target: UsageTarget | null): TextInfo {
  return target?.text ?? { editable: false, value: null, reason: 'The usage site has not been read yet.' }
}

// --- "the token" -------------------------------------------------------------

/** A theme token the token scope offers, with the classes on this element that use it. */
export interface TokenRow {
  name: string
  value: string
  file: string
  line: number
  inline: boolean
  /** Classes on this element whose value goes through the token, such as ["bg-brand-600"]. */
  usedBy: string[]
  /** Properties on this element whose value goes through the token. */
  properties: string[]
}

/**
 * The tokens behind the element's styles, from the style report, joined with
 * where the project defines them. Only tokens defined once in the project's
 * own stylesheets can be changed.
 */
export function tokenRows(
  properties: ReadonlyArray<{ property: string; tokens: string[]; winner: { source: { className: string | null } } | null }>,
  lookups: readonly TokenLookup[],
): TokenRow[] {
  const rows: TokenRow[] = []
  for (const lookup of lookups) {
    if (!lookup.defined) continue
    const using = properties.filter((p) => p.tokens.includes(lookup.name))
    rows.push({
      name: lookup.name,
      value: lookup.value,
      file: lookup.file,
      line: lookup.line,
      inline: lookup.inline,
      usedBy: [...new Set(using.map((p) => p.winner?.source.className).filter((c): c is string => !!c))],
      properties: using.map((p) => p.property),
    })
  }
  return rows
}

/** Token changes to send, one stylesheet at a time. Null when the draft changes nothing; an error when it spans files. */
export function tokenChange(
  rows: readonly TokenRow[],
  draft: Record<string, string>,
): { file: string; changes: Array<{ name: string; from: string; to: string }> } | { error: string } | null {
  const changes = rows
    .filter((row) => draft[row.name] !== undefined && draft[row.name]!.trim() !== '' && draft[row.name]!.trim() !== row.value)
    .map((row) => ({ file: row.file, name: row.name, from: row.value, to: draft[row.name]!.trim() }))
  if (changes.length === 0) return null
  const files = [...new Set(changes.map((c) => c.file))]
  if (files.length > 1) return { error: `These tokens are in ${files.join(' and ')}. Save the ones in one file at a time.` }
  return { file: files[0]!, changes: changes.map(({ name, from, to }) => ({ name, from, to })) }
}
