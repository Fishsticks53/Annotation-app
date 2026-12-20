// A small source map reader: enough to turn a position in a module Vite
// served back into the position in the .tsx file it came from. Vite puts each
// module's map inline at the end of the module. Kept free of DOM and chrome.*
// APIs for tests.

export interface RawSourceMap {
  version: number
  sources: Array<string | null>
  sourceRoot?: string
  mappings: string
}

export interface OriginalPosition {
  source: string
  /** 1-based. */
  line: number
  /** 1-based. */
  column: number
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const DIGIT = new Map([...BASE64].map((c, i) => [c, i]))
const INLINE_MAP = /\/\/[#@]\s*sourceMappingURL=data:application\/json(?:;charset=[\w-]+)?;base64,([A-Za-z0-9+/=]+)\s*$/
const MAP_URL = /\/\/[#@]\s*sourceMappingURL=([^\s'"]+)\s*$/

/** Segments per generated line: [generated column, source index, original line, original column], all 0-based. */
type Segment = [number, number, number, number]

export class SourceMapLookup {
  readonly #map: RawSourceMap
  readonly #lines: Segment[][]

  constructor(map: RawSourceMap) {
    if (map.version !== 3 || !Array.isArray(map.sources) || typeof map.mappings !== 'string') {
      throw new Error('Not a version 3 source map')
    }
    this.#map = map
    this.#lines = decodeMappings(map.mappings)
  }

  /** The original position for a 1-based generated line and column, or null when nothing maps there. */
  originalPositionFor(line: number, column: number): OriginalPosition | null {
    const segments = this.#lines[line - 1]
    if (!segments || segments.length === 0) return null
    let found: Segment | null = null
    for (const segment of segments) {
      if (segment[0] > column - 1) break
      found = segment
    }
    if (!found) return null
    const source = this.#map.sources[found[1]]
    if (typeof source !== 'string') return null
    return { source: (this.#map.sourceRoot ?? '') + source, line: found[2] + 1, column: found[3] + 1 }
  }
}

/** Decodes a `mappings` string. Segments without a source are dropped. */
export function decodeMappings(mappings: string): Segment[][] {
  const lines: Segment[][] = []
  let source = 0
  let originalLine = 0
  let originalColumn = 0
  for (const lineText of mappings.split(';')) {
    const segments: Segment[] = []
    let generatedColumn = 0
    if (lineText) {
      for (const segmentText of lineText.split(',')) {
        if (!segmentText) continue
        const fields = decodeVlq(segmentText)
        if (fields.length === 0) continue
        generatedColumn += fields[0]!
        if (fields.length >= 4) {
          source += fields[1]!
          originalLine += fields[2]!
          originalColumn += fields[3]!
          segments.push([generatedColumn, source, originalLine, originalColumn])
        }
      }
    }
    // Segments are usually sorted already; sorting keeps lookups right when they are not.
    segments.sort((a, b) => a[0] - b[0])
    lines.push(segments)
  }
  return lines
}

function decodeVlq(text: string): number[] {
  const out: number[] = []
  let value = 0
  let shift = 0
  for (const char of text) {
    const digit = DIGIT.get(char)
    if (digit === undefined) return []
    value += (digit & 31) << shift
    if (digit & 32) {
      shift += 5
      if (shift > 30) return []
    } else {
      out.push(value & 1 ? -(value >>> 1) : value >>> 1)
      value = 0
      shift = 0
    }
  }
  return out
}

/**
 * Finds the source map a module points at: the parsed map when it is inline
 * (as Vite serves modules in dev), or the URL of a separate map file.
 */
export function findSourceMap(moduleText: string): { map: RawSourceMap } | { url: string } | null {
  const tail = moduleText.slice(-Math.min(moduleText.length, 8 * 1024 * 1024))
  const lastLine = tail.slice(tail.lastIndexOf('\n', tail.length - 2) + 1)
  const inline = INLINE_MAP.exec(lastLine)
  if (inline) {
    try {
      const bytes = Uint8Array.from(atob(inline[1]!), (c) => c.charCodeAt(0))
      return { map: JSON.parse(new TextDecoder().decode(bytes)) as RawSourceMap }
    } catch {
      return null
    }
  }
  const linked = MAP_URL.exec(lastLine)
  if (linked && !linked[1]!.startsWith('data:')) return { url: linked[1]! }
  return null
}
