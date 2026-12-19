import MagicString from 'magic-string'
import { parseSync, Visitor } from 'vite'

export interface StampOptions {
  /** Absolute or virtual file name, used only to pick the parser language and name the source map. */
  filename: string
  /** Path written into the attribute, already project-relative with forward slashes. */
  relativePath: string
  /** Attribute name, for example `data-ann-loc`. */
  attribute: string
}

export interface StampResult {
  code: string
  map: ReturnType<MagicString['generateMap']>
  /** Number of host elements that received the attribute. */
  count: number
}

/**
 * Adds `attribute="relativePath:line:column"` to every host JSX element
 * (a lowercase tag such as `<div>` or `<my-widget>`) in `code`.
 *
 * Components (`<Button>`), member tags (`<motion.div>`), namespaced tags
 * (`<svg:rect>`) and fragments are left alone. Elements that already carry the
 * attribute are skipped. Line and column are 1-based and point at the `<` of
 * the opening tag.
 *
 * Returns `null` when the file has no host elements or does not parse, so the
 * caller can hand the original code on untouched.
 */
export function stampJsx(code: string, options: StampOptions): StampResult | null {
  const lang = /\.jsx$/i.test(options.filename) ? 'jsx' : 'tsx'
  const parsed = parseSync(options.filename, code, { lang })
  // A file that does not parse is left for the next plugin to report.
  if (parsed.errors.length > 0) return null

  const lineStarts = computeLineStarts(code)
  const s = new MagicString(code)
  let count = 0

  new Visitor({
    JSXOpeningElement(node) {
      const name = node.name
      if (name.type !== 'JSXIdentifier' || !isHostTag(name.name)) return
      const hasAttribute = node.attributes.some(
        (attr) =>
          attr.type === 'JSXAttribute' &&
          attr.name.type === 'JSXIdentifier' &&
          attr.name.name === options.attribute,
      )
      if (hasAttribute) return

      const { line, column } = positionAt(lineStarts, node.start)
      const value = `${options.relativePath}:${line}:${column}`
      s.appendLeft(name.end, ` ${options.attribute}=${jsxAttributeValue(value)}`)
      count++
    },
  }).visit(parsed.program)

  if (count === 0) return null
  return {
    code: s.toString(),
    map: s.generateMap({ source: options.filename, hires: 'boundary', includeContent: true }),
    count,
  }
}

/** React treats a tag as a DOM element when it starts with a lowercase letter. */
export function isHostTag(name: string): boolean {
  return /^[a-z]/.test(name) && name !== 'this'
}

/**
 * JSX string attributes decode HTML entities and cannot hold a double quote,
 * so values with `&`, `"` or line breaks go in an expression container.
 */
function jsxAttributeValue(value: string): string {
  return /["&\r\n]/.test(value) ? `{${JSON.stringify(value)}}` : `"${value}"`
}

function computeLineStarts(code: string): number[] {
  const starts = [0]
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10 /* \n */) starts.push(i + 1)
  }
  return starts
}

/** Converts a UTF-16 offset to a 1-based line and column. */
function positionAt(lineStarts: number[], offset: number): { line: number; column: number } {
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (lineStarts[mid]! <= offset) low = mid
    else high = mid - 1
  }
  return { line: low + 1, column: offset - lineStarts[low]! + 1 }
}
