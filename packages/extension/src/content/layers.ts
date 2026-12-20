// Pure picking logic, kept free of DOM and chrome.* APIs so it can be tested
// in Node. The content script feeds it what the page reports.

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

export interface LayerInfo {
  rect: Box
  /** True when the element draws something itself: a fill, border, shadow, text or media. */
  paints: boolean
}

/** Two boxes count as the same when every edge is within half a pixel. */
export function sameBox(a: Box, b: Box): boolean {
  return (
    Math.abs(a.x - b.x) < 0.5 &&
    Math.abs(a.y - b.y) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  )
}

/**
 * Picks which elements under the pointer count as layers to cycle through.
 * `stack` is ordered topmost first, as document.elementsFromPoint returns it.
 *
 * An element is skipped when it has exactly the box of the layer kept just
 * above it and draws nothing itself: a transparent wrapper would outline the
 * same box again, so cycling to it would look like nothing happened.
 *
 * Returns the indexes of the kept layers, topmost first.
 */
export function collapseLayers(stack: readonly LayerInfo[]): number[] {
  const kept: number[] = []
  for (let i = 0; i < stack.length; i++) {
    const layer = stack[i]!
    const previous = kept.length > 0 ? stack[kept[kept.length - 1]!]! : null
    if (previous && !layer.paints && sameBox(previous.rect, layer.rect)) continue
    kept.push(i)
  }
  return kept
}

/** True for a computed color with zero alpha, in rgba(), color() or oklch() form. */
export function isTransparent(color: string): boolean {
  if (color === 'transparent') return true
  // rgba(r, g, b, 0) has four comma-separated parts; rgb(0, 0, 0) is opaque black.
  return /^rgba\([^,]+,[^,]+,[^,]+,\s*0(?:\.0*)?\s*\)$/.test(color) || /\/\s*0(?:\.0*)?\s*\)$/.test(color)
}

/** The layer after `index`, wrapping back to the top after the last one. */
export function nextLayer(index: number, count: number): number {
  if (count <= 0) return 0
  return (index + 1) % count
}

/** Splits a `data-ann-loc` value into file, line and column. Returns null for anything else. */
export function parseStamp(stamp: string): { file: string; line: number; column: number } | null {
  const match = /^(.+):([1-9]\d{0,6}):([1-9]\d{0,6})$/.exec(stamp)
  if (!match) return null
  return { file: match[1]!, line: Number(match[2]), column: Number(match[3]) }
}

/** Short form for the hover label: the file name and line, without the folders. */
export function shortStamp(stamp: string | null): string | null {
  if (!stamp) return null
  const parsed = parseStamp(stamp)
  if (!parsed) return null
  const name = parsed.file.slice(parsed.file.lastIndexOf('/') + 1)
  return `${name}:${parsed.line}`
}

export type Grade = 'exact' | 'likely' | 'guess'

/**
 * Grade for a picked element (spec: Source mapping, fallback chain). A stamp
 * on the element itself keeps the helper's grade; a stamp found only on an
 * ancestor means the element came from a library, a portal or raw HTML, so the
 * location is where your code renders it: likely, not exact.
 */
export function gradeFor(ownStamp: boolean, helperGrade: Grade): Grade {
  if (ownStamp) return helperGrade
  return helperGrade === 'guess' ? 'guess' : 'likely'
}

/** Text for the hover label, for example `<button> plan-card.tsx:24 · 120×40 · layer 2 of 3`. */
export function hoverLabel(input: {
  tag: string
  stamp: string | null
  ownStamp: boolean
  width: number
  height: number
  layer: number
  layers: number
}): string {
  const parts = [`<${input.tag}>`]
  const where = shortStamp(input.stamp)
  if (where) parts.push(input.ownStamp ? where : `in ${where}`)
  parts.push(`${Math.round(input.width)}×${Math.round(input.height)}`)
  if (input.layers > 1) parts.push(`layer ${input.layer + 1} of ${input.layers}`)
  return parts.join(' · ')
}

/**
 * Where the hover label goes: just above the box, or inside its top edge when
 * there is no room above, kept inside the viewport.
 */
export function labelPosition(
  box: Box,
  label: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 4,
): { x: number; y: number } {
  let y = box.y - label.height - gap
  if (y < 0) y = box.y + box.height + gap
  if (y + label.height > viewport.height) y = Math.max(0, Math.min(box.y + gap, viewport.height - label.height))
  const x = Math.max(0, Math.min(box.x, viewport.width - label.width))
  return { x, y }
}
