// Property tables for the style panel: which properties it groups and how,
// which ones inherit, how logical properties map to physical ones, and which
// shorthands can set a longhand. No DOM here.

export type PropertyGroup = 'layout' | 'typography' | 'fill' | 'other'

export const GROUP_LABELS: Record<PropertyGroup, string> = {
  layout: 'Layout',
  typography: 'Typography',
  fill: 'Fill and border',
  other: 'Other',
}

const SIDES = ['top', 'right', 'bottom', 'left'] as const
const CORNERS = ['top-left', 'top-right', 'bottom-right', 'bottom-left'] as const

/** Properties the panel shows in its named sections, in display order. Everything else goes under Other. */
export const GROUPED_PROPERTIES: ReadonlyArray<readonly [string, PropertyGroup]> = [
  ...(
    [
      'display',
      'position',
      'top',
      'right',
      'bottom',
      'left',
      'z-index',
      'flex-direction',
      'flex-wrap',
      'flex-grow',
      'flex-shrink',
      'flex-basis',
      'justify-content',
      'align-items',
      'align-self',
      'grid-template-columns',
      'grid-template-rows',
      'grid-column-start',
      'grid-column-end',
      'row-gap',
      'column-gap',
      ...SIDES.map((side) => `padding-${side}`),
      ...SIDES.map((side) => `margin-${side}`),
      'width',
      'min-width',
      'max-width',
      'height',
      'min-height',
      'max-height',
      'overflow-x',
      'overflow-y',
    ] as const
  ).map((name) => [name, 'layout'] as const),
  ...(
    [
      'font-family',
      'font-size',
      'font-weight',
      'font-style',
      'line-height',
      'letter-spacing',
      'color',
      'text-align',
      'text-decoration-line',
      'text-transform',
      'white-space',
    ] as const
  ).map((name) => [name, 'typography'] as const),
  ...(
    [
      'background-color',
      'background-image',
      ...SIDES.map((side) => `border-${side}-width`),
      ...SIDES.map((side) => `border-${side}-style`),
      ...SIDES.map((side) => `border-${side}-color`),
      ...CORNERS.map((corner) => `border-${corner}-radius`),
      'box-shadow',
      'opacity',
      'outline-style',
      'outline-width',
      'outline-color',
      'outline-offset',
    ] as const
  ).map((name) => [name, 'fill'] as const),
]

const GROUP_OF = new Map<string, PropertyGroup>(GROUPED_PROPERTIES)
const ORDER_OF = new Map<string, number>(GROUPED_PROPERTIES.map(([name], index) => [name, index]))

export function groupOf(property: string): PropertyGroup {
  return GROUP_OF.get(property) ?? 'other'
}

/** Sort key: grouped properties in table order, then the rest alphabetically. */
export function compareProperties(a: string, b: string): number {
  const oa = ORDER_OF.get(a)
  const ob = ORDER_OF.get(b)
  if (oa !== undefined && ob !== undefined) return oa - ob
  if (oa !== undefined) return -1
  if (ob !== undefined) return 1
  return a.localeCompare(b)
}

/** Standard properties that inherit by default (CSS specs' "Inherited: yes"). */
export const INHERITED = new Set([
  'border-collapse',
  'border-spacing',
  'caption-side',
  'caret-color',
  'color',
  'color-scheme',
  'cursor',
  'direction',
  'empty-cells',
  'font-family',
  'font-feature-settings',
  'font-kerning',
  'font-optical-sizing',
  'font-size',
  'font-size-adjust',
  'font-stretch',
  'font-style',
  'font-synthesis',
  'font-variant',
  'font-variant-caps',
  'font-variant-east-asian',
  'font-variant-ligatures',
  'font-variant-numeric',
  'font-variation-settings',
  'font-weight',
  'hyphens',
  'letter-spacing',
  'line-break',
  'line-height',
  'list-style-image',
  'list-style-position',
  'list-style-type',
  'orphans',
  'overflow-wrap',
  'paint-order',
  'pointer-events',
  'quotes',
  'tab-size',
  'text-align',
  'text-align-last',
  'text-indent',
  'text-rendering',
  'text-shadow',
  'text-transform',
  'text-underline-position',
  'text-wrap-mode',
  'text-wrap-style',
  'visibility',
  'white-space-collapse',
  'widows',
  'word-break',
  'word-spacing',
  'writing-mode',
  '-webkit-font-smoothing',
  '-moz-osx-font-smoothing',
  '-webkit-text-fill-color',
])

/** Shorthands Chrome reads as a set of longhands, where dropping the last "-part" does not find them. */
const EXTRA_SHORTHANDS: Record<string, string[]> = {
  top: ['inset'],
  right: ['inset'],
  bottom: ['inset'],
  left: ['inset'],
  'row-gap': ['gap'],
  'column-gap': ['gap'],
  'align-content': ['place-content'],
  'justify-content': ['place-content'],
  'align-items': ['place-items'],
  'justify-items': ['place-items'],
  'align-self': ['place-self'],
  'justify-self': ['place-self'],
  'white-space-collapse': ['white-space'],
  'text-wrap-mode': ['white-space', 'text-wrap'],
  'text-wrap-style': ['text-wrap'],
  'flex-direction': ['flex-flow'],
  'flex-wrap': ['flex-flow'],
}

/**
 * Shorthands that can set `longhand`, nearest first. Used when Chrome reports a
 * longhand with an empty value because its shorthand holds var(), which it
 * cannot split until the variable is known.
 */
export function shorthandsFor(longhand: string): string[] {
  const found: string[] = []
  const parts = longhand.split('-')
  const border = /^border-(top|right|bottom|left|block|inline|block-start|block-end|inline-start|inline-end)-(width|style|color)$/.exec(
    longhand,
  )
  if (border) {
    const [, side, kind] = border
    if (side!.includes('-')) found.push(`border-${side!.split('-')[0]}-${kind}`, `border-${side!.split('-')[0]}`)
    found.push(`border-${side}`, `border-${kind}`, 'border')
  } else if (/^border-.*-radius$/.test(longhand)) {
    found.push('border-radius')
  } else {
    for (let n = parts.length - 1; n >= 1; n--) {
      const candidate = parts.slice(0, n).join('-')
      if (candidate && candidate !== '-') found.push(candidate)
    }
  }
  for (const extra of EXTRA_SHORTHANDS[longhand] ?? []) found.push(extra)
  if (/^(grid-template-|grid-auto-)/.test(longhand)) found.push('grid')
  if (/^grid-(row|column)-(start|end)$/.test(longhand)) found.push('grid-area')
  return [...new Set(found)].filter((name) => name !== longhand)
}

export interface WritingMode {
  direction: 'ltr' | 'rtl'
  writingMode: string
}

type Physical = 'top' | 'right' | 'bottom' | 'left'

function sidesFor(mode: WritingMode): { blockStart: Physical; blockEnd: Physical; inlineStart: Physical; inlineEnd: Physical; vertical: boolean } {
  const rtl = mode.direction === 'rtl'
  if (mode.writingMode.startsWith('vertical') || mode.writingMode.startsWith('sideways')) {
    const lr = mode.writingMode.endsWith('lr')
    return {
      blockStart: lr ? 'left' : 'right',
      blockEnd: lr ? 'right' : 'left',
      inlineStart: rtl ? 'bottom' : 'top',
      inlineEnd: rtl ? 'top' : 'bottom',
      vertical: true,
    }
  }
  return {
    blockStart: 'top',
    blockEnd: 'bottom',
    inlineStart: rtl ? 'right' : 'left',
    inlineEnd: rtl ? 'left' : 'right',
    vertical: false,
  }
}

/** Maps a logical longhand (padding-inline-start, inline-size, ...) to the physical one it sets on this element. */
export function toPhysical(property: string, mode: WritingMode): string {
  if (property.startsWith('--')) return property
  const sides = sidesFor(mode)
  const side = (logical: string): Physical | null =>
    logical === 'block-start'
      ? sides.blockStart
      : logical === 'block-end'
        ? sides.blockEnd
        : logical === 'inline-start'
          ? sides.inlineStart
          : logical === 'inline-end'
            ? sides.inlineEnd
            : null

  let match = /^(padding|margin|scroll-padding|scroll-margin)-((?:block|inline)-(?:start|end))$/.exec(property)
  if (match) return `${match[1]}-${side(match[2]!)}`
  match = /^inset-((?:block|inline)-(?:start|end))$/.exec(property)
  if (match) return side(match[1]!)!
  match = /^border-((?:block|inline)-(?:start|end))-(width|style|color)$/.exec(property)
  if (match) return `border-${side(match[1]!)}-${match[2]}`
  match = /^border-(start|end)-(start|end)-radius$/.exec(property)
  if (match) {
    const block = side(`block-${match[1]}`)!
    const inline = side(`inline-${match[2]}`)!
    const vertical = block === 'top' || block === 'bottom' ? block : inline
    const horizontal = block === 'left' || block === 'right' ? block : inline
    return `border-${vertical}-${horizontal}-radius`
  }
  match = /^(min-|max-)?(inline|block)-size$/.exec(property)
  if (match) {
    const horizontal = (match[2] === 'inline') !== sides.vertical
    return `${match[1] ?? ''}${horizontal ? 'width' : 'height'}`
  }
  match = /^overflow-(inline|block)$/.exec(property)
  if (match) return (match[1] === 'inline') !== sides.vertical ? 'overflow-x' : 'overflow-y'
  return property
}

/** Default breakpoints of Tailwind v4, in rem, used when the page's theme does not list them. */
export const DEFAULT_BREAKPOINTS: ReadonlyArray<readonly [string, number]> = [
  ['sm', 40],
  ['md', 48],
  ['lg', 64],
  ['xl', 80],
  ['2xl', 96],
]
