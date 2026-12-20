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
  const elements = findHostElements(code, options)
  // A file that does not parse is left for the next plugin to report.
  if (!elements || elements.length === 0) return null

  const s = new MagicString(code)
  for (const element of elements) {
    const value = `${options.relativePath}:${element.line}:${element.column}`
    s.appendLeft(element.nameEnd, ` ${options.attribute}=${jsxAttributeValue(value)}`)
  }
  return {
    code: s.toString(),
    map: s.generateMap({ source: options.filename, hires: 'boundary', includeContent: true }),
    count: elements.length,
  }
}

export interface HostElement {
  /** Tag name, for example `button`. */
  tag: string
  /** 1-based line of the opening tag's `<`. */
  line: number
  /** 1-based column (UTF-16 code units) of the opening tag's `<`. */
  column: number
  /** Name of the innermost enclosing PascalCase function, class or variable, if any. */
  component: string | null
  /** UTF-16 offset just after the tag name, where the attribute is inserted. */
  nameEnd: number
}

/**
 * Lists the host JSX elements that `stampJsx` stamps, in source order, with
 * the component each one is defined in. The helper uses this to check that a
 * location really is one the plugin stamped before it trusts it.
 *
 * Returns `null` when the file does not parse.
 */
export function findHostElements(
  code: string,
  options: Pick<StampOptions, 'filename' | 'attribute'>,
): HostElement[] | null {
  const lang = /\.jsx$/i.test(options.filename) ? 'jsx' : 'tsx'
  const parsed = parseSync(options.filename, code, { lang })
  if (parsed.errors.length > 0) return null

  const lineStarts = computeLineStarts(code)
  const scopes: NamedRange[] = []
  const found: Array<Omit<HostElement, 'component'> & { start: number }> = []

  new Visitor({
    FunctionDeclaration(node) {
      if (node.id) scopes.push({ name: node.id.name, start: node.start, end: node.end })
    },
    ClassDeclaration(node) {
      if (node.id) scopes.push({ name: node.id.name, start: node.start, end: node.end })
    },
    VariableDeclarator(node) {
      if (node.id.type === 'Identifier' && node.init) {
        scopes.push({ name: node.id.name, start: node.init.start, end: node.init.end })
      }
    },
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
      found.push({ tag: name.name, line, column, nameEnd: name.end, start: node.start })
    },
  }).visit(parsed.program)

  return found.map(({ start, ...element }) => ({ ...element, component: componentAt(scopes, start) }))
}

export interface NamedRange {
  name: string
  start: number
  end: number
}

/** The innermost range around `offset` whose name looks like a React component. */
export function componentAt(scopes: NamedRange[], offset: number): string | null {
  let best: NamedRange | null = null
  for (const scope of scopes) {
    if (!/^[A-Z]/.test(scope.name) || offset < scope.start || offset >= scope.end) continue
    if (!best || scope.end - scope.start < best.end - best.start) best = scope
  }
  return best?.name ?? null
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

export function computeLineStarts(code: string): number[] {
  const starts = [0]
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10 /* \n */) starts.push(i + 1)
  }
  return starts
}

/** Converts a UTF-16 offset to a 1-based line and column. */
export function positionAt(lineStarts: number[], offset: number): { line: number; column: number } {
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (lineStarts[mid]! <= offset) low = mid
    else high = mid - 1
  }
  return { line: low + 1, column: offset - lineStarts[low]! + 1 }
}
