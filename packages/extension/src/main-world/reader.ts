// Reads React's internals for a picked element. Runs in the page's main world,
// because content scripts cannot see the __reactFiber$ properties React puts
// on DOM nodes. Kept free of chrome.* APIs (none exist in the main world) and
// of DOM globals, so tests can pass plain objects.
//
// What it reports is only a hint: page code shares this world and could change
// any of it. The content script checks the shape, and the helper checks every
// location against the project's files before the panel shows it. It is never
// used to decide which file manual mode writes.

export interface ProbeAnswer {
  stamp: string | null
  stampTag: string | null
  owners: Array<{ name: string | null; stack: string | null }>
}

const MAX_RETURN_STEPS = 500
const MAX_OWNERS = 12
const MAX_STACK = 4000
const MAX_DOM_STEPS = 50

type Loose = Record<string, any>

/** The React fiber React attached to a DOM node, walking up to the nearest node that has one. */
export function fiberFor(node: Loose | null): Loose | null {
  let current: Loose | null = node
  for (let step = 0; current && step < MAX_DOM_STEPS; step++) {
    const key = Object.keys(current).find((k) => k.startsWith('__reactFiber$'))
    if (key && current[key]) return current[key] as Loose
    // Up through shadow roots too, so elements inside a web component's shadow DOM find their host.
    current = (current.parentNode as Loose | null) ?? (current.host as Loose | null) ?? null
  }
  return null
}

/**
 * For a picked DOM node: the nearest stamped host element up the React tree
 * (which follows portals back to where they were rendered), and each parent
 * component with the stack React captured where its element was created.
 */
export function probe(node: Loose, attribute = 'data-ann-loc'): ProbeAnswer {
  const answer: ProbeAnswer = { stamp: null, stampTag: null, owners: [] }
  const fiber = fiberFor(node)
  if (!fiber) return answer

  let host: Loose | null = null
  let current: Loose | null = fiber
  for (let step = 0; current && step < MAX_RETURN_STEPS; step++) {
    if (typeof current.type === 'string') {
      host ??= current
      const stamp = current.memoizedProps?.[attribute]
      if (typeof stamp === 'string' && stamp.length <= 1024) {
        answer.stamp = stamp
        answer.stampTag = current.type
        break
      }
    }
    current = current.return ?? null
  }

  // The component whose render created the host element, then its parents.
  let owner: Loose | null = (host ?? fiber)._debugOwner ?? null
  const seen = new Set<Loose>()
  while (owner && answer.owners.length < MAX_OWNERS && !seen.has(owner)) {
    seen.add(owner)
    answer.owners.push({ name: componentName(owner), stack: stackOf(owner) })
    owner = owner._debugOwner ?? owner.owner ?? null
  }
  return answer
}

/** The display name of a fiber's component, or of a server component's info object. */
export function componentName(owner: Loose): string | null {
  const name = typeName(owner.type) ?? (typeof owner.name === 'string' ? owner.name : null)
  return name && /^[A-Za-z_$][\w$.]*$/.test(name) && name.length <= 100 ? name : null
}

function typeName(type: any, depth = 0): string | null {
  if (!type || depth > 5) return null
  if (typeof type === 'function') return (typeof type.displayName === 'string' && type.displayName) || type.name || null
  if (typeof type === 'object') {
    if (typeof type.displayName === 'string' && type.displayName) return type.displayName
    // memo(Component) keeps it in .type; forwardRef(fn) keeps it in .render.
    return typeName(type.type, depth + 1) ?? typeName(type.render, depth + 1)
  }
  return null
}

function stackOf(owner: Loose): string | null {
  const error = owner._debugStack ?? owner.debugStack
  let stack: unknown = null
  try {
    stack = error?.stack
  } catch {
    stack = null
  }
  return typeof stack === 'string' ? stack.slice(0, MAX_STACK) : null
}
