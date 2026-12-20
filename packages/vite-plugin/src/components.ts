import { parseSync, Visitor } from 'vite'
import { componentAt, computeLineStarts, positionAt, type NamedRange } from './stamp.ts'

/** A JSX element that renders a component, such as `<Button>` or `<UI.Button>`. */
export interface ComponentElement {
  /** The tag as written: `Button`, `UI.Button`. */
  name: string
  /** 1-based line of the opening tag's `<`. */
  line: number
  /** 1-based column (UTF-16 code units) of the opening tag's `<`. */
  column: number
  /** The component this element is rendered from (the enclosing PascalCase function), if any. */
  component: string | null
}

/** One name an import statement brings into the file. */
export interface ImportBinding {
  /** Name used in this file. */
  local: string
  /** Name in the imported module: `default`, `*` for a namespace import, or the exported name. */
  imported: string
  /** The module specifier as written, such as `@/components/ui/button` or `./card`. */
  source: string
}

export interface ComponentScan {
  elements: ComponentElement[]
  imports: ImportBinding[]
}

/**
 * Lists the component elements in a .jsx or .tsx file and the names it
 * imports. The helper uses this to check usage sites it is told about and to
 * count where a component is used. Returns `null` when the file does not parse.
 */
export function scanComponents(code: string, options: { filename: string }): ComponentScan | null {
  const lang = /\.jsx$/i.test(options.filename) ? 'jsx' : 'tsx'
  const parsed = parseSync(options.filename, code, { lang })
  if (parsed.errors.length > 0) return null

  const lineStarts = computeLineStarts(code)
  const scopes: NamedRange[] = []
  const found: Array<{ name: string; start: number }> = []
  const imports: ImportBinding[] = []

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
    ImportDeclaration(node) {
      if (node.importKind === 'type') return
      for (const spec of node.specifiers ?? []) {
        if (spec.type === 'ImportDefaultSpecifier') {
          imports.push({ local: spec.local.name, imported: 'default', source: node.source.value })
        } else if (spec.type === 'ImportNamespaceSpecifier') {
          imports.push({ local: spec.local.name, imported: '*', source: node.source.value })
        } else if (spec.importKind !== 'type') {
          const imported = spec.imported.type === 'Identifier' ? spec.imported.name : String(spec.imported.value)
          imports.push({ local: spec.local.name, imported, source: node.source.value })
        }
      }
    },
    JSXOpeningElement(node) {
      const name = jsxName(node.name)
      if (name) found.push({ name, start: node.start })
    },
  }).visit(parsed.program)

  return {
    elements: found.map(({ name, start }) => ({ name, ...positionAt(lineStarts, start), component: componentAt(scopes, start) })),
    imports,
  }
}

/** `Button`, `UI.Button`, `motion.div`; null for namespaced or lowercase host tags. */
function jsxName(node: any): string | null {
  if (node.type === 'JSXIdentifier') return /^[A-Z]/.test(node.name) ? node.name : null
  if (node.type === 'JSXMemberExpression') return jsxMember(node)
  return null
}

function jsxMember(node: any): string | null {
  if (node.type === 'JSXIdentifier') return node.name
  if (node.type === 'JSXMemberExpression') {
    const object = jsxMember(node.object)
    return object ? `${object}.${node.property.name}` : null
  }
  return null
}
