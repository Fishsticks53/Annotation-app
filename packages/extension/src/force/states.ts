// State preview (milestone 10): the opt-in mode that uses Chrome's debugger
// to make an element act as if it were hovered, focused or pressed, so the
// rules for that state show on the page and win in the style panel.
// Kept free of chrome.* APIs and React so it can be tested in Node.

/** The states the panel can force, with the Tailwind variant that targets each. */
export const FORCEABLE_STATES: ReadonlyArray<{ state: ForceableState; label: string; variant: string }> = [
  { state: ':hover', label: 'hover', variant: 'hover:' },
  { state: ':focus', label: 'focus', variant: 'focus:' },
  { state: ':focus-visible', label: 'keyboard focus', variant: 'focus-visible:' },
  { state: ':active', label: 'pressed', variant: 'active:' },
]

export type ForceableState = ':hover' | ':focus' | ':focus-visible' | ':active'

const STATE_SET = new Set<string>(FORCEABLE_STATES.map((s) => s.state))

/** How many elements can have a forced state at once: enough to hold a hover menu open and work inside it. */
export const MAX_FORCED = 5

/** The attribute the content script puts on a forced element, so the debugger can find it. */
export const FORCE_ATTR = 'data-ann-force'

/** One element with forced states. */
export interface ForcedElement {
  /** Random id written to the element's FORCE_ATTR attribute. */
  token: string
  /** The pick it was forced from, so the panel can tell the selected element apart from the others. */
  pickId: number
  tag: string
  stamp: string | null
  states: ForceableState[]
}

export interface ForceState {
  /** Whether the debugger is attached to this tab. */
  on: boolean
  /** Why the mode stopped or could not start, when it did. */
  message: string | null
  elements: ForcedElement[]
}

export const FORCE_OFF: ForceState = { on: false, message: null, elements: [] }

export function isForceableState(value: unknown): value is ForceableState {
  return typeof value === 'string' && STATE_SET.has(value)
}

export function isToken(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9]{8,32}$/.test(value)
}

export function newToken(random: () => number = Math.random): string {
  let token = ''
  while (token.length < 16) token += Math.floor(random() * 36).toString(36)
  return token
}

/** The Tailwind variant to offer first when adding a class while these states are forced. */
export function variantFor(states: readonly string[]): string {
  for (const entry of FORCEABLE_STATES) if (states.includes(entry.state)) return entry.variant
  return ''
}

/** Puts states in panel order, without repeats or unknown values. */
export function orderStates(states: readonly unknown[]): ForceableState[] {
  return FORCEABLE_STATES.map((s) => s.state).filter((state) => states.includes(state))
}

/**
 * Turns one state on or off for the element forced from `pickId`. Returns the
 * new list, and the element that changed (or left the list when its last state
 * went off). `create` makes the entry when the element is not in the list yet.
 */
export function toggleState(
  elements: readonly ForcedElement[],
  pickId: number,
  state: ForceableState,
  on: boolean,
  create: () => Omit<ForcedElement, 'states' | 'pickId'>,
): { elements: ForcedElement[]; changed: ForcedElement | null; removed: ForcedElement | null; full: boolean } {
  const index = elements.findIndex((e) => e.pickId === pickId)
  if (index === -1) {
    if (!on) return { elements: [...elements], changed: null, removed: null, full: false }
    if (elements.length >= MAX_FORCED) return { elements: [...elements], changed: null, removed: null, full: true }
    const added: ForcedElement = { ...create(), pickId, states: [state] }
    return { elements: [...elements, added], changed: added, removed: null, full: false }
  }
  const current = elements[index]!
  const states = orderStates(on ? [...current.states, state] : current.states.filter((s) => s !== state))
  if (states.length === 0) {
    return { elements: elements.filter((_, i) => i !== index), changed: null, removed: current, full: false }
  }
  const changed = { ...current, states }
  return { elements: elements.map((e, i) => (i === index ? changed : e)), changed, removed: null, full: false }
}

/** Reads a ForceState back from storage, dropping anything malformed. */
export function sanitizeForceState(raw: unknown): ForceState {
  if (!raw || typeof raw !== 'object') return FORCE_OFF
  const value = raw as Record<string, unknown>
  const elements: ForcedElement[] = []
  if (Array.isArray(value.elements)) {
    for (const item of value.elements.slice(0, MAX_FORCED)) {
      if (!item || typeof item !== 'object') continue
      const e = item as Record<string, unknown>
      const states = Array.isArray(e.states) ? orderStates(e.states) : []
      if (!isToken(e.token) || typeof e.pickId !== 'number' || typeof e.tag !== 'string' || states.length === 0) continue
      elements.push({
        token: e.token,
        pickId: e.pickId,
        tag: e.tag.slice(0, 64),
        stamp: typeof e.stamp === 'string' ? e.stamp.slice(0, 500) : null,
        states,
      })
    }
  }
  return {
    on: value.on === true,
    message: typeof value.message === 'string' ? value.message.slice(0, 300) : null,
    elements: value.on === true ? elements : [],
  }
}

/** What to tell the user when Chrome ends the debugger session. */
export function detachMessage(reason: string | undefined): string {
  if (reason === 'canceled_by_user') {
    return 'State preview stopped: Chrome ended the debugger session, either from Cancel on its warning bar or because DevTools opened on this tab.'
  }
  if (reason === 'target_closed') return 'State preview stopped because the tab closed or moved to a page Chrome will not let extensions debug.'
  return 'State preview stopped because Chrome ended the debugger session.'
}

/** Turns an attach or command error from Chrome into something the user can act on. */
export function attachErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  if (/already attached/i.test(text)) {
    return 'Another debugger is attached to this tab, usually DevTools. Close DevTools on this tab and try again.'
  }
  if (/cannot access|cannot be scripted|policy/i.test(text)) {
    return 'Chrome will not let extensions debug this page, for example because of a browser policy.'
  }
  if (/not attached/i.test(text)) return 'The debugger is no longer attached to this tab. Turn state preview on again.'
  return `Chrome's debugger refused: ${text.slice(0, 200)}`
}
