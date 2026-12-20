// Works out, for one element, which declaration sets each property, which ones
// lose, which ones wait on a state or breakpoint, and which theme variables sit
// behind the value. It follows the CSS cascade: importance, then the style
// attribute, then cascade layers (reversed for !important), then specificity,
// then order.
//
// It reads the element through ElementView, so the content script can pass a
// real element and tests a stand-in.

import { compareLayerKeys, type Declaration, type StyleModel, type StyleRule } from './model.ts'
import { INHERITED, compareProperties, groupOf, toPhysical, type WritingMode } from './properties.ts'
import type { DeclarationSource, InheritedFrom, PropertyReport, StyleEntry, ViaVariable } from './report.ts'
import { compareSpecificity, parseClassVariants, selectorClasses, type Specificity } from './selectors.ts'

export interface ElementView {
  readonly tag: string
  readonly classes: readonly string[]
  /** The element's own data-ann-loc, if any. */
  readonly stamp: string | null
  /** element.matches(), returning false instead of throwing on selectors the browser does not support. */
  matches(selector: string): boolean
  parent(): ElementView | null
  computed(property: string): string
  writingMode(): WritingMode
  /** Declarations in the style attribute. */
  inline(): Declaration[]
}

interface Candidate {
  property: string
  declaration: Declaration
  rule: StyleRule | null
  selector: string | null
  specificity: Specificity
  active: boolean
  states: string[]
}

const MAX_ANCESTORS = 64
const MAX_VAR_DEPTH = 6
const VAR_REF = /var\(\s*(--[^\s,)]+)/g

export class ProvenanceEngine {
  private readonly cache = new Map<ElementView, Map<string, Candidate[]>>()
  /** Raw values of theme variables, from the :root rules. */
  private readonly themeValues = new Map<string, string>()

  private readonly model: StyleModel

  constructor(model: StyleModel) {
    this.model = model
    for (const rule of model.rules) {
      for (const declaration of rule.declarations) {
        if (model.themeVariables.has(declaration.property)) this.themeValues.set(declaration.property, declaration.value)
      }
    }
  }

  /** Every property set on the element or inherited by it, in panel order. */
  report(element: ElementView): { properties: PropertyReport[]; styledClasses: Set<string> } {
    const candidates = this.candidates(element)
    const names = new Set<string>()
    for (const name of candidates.keys()) if (!name.startsWith('--')) names.add(name)
    // Grouped inherited properties show up even with no declaration here, so text color and size are always explained.
    for (const name of INHERITED) if (groupOf(name) !== 'other') names.add(name)

    const properties: PropertyReport[] = []
    for (const name of [...names].sort(compareProperties)) {
      const report = this.property(element, name, candidates.get(name) ?? [])
      if (report) properties.push(report)
    }

    const styledClasses = new Set<string>()
    for (const list of candidates.values()) {
      for (const candidate of list) {
        if (!candidate.selector) continue
        for (const name of selectorClasses(candidate.selector)) if (element.classes.includes(name)) styledClasses.add(name)
      }
    }
    return { properties, styledClasses }
  }

  private property(element: ElementView, name: string, list: Candidate[]): PropertyReport | null {
    const active = list.filter((c) => c.active).sort((a, b) => this.compare(b, a))
    const inactive = list.filter((c) => !c.active).sort((a, b) => this.compare(b, a))
    const top = active[0] ?? null

    const inherits = INHERITED.has(name)
    const valueInherits = top
      ? /^\s*inherit\s*$/i.test(top.declaration.value) || (inherits && /^\s*unset\s*$/i.test(top.declaration.value))
      : inherits
    const found = valueInherits ? this.inherited(element, name) : null
    const inheritedFrom = found?.from ?? null
    if (!top && !inheritedFrom && inactive.length === 0) return null

    // Tokens come from the declaration that really sets the value: an ancestor's when inherited.
    const tokens: string[] = []
    const via: ViaVariable[] = []
    if (found) this.collectTokens(found.from.entry.value, found.view, tokens, via, new Set(), 0)
    else if (top) this.collectTokens(top.declaration.value, element, tokens, via, new Set(), 0)

    return {
      property: name,
      group: groupOf(name),
      computed: element.computed(name),
      winner: top ? this.entry(element, top) : null,
      inheritedFrom,
      overridden: active.slice(1).map((c) => this.entry(element, c)),
      inactive: inactive.map((c) => this.entry(element, c)),
      tokens,
      via,
    }
  }

  /** The nearest ancestor that sets the property with a value other than "inherit". */
  private inherited(element: ElementView, name: string): { from: InheritedFrom; view: ElementView } | null {
    let current = element.parent()
    for (let depth = 0; current && depth < MAX_ANCESTORS; depth++, current = current.parent()) {
      const winner = this.winner(current, name)
      if (winner && !/^\s*(inherit|unset)\s*$/i.test(winner.declaration.value)) {
        return { from: { tag: current.tag, stamp: current.stamp, entry: this.entry(current, winner) }, view: current }
      }
    }
    return null
  }

  private winner(element: ElementView, name: string): Candidate | null {
    let best: Candidate | null = null
    for (const candidate of this.candidates(element).get(name) ?? []) {
      if (candidate.active && (!best || this.compare(candidate, best) > 0)) best = candidate
    }
    return best
  }

  /**
   * Follows var() references: theme variables become tokens; other custom
   * properties (Tailwind's --tw-*) are traced to the declaration that set them
   * on this element or, for inheriting ones, an ancestor.
   */
  private collectTokens(value: string, element: ElementView, tokens: string[], via: ViaVariable[], seen: Set<string>, depth: number): void {
    if (depth > MAX_VAR_DEPTH) return
    for (const match of value.matchAll(VAR_REF)) {
      const variable = match[1]!
      if (seen.has(variable)) continue
      seen.add(variable)
      if (this.model.themeVariables.has(variable)) {
        tokens.push(variable)
        const raw = this.themeValues.get(variable)
        if (raw) this.collectTokens(raw, element, tokens, via, seen, depth + 1)
        continue
      }
      const setter = this.customSetter(element, variable)
      if (!setter) continue
      const source = this.source(setter.element, setter.candidate)
      // Tailwind's defaults for its own variables (the "properties" layer and `*` rules) are not worth naming.
      if (!isDefaultRule(setter.candidate)) {
        via.push({ variable, source, value: setter.candidate.declaration.value })
      }
      this.collectTokens(setter.candidate.declaration.value, setter.element, tokens, via, seen, depth + 1)
    }
  }

  private customSetter(element: ElementView, variable: string): { element: ElementView; candidate: Candidate } | null {
    const inherits = this.model.registered.get(variable) ?? true
    let current: ElementView | null = element
    for (let depth = 0; current && depth < MAX_ANCESTORS; depth++) {
      const winner = this.winner(current, variable)
      if (winner) return { element: current, candidate: winner }
      if (!inherits) return null
      current = current.parent()
    }
    return null
  }

  /** Positive when `a` beats `b`. */
  private compare(a: Candidate, b: Candidate): number {
    if (a.declaration.important !== b.declaration.important) return a.declaration.important ? 1 : -1
    const aInline = a.rule === null
    const bInline = b.rule === null
    if (aInline !== bInline) return aInline ? 1 : -1
    if (a.rule && b.rule) {
      const layers = compareLayerKeys(a.rule.layerKey, b.rule.layerKey)
      if (layers !== 0) return a.declaration.important ? -layers : layers
      const spec = compareSpecificity(a.specificity, b.specificity)
      if (spec !== 0) return spec
      if (a.rule.order !== b.rule.order) return a.rule.order - b.rule.order
    }
    // Same rule: the later declaration in the block wins.
    return 0
  }

  private candidates(element: ElementView): Map<string, Candidate[]> {
    const cached = this.cache.get(element)
    if (cached) return cached
    const map = new Map<string, Candidate[]>()
    const mode = element.writingMode()
    const push = (candidate: Candidate) => {
      const list = map.get(candidate.property)
      if (!list) {
        map.set(candidate.property, [candidate])
        return
      }
      // Within one block (or the style attribute) a later declaration of the same
      // property replaces an earlier one, unless only the earlier one is !important.
      const same = list.findIndex((c) => c.rule === candidate.rule)
      if (same < 0) list.push(candidate)
      else if (!list[same]!.declaration.important || candidate.declaration.important) list[same] = candidate
    }

    for (const rule of this.model.rules) {
      const match = this.match(element, rule)
      if (!match) continue
      const conditionsHold = rule.conditions.every((c) => c.active === true)
      for (const declaration of rule.declarations) {
        push({
          property: toPhysical(declaration.property, mode),
          declaration,
          rule,
          selector: match.selector,
          specificity: match.specificity,
          active: match.states.length === 0 && conditionsHold,
          states: match.states,
        })
      }
    }
    for (const declaration of element.inline()) {
      push({
        property: toPhysical(declaration.property, mode),
        declaration,
        rule: null,
        selector: null,
        specificity: [0, 0, 0],
        active: true,
        states: [],
      })
    }
    this.cache.set(element, map)
    return map
  }

  /** The most specific selector of the rule that matches now, or else one that would match in another state. */
  private match(element: ElementView, rule: StyleRule): { selector: string; specificity: Specificity; states: string[] } | null {
    let best: { selector: string; specificity: Specificity; states: string[] } | null = null
    for (const selector of rule.selectors) {
      if (element.matches(selector.text) && (!best || compareSpecificity(selector.specificity, best.specificity) > 0)) {
        best = { selector: selector.text, specificity: selector.specificity, states: [] }
      }
    }
    if (best) return best
    for (const selector of rule.selectors) {
      if (!selector.resting || !element.matches(selector.resting)) continue
      const states = selector.removed.filter((pseudo) => !element.matches(pseudo))
      if (!best || compareSpecificity(selector.specificity, best.specificity) > 0) {
        best = { selector: selector.text, specificity: selector.specificity, states }
      }
    }
    return best
  }

  private entry(element: ElementView, candidate: Candidate): StyleEntry {
    return {
      source: this.source(element, candidate),
      value: candidate.declaration.value,
      important: candidate.declaration.important,
      viaShorthand: candidate.declaration.viaShorthand,
      states: candidate.states,
      conditions: candidate.rule?.conditions ?? [],
    }
  }

  private source(element: ElementView, candidate: Candidate): DeclarationSource {
    const rule = candidate.rule
    if (!rule || !candidate.selector) {
      return { kind: 'inline', className: null, utility: null, variants: [], classOwner: null, selector: null, sheet: -1, layer: null }
    }
    const named = selectorClasses(candidate.selector)
    let className = named.find((name) => element.classes.includes(name)) ?? null
    let classOwner: string | null = null
    if (!className && named.length > 0) {
      let current = element.parent()
      for (let depth = 0; current && depth < MAX_ANCESTORS && !className; depth++, current = current.parent()) {
        const found = named.find((name) => current!.classes.includes(name))
        if (found) {
          className = found
          classOwner = current.tag
        }
      }
    }
    const layer = rule.layer.length > 0 ? rule.layer.join('.') : null
    const tailwind = className !== null && rule.layer[0] === 'utilities'
    const parsed = tailwind ? parseClassVariants(className!) : null
    return {
      kind: tailwind ? 'tailwind' : 'rule',
      className: tailwind ? className : null,
      utility: parsed?.utility ?? null,
      variants: parsed?.variants ?? [],
      classOwner: tailwind ? classOwner : null,
      selector: candidate.selector,
      sheet: rule.sheet,
      layer,
    }
  }
}

function isDefaultRule(candidate: Candidate): boolean {
  const rule = candidate.rule
  if (!rule) return false
  if (rule.layer[0] === 'properties') return true
  return candidate.selector === '*' || candidate.selector === ':root' || candidate.selector === ':host'
}
