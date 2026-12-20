// The style report: what the side panel shows for a picked element, and what
// milestone 6 will copy into an annotation's "styles". Plain data, so it can go
// through chrome.runtime messages and chrome.storage.session.

import type { Condition } from './model.ts'
import type { PropertyGroup } from './properties.ts'

export type SourceKind = 'tailwind' | 'rule' | 'inline'

/** Where one declaration lives. */
export interface DeclarationSource {
  kind: SourceKind
  /** For a Tailwind source, the class as written in the markup, such as "md:hover:bg-brand-700". */
  className: string | null
  /** The class without its variants, such as "bg-brand-700". */
  utility: string | null
  /** Tailwind variants in the order written, such as ["md", "hover"]. */
  variants: string[]
  /** Tag of the ancestor that carries the class, when it is not the element itself (space-y-2 styles children). */
  classOwner: string | null
  /** The selector that matched, as the stylesheet writes it. Null for inline styles. */
  selector: string | null
  /** Index into StyleReport.sheets, or -1 for the element's style attribute. */
  sheet: number
  /** Cascade layer, such as "utilities" or "base". Null when unlayered. */
  layer: string | null
}

export interface StyleEntry {
  source: DeclarationSource
  /** The value as written, such as "var(--color-brand-600)". */
  value: string
  important: boolean
  /** Set when the value came from a shorthand, such as "padding". */
  viaShorthand: string | null
  /** State pseudo-classes the element does not have right now, such as [":hover"]. Empty when it applies now. */
  states: string[]
  /** The @media, @supports and @container conditions around the rule, with whether each holds now. */
  conditions: Condition[]
}

export interface InheritedFrom {
  tag: string
  /** The ancestor's own data-ann-loc, if it has one. */
  stamp: string | null
  entry: StyleEntry
}

/** A custom property the value goes through, and which declaration set it. Example: --tw-ring-color set by ring-brand-500. */
export interface ViaVariable {
  variable: string
  source: DeclarationSource
  value: string
}

export interface PropertyReport {
  property: string
  group: PropertyGroup
  /** getComputedStyle's value right now. */
  computed: string
  /** The declaration that wins on this element. Null when the value is inherited or the browser's default. */
  winner: StyleEntry | null
  /** Set when the value comes from an ancestor: no declaration here, or the winner says "inherit". */
  inheritedFrom: InheritedFrom | null
  /** Declarations that apply now but lose to the winner. */
  overridden: StyleEntry[]
  /** Declarations waiting on a state (hover, focus...) or a condition (breakpoint, dark mode). */
  inactive: StyleEntry[]
  /** Theme variables behind the value, nearest first, such as ["--color-brand-600"]. */
  tokens: string[]
  via: ViaVariable[]
}

export interface ClassReport {
  name: string
  /** True when at least one rule matching this element names the class. */
  styled: boolean
}

export interface StyleReport {
  properties: PropertyReport[]
  /** Stylesheets that sources point at. `label` is project-relative once the helper has seen it, else a file name. */
  sheets: Array<{ id: string | null; label: string }>
  classes: ClassReport[]
  /** Theme variables used above, with their value on :root. */
  tokens: Record<string, string>
  viewport: { width: number; breakpoint: string | null }
  state: {
    /** State pseudo-classes the element had when read, such as [":hover"]. */
    active: string[]
    colorScheme: 'light' | 'dark'
  }
  /** Stylesheets the content script could not read (cross-origin without CORS). */
  skippedSheets: number
  readAt: number
}

/** A short name for a stylesheet until the helper turns its id into a project path: the file name, never a full path. */
export function sheetLabel(id: string | null): string {
  if (!id) return '<style> in the page'
  const clean = id.replace(/[?#].*$/, '')
  return clean.slice(clean.lastIndexOf('/') + 1) || clean
}
