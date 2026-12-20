// How an annotation finds its element again after a reload, a route change or
// an edit (spec: Re-finding elements). Each annotation keeps three anchors: the
// stamp, a CSS path and a short text fingerprint, tried in that order. Line
// numbers shift after edits, so a stamp whose text no longer matches falls back
// to the path and then to the text.
//
// Written against a small adapter instead of the DOM, so tests can run it on a
// stand-in DOM in Node. The content script passes the real one.

export type AnchorState = 'found' | 'moved' | 'lost'

export interface Anchor {
  stamp: string | null
  own: boolean
  nth: number
  selector: string
  fingerprint: string
}

export interface DomAdapter<N> {
  body(): N | null
  tag(node: N): string
  parent(node: N): N | null
  children(node: N): N[]
  attr(node: N, name: string): string | null
  /** All text inside the node. */
  text(node: N): string
  /** Elements whose data-ann-loc is exactly this stamp, in document order. */
  byStamp(stamp: string): N[]
  /** Elements with this id. */
  byId(id: string): N[]
  /** Elements with this tag name, in document order. */
  byTag(tag: string): N[]
}

const STAMP_ATTR = 'data-ann-loc'
const FINGERPRINT_TEXT = 60
const MAX_DEPTH = 40
const SIMPLE_ID = /^[A-Za-z][\w-]{0,63}$/
const STEP = /^([a-z][a-z0-9-]*)(?::nth-of-type\(([1-9]\d{0,4})\))?$/

/** The tag and the first words of the element's text, whitespace collapsed. Empty when it has no text. */
export function fingerprintOf<N>(dom: DomAdapter<N>, node: N): string {
  const text = dom.text(node).replace(/\s+/g, ' ').trim()
  return text ? `${dom.tag(node)}|${text.slice(0, FINGERPRINT_TEXT)}` : ''
}

/**
 * A CSS path from <body>, or from the nearest ancestor with a unique id, made
 * of tag:nth-of-type steps. Classes are left out on purpose: Tailwind classes
 * are what the user is changing, so they make poor anchors.
 */
export function selectorFor<N>(dom: DomAdapter<N>, node: N): string {
  const steps: string[] = []
  let current: N | null = node
  for (let depth = 0; current && depth < MAX_DEPTH; depth++) {
    const tag = dom.tag(current)
    if (tag === 'body') return ['body', ...steps].join(' > ')
    if (tag === 'html') break
    const id = dom.attr(current, 'id')
    if (id && SIMPLE_ID.test(id) && dom.byId(id).length === 1) return [`#${id}`, ...steps].join(' > ')
    const parent = dom.parent(current)
    const sameTag = parent ? dom.children(parent).filter((child) => dom.tag(child) === tag) : [current]
    steps.unshift(sameTag.length > 1 ? `${tag}:nth-of-type(${sameTag.indexOf(current) + 1})` : tag)
    current = parent
  }
  return steps.join(' > ')
}

/** Follows a path made by selectorFor. Returns null for any other selector, or when a step is missing. */
export function resolveSelector<N>(dom: DomAdapter<N>, selector: string): N | null {
  const steps = selector.split(' > ').map((step) => step.trim())
  const first = steps.shift()
  let current: N | null
  if (first === 'body') current = dom.body()
  else if (first?.startsWith('#') && SIMPLE_ID.test(first.slice(1))) {
    const found = dom.byId(first.slice(1))
    current = found.length === 1 ? found[0]! : null
  } else return null
  for (const step of steps) {
    if (!current) return null
    const match = STEP.exec(step)
    if (!match) return null
    const sameTag: N[] = dom.children(current).filter((child) => dom.tag(child) === match[1])
    current = sameTag[match[2] ? Number(match[2]) - 1 : 0] ?? null
  }
  return current
}

/** The anchors to store for an element. */
export function anchorFor<N>(dom: DomAdapter<N>, node: N): Anchor {
  let stamped: N | null = node
  while (stamped && dom.attr(stamped, STAMP_ATTR) === null) stamped = dom.parent(stamped)
  const stamp = stamped ? dom.attr(stamped, STAMP_ATTR) : null
  const own = stamped === node && stamp !== null
  return {
    stamp,
    own,
    nth: own && stamp ? Math.max(0, dom.byStamp(stamp).indexOf(node)) : 0,
    selector: selectorFor(dom, node),
    fingerprint: fingerprintOf(dom, node),
  }
}

/**
 * Finds an annotation's element on the page.
 *
 * - found: the element's own stamp, or its path, points at an element with the same text.
 * - moved: only the text fingerprint matched, or the stamp matched but the text changed and the path did not agree.
 * - lost: nothing matched.
 */
export function locate<N>(dom: DomAdapter<N>, anchor: Anchor): { state: AnchorState; node: N | null } {
  const fingerprint = anchor.fingerprint
  const matches = (node: N) => !fingerprint || fingerprintOf(dom, node) === fingerprint

  let byStamp: N | null = null
  if (anchor.stamp && anchor.own) {
    const stamped = dom.byStamp(anchor.stamp)
    byStamp = stamped[anchor.nth] ?? (stamped.length === 1 ? stamped[0]! : null)
    if (byStamp && matches(byStamp)) return { state: 'found', node: byStamp }
  }

  const bySelector = anchor.selector ? resolveSelector(dom, anchor.selector) : null
  if (bySelector && matches(bySelector)) return { state: 'found', node: bySelector }

  if (fingerprint) {
    const tag = fingerprint.slice(0, fingerprint.indexOf('|'))
    const same = dom.byTag(tag).find((node) => fingerprintOf(dom, node) === fingerprint)
    if (same) return { state: 'moved', node: same }
  }

  // The stamp still points at an element, but its text changed (a saved text edit, or the agent's work).
  if (byStamp && bySelector === byStamp) return { state: 'found', node: byStamp }
  if (byStamp) return { state: 'moved', node: byStamp }
  return { state: 'lost', node: null }
}

/** The real DOM, for the content script. */
export const documentAdapter: DomAdapter<Element> = {
  body: () => document.body,
  tag: (node) => node.localName,
  parent: (node) => node.parentElement,
  children: (node) => [...node.children],
  attr: (node, name) => node.getAttribute(name),
  text: (node) => node.textContent ?? '',
  byStamp: (stamp) => [...document.querySelectorAll(`[${STAMP_ATTR}="${CSS.escape(stamp)}"]`)],
  byId: (id) => [...document.querySelectorAll(`#${CSS.escape(id)}`)],
  byTag: (tag) => [...document.getElementsByTagName(tag)],
}
