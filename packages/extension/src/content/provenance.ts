// Reads the page's stylesheets through the CSSOM and works out where each of
// an element's styles comes from (the "CSSOM walk" in the spec). Vite serves
// CSS in dev as same-origin <style> tags, so the content script can read every
// rule without the debugger permission. It cannot force :hover, so rules for
// other states are listed as waiting on that state instead.

import { ProvenanceEngine, type ElementView } from '../styles/engine.ts'
import { buildModel, type ConditionKind, type Declaration, type RuleTree, type SheetTree } from '../styles/model.ts'
import { DEFAULT_BREAKPOINTS, shorthandsFor, type WritingMode } from '../styles/properties.ts'
import { sheetLabel, type StyleReport } from '../styles/report.ts'

/** States shown in the panel's header when the element had them while being read. */
const SHOWN_STATES = [':hover', ':active', ':focus', ':focus-visible', ':focus-within', ':disabled', ':checked', ':open']

export function readStyles(element: Element): StyleReport {
  const { sheets, skipped } = readSheets()
  const model = buildModel(sheets, evaluate)
  const engine = new ProvenanceEngine(model)
  const views = new Map<Element, ElementView>()
  const view = (el: Element): ElementView => {
    let found = views.get(el)
    if (!found) {
      found = elementView(el, view)
      views.set(el, found)
    }
    return found
  }

  const target = view(element)
  const { properties, styledClasses } = engine.report(target)

  const rootStyle = getComputedStyle(document.documentElement)
  const tokens: Record<string, string> = {}
  for (const property of properties) {
    for (const token of property.tokens) tokens[token] ??= rootStyle.getPropertyValue(token).trim()
  }

  return {
    properties,
    sheets: model.sheets.map((sheet) => ({ id: sheet.id, label: sheetLabel(sheet.id) })),
    classes: [...element.classList].map((name) => ({ name, styled: styledClasses.has(name) })),
    tokens,
    viewport: { width: window.innerWidth, breakpoint: activeBreakpoint(rootStyle) },
    state: {
      active: SHOWN_STATES.filter((pseudo) => safeMatches(element, pseudo)),
      colorScheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    },
    skippedSheets: skipped,
    readAt: Date.now(),
  }
}

function elementView(el: Element, view: (el: Element) => ElementView): ElementView {
  let style: CSSStyleDeclaration | null = null
  const computed = () => (style ??= getComputedStyle(el))
  return {
    tag: el.localName,
    classes: [...el.classList],
    stamp: el.getAttribute('data-ann-loc'),
    matches: (selector) => safeMatches(el, selector),
    parent: () => (el.parentElement ? view(el.parentElement) : null),
    computed: (property) => computed().getPropertyValue(property).trim(),
    writingMode: (): WritingMode => ({
      direction: computed().direction === 'rtl' ? 'rtl' : 'ltr',
      writingMode: computed().writingMode || 'horizontal-tb',
    }),
    inline: () => ('style' in el && el.style instanceof CSSStyleDeclaration ? declarations(el.style) : []),
  }
}

function safeMatches(el: Element, selector: string): boolean {
  try {
    return el.matches(selector)
  } catch {
    return false
  }
}

function evaluate(kind: ConditionKind, text: string): boolean | null {
  try {
    if (kind === 'media') return text === '' || matchMedia(text).matches
    if (kind === 'supports') return CSS.supports(text)
  } catch {
    return null
  }
  // Container queries depend on the container's size and are not checked here.
  return null
}

function readSheets(): { sheets: SheetTree[]; skipped: number } {
  const sheets: SheetTree[] = []
  let skipped = 0
  const all = [...document.styleSheets, ...(document.adoptedStyleSheets ?? [])]
  for (const sheet of all) {
    const owner = sheet.ownerNode instanceof Element ? sheet.ownerNode : null
    // Skip the picker's own <style>, and sheets switched off.
    if (sheet.disabled || owner?.hasAttribute('data-annotate')) continue
    let rules: RuleTree[]
    try {
      rules = convertRules(sheet.cssRules)
    } catch {
      skipped++
      continue
    }
    const media = sheet.media?.mediaText ?? ''
    if (media && media !== 'all') rules = [{ type: 'condition', kind: 'media', text: media, children: rules }]
    const id = owner?.getAttribute('data-vite-dev-id') ?? (sheet.href ? stripQuery(sheet.href) : null)
    sheets.push({ id, rules })
  }
  return { sheets, skipped }
}

function convertRules(list: CSSRuleList): RuleTree[] {
  const out: RuleTree[] = []
  for (const rule of list) {
    const converted = convertRule(rule)
    if (converted) out.push(converted)
  }
  return out
}

function convertRule(rule: CSSRule): RuleTree | null {
  if (rule instanceof CSSStyleRule) {
    return { type: 'style', selector: rule.selectorText, declarations: declarations(rule.style), children: nested(rule) }
  }
  if (typeof CSSNestedDeclarations !== 'undefined' && rule instanceof CSSNestedDeclarations) {
    return { type: 'style', selector: '&', declarations: declarations(rule.style), children: [] }
  }
  if (rule instanceof CSSLayerStatementRule) return { type: 'layer-statement', names: [...rule.nameList] }
  if (rule instanceof CSSLayerBlockRule) return { type: 'layer', name: rule.name, children: convertRules(rule.cssRules) }
  if (rule instanceof CSSMediaRule) return condition('media', rule.media.mediaText, rule.cssRules)
  if (rule instanceof CSSSupportsRule) return condition('supports', rule.conditionText, rule.cssRules)
  if (typeof CSSContainerRule !== 'undefined' && rule instanceof CSSContainerRule) {
    return condition('container', rule.conditionText, rule.cssRules)
  }
  if (typeof CSSPropertyRule !== 'undefined' && rule instanceof CSSPropertyRule) {
    return { type: 'property', name: rule.name, inherits: rule.inherits }
  }
  if (rule instanceof CSSImportRule) {
    let children: RuleTree[] = []
    try {
      children = rule.styleSheet ? convertRules(rule.styleSheet.cssRules) : []
    } catch {
      return null
    }
    const media = rule.media.mediaText
    if (media && media !== 'all') children = [{ type: 'condition', kind: 'media', text: media, children }]
    if (rule.supportsText) children = [{ type: 'condition', kind: 'supports', text: rule.supportsText, children }]
    return rule.layerName !== null ? { type: 'layer', name: rule.layerName, children } : wrap(children)
  }
  // @starting-style, @scope, @font-face, @keyframes and the rest do not set the element's own styles.
  return null
}

/** Groups several rules under an empty condition, which buildModel() treats as no condition. */
function wrap(children: RuleTree[]): RuleTree {
  return { type: 'condition', kind: 'media', text: '', children }
}

function condition(kind: ConditionKind, text: string, rules: CSSRuleList): RuleTree {
  return { type: 'condition', kind, text, children: convertRules(rules) }
}

function nested(rule: CSSStyleRule): RuleTree[] {
  return 'cssRules' in rule && rule.cssRules.length > 0 ? convertRules(rule.cssRules) : []
}

/**
 * Lists a declaration block. Chrome splits shorthands into longhands, but when
 * the shorthand holds var() it cannot split the value until the variable is
 * known and reports the longhands as "". Those take the shorthand's value.
 */
function declarations(style: CSSStyleDeclaration): Declaration[] {
  const out: Declaration[] = []
  for (let i = 0; i < style.length; i++) {
    const property = style.item(i)
    let value = style.getPropertyValue(property)
    let important = style.getPropertyPriority(property) === 'important'
    let viaShorthand: string | null = null
    if (value === '') {
      for (const shorthand of shorthandsFor(property)) {
        const shorthandValue = style.getPropertyValue(shorthand)
        if (shorthandValue) {
          value = shorthandValue
          important = style.getPropertyPriority(shorthand) === 'important'
          viaShorthand = shorthand
          break
        }
      }
    }
    if (value !== '') out.push({ property, value: value.trim(), important, viaShorthand })
  }
  return out
}

function activeBreakpoint(rootStyle: CSSStyleDeclaration): string | null {
  const rem = parseFloat(rootStyle.fontSize) || 16
  let active: string | null = null
  for (const [name, fallbackRem] of DEFAULT_BREAKPOINTS) {
    const px = toPx(rootStyle.getPropertyValue(`--breakpoint-${name}`).trim(), rem) ?? fallbackRem * rem
    if (window.innerWidth >= px) active = name
  }
  return active
}

function toPx(value: string, rem: number): number | null {
  const match = /^([\d.]+)(px|rem|em)$/.exec(value)
  if (!match) return null
  return match[2] === 'px' ? Number(match[1]) : Number(match[1]) * rem
}

function stripQuery(url: string): string {
  return url.replace(/[?#].*$/, '')
}
