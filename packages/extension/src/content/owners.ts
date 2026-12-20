// Turns React's owner stack into usage sites in the project's files (spec:
// Source mapping, fallback chain step 3).
//
// The main-world reader sends, for each parent component of the picked
// element, the stack React captured where that component's element was
// created. Here the first frame in the app's own code is picked out and
// mapped through the module's source map back to the .tsx file. Everything
// here started in the page's main world, which page code controls, so it is
// only a candidate: the helper keeps a site only when a component element
// starts there in a project file. Kept free of DOM and chrome.* APIs for tests.

import { findSourceMap, SourceMapLookup, type RawSourceMap } from './sourcemap.ts'

export interface StackFrame {
  fn: string | null
  url: string
  /** 1-based. */
  line: number
  /** 1-based. */
  column: number
}

/** What the main-world reader reports about one parent component. Untrusted. */
export interface RawOwner {
  name: string | null
  stack: string | null
}

/** A usage site the helper is asked to check. */
export interface OwnerCandidate {
  /** Path relative to the Vite root, with forward slashes. */
  file: string
  line: number
  column: number
  name: string | null
}

/** What the main-world reader answers. Untrusted until checked by sanitizeProbe. */
export interface ProbeResult {
  /** The nearest stamp up the React tree, for elements with no stamped DOM ancestor (portals). */
  stamp: string | null
  stampTag: string | null
  /** Parent components, nearest first. */
  owners: RawOwner[]
}

const MAX_OWNERS = 12
const MAX_STACK = 4000
const MAX_CANDIDATES = 8
const MAX_MODULE_BYTES = 8 * 1024 * 1024
const MAX_CACHED_MAPS = 40
const TAG = /^[a-z][a-z0-9-]{0,63}$/
const NAME = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/
// Chrome: "    at Name (http://host/src/a.tsx?t=1:12:5)" or "    at http://host/src/a.tsx:12:5"
const FRAME = /^\s*at (?:(.*?) \()?((?:https?):\/\/[^\s()]+?):(\d+):(\d+)\)?\s*$/
const JSX_FILE = /\.[jt]sx$/i

/** The parts of a DOM element closestStamped needs, so tests can pass plain objects. */
export interface StampSearchElement {
  closest(selector: string): StampSearchElement | null
  getRootNode(): { host?: StampSearchElement | null } | object
}

/**
 * The element or its nearest ancestor with a stamp. Elements inside a web
 * component's shadow DOM carry no stamp, so the search goes on from the
 * shadow root's host element.
 */
export function closestStamped<E extends StampSearchElement>(element: E, attribute: string): E | null {
  let current: StampSearchElement | null = element
  for (let depth = 0; current && depth < 50; depth++) {
    const found = current.closest(`[${attribute}]`)
    if (found) return found as E
    const root = current.getRootNode() as { host?: StampSearchElement | null }
    current = root.host ?? null
  }
  return null
}

/** Checks the main world's answer, which page code could have written. */
export function sanitizeProbe(raw: unknown): ProbeResult | null {
  if (typeof raw !== 'string' || raw.length > 200_000) return null
  let value: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    value = parsed as Record<string, unknown>
  } catch {
    return null
  }
  const stamp = typeof value.stamp === 'string' && value.stamp.length > 0 && value.stamp.length <= 1024 ? value.stamp : null
  const stampTag = stamp && typeof value.stampTag === 'string' && TAG.test(value.stampTag) ? value.stampTag : null
  const owners: RawOwner[] = []
  if (Array.isArray(value.owners)) {
    for (const item of value.owners.slice(0, MAX_OWNERS)) {
      if (typeof item !== 'object' || item === null) continue
      const owner = item as Record<string, unknown>
      owners.push({
        name: typeof owner.name === 'string' && owner.name.length <= 100 && NAME.test(owner.name) ? owner.name : null,
        stack: typeof owner.stack === 'string' ? owner.stack.slice(0, MAX_STACK) : null,
      })
    }
  }
  return { stamp, stampTag: stamp ? stampTag : null, owners }
}

/** Parses a V8 stack trace into frames that have a URL, line and column. */
export function parseStack(stack: string): StackFrame[] {
  const frames: StackFrame[] = []
  for (const line of stack.split('\n')) {
    const match = FRAME.exec(line)
    if (!match) continue
    frames.push({ fn: match[1] ?? null, url: match[2]!, line: Number(match[3]), column: Number(match[4]) })
  }
  return frames
}

/**
 * Vite serves the app under its `base` (usually `/`); its client script sits at
 * `${base}@vite/client`. Returns the base with a trailing slash.
 */
export function viteBase(scriptSrcs: readonly string[], origin: string): string {
  for (const src of scriptSrcs) {
    try {
      const url = new URL(src, origin)
      if (url.origin === origin && url.pathname.endsWith('/@vite/client')) return url.pathname.slice(0, -'@vite/client'.length)
    } catch {
      // not a URL
    }
  }
  return '/'
}

/**
 * The first frame in the app's own modules: same origin as the page, under
 * Vite's base, and not a dependency, Vite's own module or a file outside the
 * project root.
 */
export function appFrame(frames: readonly StackFrame[], origin: string, base: string): StackFrame | null {
  for (const frame of frames) {
    const path = projectPath(frame.url, origin, base)
    if (path) return frame
  }
  return null
}

/** The project-relative path a module URL serves, or null when it is not one of the app's .jsx/.tsx files. */
export function projectPath(url: string, origin: string, base: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.origin !== origin || !parsed.pathname.startsWith(base)) return null
  let rest: string
  try {
    rest = decodeURIComponent(parsed.pathname.slice(base.length))
  } catch {
    return null
  }
  if (!rest || rest.startsWith('@') || rest.startsWith('node_modules/') || rest.includes('/node_modules/')) return null
  if (rest.split('/').some((s) => s === '' || s === '.' || s === '..')) return null
  return JSX_FILE.test(rest) ? rest : null
}

export interface MapOptions {
  origin: string
  base: string
  /** Fetches a module's text from the page's own server, or null on failure. */
  fetchText: (url: string) => Promise<string | null>
}

/**
 * Maps each owner's creation frame to a place in the project's files. A frame
 * whose module has no usable source map keeps its served line and column, and
 * the helper then looks for the component by name near that line.
 */
export async function mapOwners(owners: readonly RawOwner[], options: MapOptions): Promise<OwnerCandidate[]> {
  const out: OwnerCandidate[] = []
  for (const owner of owners) {
    if (out.length >= MAX_CANDIDATES) break
    if (!owner.stack) continue
    const frame = appFrame(parseStack(owner.stack), options.origin, options.base)
    if (!frame) continue
    const servedPath = projectPath(frame.url, options.origin, options.base)!
    let candidate: OwnerCandidate = { file: servedPath, line: frame.line, column: frame.column, name: owner.name }
    const lookup = await mapFor(frame.url, options)
    const original = lookup?.originalPositionFor(frame.line, frame.column) ?? null
    if (original) {
      let sourceUrl: string | null = null
      try {
        sourceUrl = new URL(original.source, frame.url).href
      } catch {
        sourceUrl = null
      }
      const file = sourceUrl ? projectPath(sourceUrl, options.origin, options.base) : null
      if (file) candidate = { file, line: original.line, column: original.column, name: owner.name }
    }
    out.push(candidate)
  }
  return out
}

const maps = new Map<string, Promise<SourceMapLookup | null>>()

/** Source maps by module URL. The URL carries Vite's ?t= timestamp, so a hot-reloaded module gets a new entry. */
function mapFor(url: string, options: MapOptions): Promise<SourceMapLookup | null> {
  let pending = maps.get(url)
  if (!pending) {
    pending = loadMap(url, options)
    maps.set(url, pending)
    if (maps.size > MAX_CACHED_MAPS) maps.delete(maps.keys().next().value!)
  }
  return pending
}

async function loadMap(url: string, options: MapOptions): Promise<SourceMapLookup | null> {
  try {
    const text = await options.fetchText(url)
    if (!text || text.length > MAX_MODULE_BYTES) return null
    const found = findSourceMap(text)
    if (!found) return null
    let map: RawSourceMap
    if ('map' in found) {
      map = found.map
    } else {
      const mapUrl = new URL(found.url, url)
      if (mapUrl.origin !== options.origin) return null
      const mapText = await options.fetchText(mapUrl.href)
      if (!mapText || mapText.length > MAX_MODULE_BYTES) return null
      map = JSON.parse(mapText) as RawSourceMap
    }
    return new SourceMapLookup(map)
  } catch {
    return null
  }
}

/** Forgets cached source maps. For tests. */
export function clearSourceMapCache(): void {
  maps.clear()
}
