// Checks a style report sent by a content script before the service worker
// stores it. Everything in it was read from the page (its stylesheets, class
// names, attributes), which page code controls, so shapes are checked and
// sizes bounded. Unknown fields are dropped. No chrome.* APIs, for tests.

import type { Condition, ConditionKind } from './model.ts'
import { GROUP_LABELS, type PropertyGroup } from './properties.ts'
import type {
  ClassReport,
  DeclarationSource,
  InheritedFrom,
  PropertyReport,
  SourceKind,
  StyleEntry,
  StyleReport,
  ViaVariable,
} from './report.ts'

export const LIMITS = {
  properties: 250,
  entries: 24,
  sheets: 64,
  classes: 128,
  tokens: 128,
  via: 12,
  conditions: 8,
  states: 8,
  variants: 8,
  value: 1000,
  selector: 1000,
  name: 200,
  label: 500,
} as const

type Obj = Record<string, unknown>

function obj(value: unknown): Obj | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Obj) : null
}

/** A string, cut to `max` characters. Null when it is not a string. */
function str(value: unknown, max: number): string | null {
  return typeof value === 'string' ? value.slice(0, max) : null
}

function strOrNull(value: unknown, max: number): string | null {
  return value === null || value === undefined ? null : str(value, max)
}

function list<T>(value: unknown, max: number, map: (item: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return []
  const out: T[] = []
  for (const item of value.slice(0, max)) {
    const mapped = map(item)
    if (mapped !== null) out.push(mapped)
  }
  return out
}

function int(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null
}

const SOURCE_KINDS = new Set<SourceKind>(['tailwind', 'rule', 'inline'])
const CONDITION_KINDS = new Set<ConditionKind>(['media', 'supports', 'container'])
const GROUPS = new Set(Object.keys(GROUP_LABELS))
const CUSTOM_PROPERTY = /^--[^\s]{1,190}$/
const PROPERTY = /^-{0,2}[a-z][a-z0-9-]{0,80}$/

function source(raw: unknown, sheets: number): DeclarationSource | null {
  const value = obj(raw)
  if (!value || !SOURCE_KINDS.has(value.kind as SourceKind)) return null
  const sheet = int(value.sheet, -1, sheets - 1)
  if (sheet === null) return null
  return {
    kind: value.kind as SourceKind,
    className: strOrNull(value.className, LIMITS.name),
    utility: strOrNull(value.utility, LIMITS.name),
    variants: list(value.variants, LIMITS.variants, (v) => str(v, LIMITS.name)),
    classOwner: strOrNull(value.classOwner, 64),
    selector: strOrNull(value.selector, LIMITS.selector),
    sheet,
    layer: strOrNull(value.layer, LIMITS.name),
  }
}

function condition(raw: unknown): Condition | null {
  const value = obj(raw)
  if (!value || !CONDITION_KINDS.has(value.kind as ConditionKind)) return null
  const text = str(value.text, LIMITS.selector)
  if (text === null) return null
  const active = value.active === true ? true : value.active === false ? false : null
  return { kind: value.kind as ConditionKind, text, active }
}

function entry(raw: unknown, sheets: number): StyleEntry | null {
  const value = obj(raw)
  if (!value) return null
  const src = source(value.source, sheets)
  const text = str(value.value, LIMITS.value)
  if (!src || text === null) return null
  return {
    source: src,
    value: text,
    important: value.important === true,
    viaShorthand: strOrNull(value.viaShorthand, 64),
    states: list(value.states, LIMITS.states, (s) => {
      const state = str(s, 64)
      return state && /^:[a-z-]{1,40}$/.test(state) ? state : null
    }),
    conditions: list(value.conditions, LIMITS.conditions, condition),
  }
}

function inheritedFrom(raw: unknown, sheets: number): InheritedFrom | null {
  const value = obj(raw)
  if (!value) return null
  const tag = str(value.tag, 64)
  const from = entry(value.entry, sheets)
  if (!tag || !/^[a-z][a-z0-9-]{0,63}$/.test(tag) || !from) return null
  return { tag, stamp: strOrNull(value.stamp, 1024), entry: from }
}

function via(raw: unknown, sheets: number): ViaVariable | null {
  const value = obj(raw)
  if (!value) return null
  const variable = str(value.variable, LIMITS.name)
  const src = source(value.source, sheets)
  const text = str(value.value, LIMITS.value)
  if (!variable || !CUSTOM_PROPERTY.test(variable) || !src || text === null) return null
  return { variable, source: src, value: text }
}

function property(raw: unknown, sheets: number): PropertyReport | null {
  const value = obj(raw)
  if (!value) return null
  const name = str(value.property, LIMITS.name)
  if (!name || !PROPERTY.test(name) || !GROUPS.has(value.group as string)) return null
  return {
    property: name,
    group: value.group as PropertyGroup,
    computed: str(value.computed, LIMITS.value) ?? '',
    winner: value.winner == null ? null : entry(value.winner, sheets),
    inheritedFrom: value.inheritedFrom == null ? null : inheritedFrom(value.inheritedFrom, sheets),
    overridden: list(value.overridden, LIMITS.entries, (e) => entry(e, sheets)),
    inactive: list(value.inactive, LIMITS.entries, (e) => entry(e, sheets)),
    tokens: list(value.tokens, LIMITS.via, (t) => {
      const token = str(t, LIMITS.name)
      return token && CUSTOM_PROPERTY.test(token) ? token : null
    }),
    via: list(value.via, LIMITS.via, (v) => via(v, sheets)),
  }
}

export function sanitizeStyleReport(raw: unknown): StyleReport | null {
  const value = obj(raw)
  if (!value) return null
  const sheets = list(value.sheets, LIMITS.sheets, (s) => {
    const sheet = obj(s)
    const label = sheet ? str(sheet.label, LIMITS.label) : null
    return sheet && label !== null ? { id: strOrNull(sheet.id, 2048), label } : null
  })
  const classes = list(value.classes, LIMITS.classes, (c): ClassReport | null => {
    const item = obj(c)
    const name = item ? str(item.name, LIMITS.name) : null
    return item && name ? { name, styled: item.styled === true } : null
  })
  const tokens: Record<string, string> = {}
  const rawTokens = obj(value.tokens)
  if (rawTokens) {
    for (const [name, tokenValue] of Object.entries(rawTokens).slice(0, LIMITS.tokens)) {
      const text = str(tokenValue, LIMITS.value)
      if (CUSTOM_PROPERTY.test(name) && text !== null) tokens[name] = text
    }
  }
  const viewport = obj(value.viewport)
  const state = obj(value.state)
  const breakpoint = viewport ? strOrNull(viewport.breakpoint, 16) : null
  return {
    properties: list(value.properties, LIMITS.properties, (p) => property(p, sheets.length)),
    sheets,
    classes,
    tokens,
    viewport: {
      width: viewport ? (int(viewport.width, 0, 100_000) ?? 0) : 0,
      breakpoint: breakpoint && /^[a-z0-9-]{1,16}$/.test(breakpoint) ? breakpoint : null,
    },
    state: {
      active: state
        ? list(state.active, LIMITS.states, (s) => {
            const pseudo = str(s, 40)
            return pseudo && /^:[a-z-]{1,40}$/.test(pseudo) ? pseudo : null
          })
        : [],
      colorScheme: state?.colorScheme === 'dark' ? 'dark' : 'light',
    },
    skippedSheets: int(value.skippedSheets, 0, 10_000) ?? 0,
    readAt: typeof value.readAt === 'number' && Number.isFinite(value.readAt) ? value.readAt : 0,
  }
}
