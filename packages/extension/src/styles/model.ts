// A flat list of the page's style rules, in cascade order, with each rule's
// cascade layer, conditions (@media, @supports, @container) and declarations.
//
// The content script builds the input tree from the CSSOM; tests build it
// from CSS text. buildModel() is shared, so layer ordering, nesting and theme
// detection are the same in both.

import { splitSelectorList, specificity, stripStatePseudos, targetsPseudoElement, type Specificity } from './selectors.ts'

export interface Declaration {
  /** A longhand as the CSSOM lists it (logical names stay logical here), or a custom property. */
  property: string
  /** The value as written. For a longhand set by a shorthand holding var(), the shorthand's value. */
  value: string
  important: boolean
  /** The shorthand the value came from, when Chrome could not split it. */
  viaShorthand: string | null
}

export type ConditionKind = 'media' | 'supports' | 'container'

export interface Condition {
  kind: ConditionKind
  text: string
  /** Whether it holds right now. Null when it cannot be checked from a content script (container queries). */
  active: boolean | null
}

export type RuleTree =
  | { type: 'layer-statement'; names: string[] }
  | { type: 'layer'; name: string; children: RuleTree[] }
  | { type: 'condition'; kind: ConditionKind; text: string; children: RuleTree[] }
  | { type: 'style'; selector: string; declarations: Declaration[]; children: RuleTree[] }
  | { type: 'property'; name: string; inherits: boolean }

export interface SheetTree {
  /** Where the sheet came from: a Vite dev id, a link href, or null for a plain <style>. */
  id: string | null
  rules: RuleTree[]
}

export interface ComplexSelector {
  text: string
  specificity: Specificity
  /** The selector with state pseudo-classes removed, when it had any. */
  resting: string | null
  removed: string[]
}

export interface StyleRule {
  selectors: ComplexSelector[]
  declarations: Declaration[]
  conditions: Condition[]
  /** Layer names from the outside in, such as ["utilities"]. Empty when unlayered. */
  layer: string[]
  /** Sort key for cascade layers: earlier layers have lower numbers, unlayered is Infinity. */
  layerKey: number[]
  sheet: number
  /** Position in the cascade: later rules win ties. */
  order: number
}

export interface StyleModel {
  sheets: Array<{ id: string | null }>
  rules: StyleRule[]
  /** Custom properties set on :root or :host, other than Tailwind's internal --tw-*. These are the theme tokens. */
  themeVariables: Set<string>
  /** Custom properties registered with @property, and whether they inherit. */
  registered: Map<string, boolean>
}

export type EvaluateCondition = (kind: ConditionKind, text: string) => boolean | null

interface LayerNode {
  order: number
  children: Map<string, LayerNode>
}

/** Builds the flat rule list. Pseudo-element selectors are dropped: they style ::before and friends, not the element. */
export function buildModel(sheets: SheetTree[], evaluate: EvaluateCondition): StyleModel {
  const model: StyleModel = { sheets: [], rules: [], themeVariables: new Set(), registered: new Map() }
  const rootLayer: LayerNode = { order: 0, children: new Map() }
  let anonymous = 0
  let order = 0

  const layerNode = (parent: LayerNode, name: string): LayerNode => {
    let node = parent.children.get(name)
    if (!node) {
      node = { order: parent.children.size, children: new Map() }
      parent.children.set(name, node)
    }
    return node
  }

  /** Registers a dotted layer name ("a.b") under `parent` and returns the innermost node. */
  const declareLayer = (parent: LayerNode, dotted: string): LayerNode => {
    let node = parent
    for (const part of dotted.split('.')) node = layerNode(node, part.trim())
    return node
  }

  const walk = (
    rules: RuleTree[],
    sheet: number,
    ctx: { layer: string[]; key: number[]; node: LayerNode; conditions: Condition[]; parentSelector: string | null },
  ) => {
    for (const rule of rules) {
      switch (rule.type) {
        case 'layer-statement':
          for (const name of rule.names) declareLayer(ctx.node, name)
          break
        case 'layer': {
          const name = rule.name || `<anonymous ${++anonymous}>`
          let node = ctx.node
          const key = [...ctx.key]
          const path = [...ctx.layer]
          for (const part of name.split('.')) {
            node = layerNode(node, part.trim())
            key.push(node.order)
            path.push(part.trim())
          }
          walk(rule.children, sheet, { ...ctx, layer: path, key, node })
          break
        }
        case 'condition':
          // An empty condition only groups rules (an @import with no media query).
          if (rule.text.trim() === '') {
            walk(rule.children, sheet, ctx)
            break
          }
          walk(rule.children, sheet, {
            ...ctx,
            conditions: [...ctx.conditions, { kind: rule.kind, text: rule.text, active: evaluate(rule.kind, rule.text) }],
          })
          break
        case 'property':
          model.registered.set(rule.name, rule.inherits)
          break
        case 'style': {
          const selectorText = ctx.parentSelector ? resolveNesting(rule.selector, ctx.parentSelector) : rule.selector
          const all = splitSelectorList(selectorText)
          if (all.some((s) => s === ':root' || s === ':host' || s === 'html')) {
            for (const declaration of rule.declarations) {
              if (declaration.property.startsWith('--') && !declaration.property.startsWith('--tw-')) {
                model.themeVariables.add(declaration.property)
              }
            }
          }
          const selectors: ComplexSelector[] = []
          for (const text of all) {
            if (targetsPseudoElement(text)) continue
            const stripped = stripStatePseudos(text)
            selectors.push({
              text,
              specificity: specificity(text),
              resting: stripped.removed.length > 0 ? stripped.selector : null,
              removed: stripped.removed,
            })
          }
          if (selectors.length > 0 && rule.declarations.length > 0) {
            model.rules.push({
              selectors,
              declarations: rule.declarations,
              conditions: ctx.conditions,
              layer: ctx.layer,
              layerKey: [...ctx.key, Infinity],
              sheet,
              order: order++,
            })
          }
          if (rule.children.length > 0) walk(rule.children, sheet, { ...ctx, parentSelector: selectorText })
          break
        }
      }
    }
  }

  sheets.forEach((sheet, index) => {
    model.sheets.push({ id: sheet.id })
    walk(sheet.rules, index, { layer: [], key: [], node: rootLayer, conditions: [], parentSelector: null })
  })
  return model
}

/** Resolves a nested rule's selector ("&:hover", "& > p", ".x") against its parent's. */
export function resolveNesting(selector: string, parent: string): string {
  const wrapped = `:is(${parent})`
  return splitSelectorList(selector)
    .map((part) => (/(?<!\\)&/.test(part) ? part.replace(/(?<!\\)&/g, wrapped) : `${wrapped} ${part}`))
    .join(', ')
}

/** Compares cascade layer keys: positive when `a` is a later (stronger, for normal declarations) layer. */
export function compareLayerKeys(a: readonly number[], b: readonly number[]): number {
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i++) {
    const x = a[i] ?? Infinity
    const y = b[i] ?? Infinity
    if (x !== y) return x === Infinity ? 1 : y === Infinity ? -1 : x - y
  }
  return 0
}
