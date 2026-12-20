// Plain-language labels for the style panel. No DOM, for tests.

import type { Condition } from './model.ts'
import type { DeclarationSource, PropertyReport, StyleEntry } from './report.ts'

const STATE_LABELS: Record<string, string> = {
  ':hover': 'on hover',
  ':active': 'while pressed',
  ':focus': 'on focus',
  ':focus-visible': 'on keyboard focus',
  ':focus-within': 'when something inside has focus',
  ':visited': 'once visited',
  ':checked': 'when checked',
  ':disabled': 'when disabled',
  ':enabled': 'when enabled',
  ':invalid': 'when invalid',
  ':valid': 'when valid',
  ':required': 'when required',
  ':placeholder-shown': 'while the placeholder shows',
  ':open': 'when open',
  ':popover-open': 'when the popover is open',
}

export function stateLabel(pseudo: string): string {
  return STATE_LABELS[pseudo] ?? `when ${pseudo.slice(1).replaceAll('-', ' ')}`
}

/** "(width >= 48rem)" becomes "at 48rem (768px) and up"; dark mode and reduced motion get names. */
export function conditionLabel(condition: Condition, remPx = 16): string {
  const text = condition.text.trim()
  if (condition.kind === 'supports') return `if the browser supports ${text}`
  if (condition.kind === 'container') return `in a container ${text}`
  if (/prefers-color-scheme:\s*dark/.test(text)) return 'in dark mode'
  if (/prefers-color-scheme:\s*light/.test(text)) return 'in light mode'
  if (/prefers-reduced-motion:\s*reduce/.test(text)) return 'with reduced motion'
  if (/^\(hover:\s*hover\)$/.test(text)) return 'on devices that can hover'
  const min = /^\((?:width\s*>=\s*|min-width:\s*)([\d.]+)(rem|px|em)\)$/.exec(text)
  if (min) return `at ${min[1]}${min[2]}${min[2] === 'px' ? '' : ` (${Math.round(Number(min[1]) * remPx)}px)`} and up`
  const max = /^\((?:width\s*<\s*|max-width:\s*)([\d.]+)(rem|px|em)\)$/.exec(text)
  if (max) return `below ${max[1]}${max[2]}${max[2] === 'px' ? '' : ` (${Math.round(Number(max[1]) * remPx)}px)`}`
  return `when ${text}`
}

/** Why an entry does not apply now, such as "on hover" or "at 48rem (768px) and up". Empty when it applies. */
export function waitingOn(entry: StyleEntry): string[] {
  const reasons = entry.states.map(stateLabel)
  for (const condition of entry.conditions) {
    // "(hover: hover)" wraps every Tailwind hover: rule; it holds on a desktop and says nothing new.
    if (condition.active === true) continue
    reasons.push(condition.active === null ? `${conditionLabel(condition)} (not checked)` : conditionLabel(condition))
  }
  return reasons
}

/** The short name of a source: the Tailwind class, the selector, or "style attribute". */
export function sourceName(source: DeclarationSource): string {
  if (source.kind === 'tailwind') return source.className ?? source.selector ?? ''
  if (source.kind === 'inline') return 'style attribute'
  return source.selector ?? ''
}

/** True for CSS color values, to draw a swatch. */
export function looksLikeColor(value: string): boolean {
  return /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color)\(.*\))$/i.test(value.trim())
}

/**
 * True for rows set only by Tailwind's base styles (Preflight) with nothing
 * else in play, such as `margin: 0` on every element. Hidden by default.
 */
export function isBaseOnly(property: PropertyReport): boolean {
  const winner = property.winner
  return (
    winner !== null &&
    winner.source.kind === 'rule' &&
    (winner.source.layer === 'base' || winner.source.layer?.startsWith('base.') === true) &&
    property.inheritedFrom === null &&
    property.overridden.length === 0 &&
    property.inactive.length === 0
  )
}
