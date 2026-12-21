// Theme tokens: the `--name: value;` declarations inside Tailwind v4's
// `@theme { … }` blocks in the project's own stylesheets. The "token" scope
// of manual mode changes one of these values, which changes every class that
// uses it, across the whole app.
//
// The scanner below reads just enough CSS to find @theme blocks and their
// top-level custom property declarations. It skips comments and strings, and
// ignores anything nested deeper (such as @keyframes inside @theme).

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

/** One token declaration as written in a stylesheet. */
export interface ThemeDeclaration {
  name: string
  /** The value as written, trimmed. */
  value: string
  /** UTF-16 range of the trimmed value in the file. */
  start: number
  end: number
  /** 1-based line of the declaration. */
  line: number
  /** Words after `@theme`, such as `inline` or `static`. */
  modifiers: string[]
}

/** Where a token is defined in the project, for the panel. */
export interface ThemeToken {
  name: string
  /** Defined in exactly one place in the project's stylesheets. */
  defined: true
  file: string
  line: number
  value: string
  /** True for `@theme inline`: classes copy the value, so changing the variable live does not show until Tailwind rebuilds. */
  inline: boolean
}

/** Why a token cannot be changed here. */
export interface MissingToken {
  name: string
  defined: false
  /** `default`: not in the project's stylesheets, so it is one of Tailwind's own. `ambiguous`: defined in more than one place. */
  reason: 'default' | 'ambiguous'
  /** The places it is defined, for `ambiguous`. */
  places: Array<{ file: string; line: number }>
}

export type TokenLookup = ThemeToken | MissingToken

export const MAX_TOKEN_VALUE = 200
const MAX_FILES = 2000
const MAX_FILE_BYTES = 1024 * 1024
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage'])
const TOKEN_NAME = /^--[A-Za-z0-9_-]{1,100}$/

/** True for a custom property name a token can have. */
export function isTokenName(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_NAME.test(value)
}

/** Finds the top-level declarations of every `@theme` block in a stylesheet. */
export function scanTheme(css: string): ThemeDeclaration[] {
  const found: ThemeDeclaration[] = []
  let i = 0
  const n = css.length

  // Moves past a comment or string starting at i, returning the new index, or i when there is none.
  const skipNonCode = (at: number): number => {
    if (css.startsWith('/*', at)) {
      const close = css.indexOf('*/', at + 2)
      return close === -1 ? n : close + 2
    }
    const quote = css[at]
    if (quote === '"' || quote === "'") {
      let j = at + 1
      while (j < n && css[j] !== quote) {
        if (css[j] === '\\') j++
        else if (css[j] === '\n') break
        j++
      }
      return j + 1
    }
    return at
  }

  while (i < n) {
    const skipped = skipNonCode(i)
    if (skipped !== i) {
      i = skipped
      continue
    }
    if (css[i] === '@' && /^@theme(?![\w-])/.test(css.slice(i, i + 8))) {
      // Read the prelude up to the block.
      let j = i + 6
      let prelude = ''
      while (j < n && css[j] !== '{' && css[j] !== ';') {
        const past = skipNonCode(j)
        if (past !== j) {
          j = past
          continue
        }
        prelude += css[j]
        j++
      }
      if (css[j] !== '{') {
        i = j + 1
        continue
      }
      const modifiers = prelude.trim().split(/\s+/).filter(Boolean)
      i = readBlock(css, j + 1, modifiers, found, skipNonCode)
      continue
    }
    i++
  }
  return found
}

/** Reads the declarations of one @theme block whose body starts at `from`. Returns the index after its closing brace. */
function readBlock(
  css: string,
  from: number,
  modifiers: string[],
  found: ThemeDeclaration[],
  skipNonCode: (at: number) => number,
): number {
  const n = css.length
  let depth = 1
  let i = from
  let statementStart = from
  while (i < n && depth > 0) {
    const skipped = skipNonCode(i)
    if (skipped !== i) {
      i = skipped
      continue
    }
    const ch = css[i]
    if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) {
        declaration(css, statementStart, i, modifiers, found)
        return i + 1
      }
      if (depth === 1) statementStart = i + 1
    } else if (ch === ';' && depth === 1) {
      declaration(css, statementStart, i, modifiers, found)
      statementStart = i + 1
    }
    i++
  }
  return n
}

/** Records `--name: value` between `start` and `end`, when it is one. */
function declaration(css: string, start: number, end: number, modifiers: string[], found: ThemeDeclaration[]): void {
  const text = css.slice(start, end)
  // Comments before the name are allowed; find the first non-space, non-comment character.
  let at = 0
  for (;;) {
    while (at < text.length && /\s/.test(text[at]!)) at++
    if (text.startsWith('/*', at)) {
      const close = text.indexOf('*/', at + 2)
      if (close === -1) return
      at = close + 2
      continue
    }
    break
  }
  const match = /^(--[A-Za-z0-9_-]+)\s*:/.exec(text.slice(at))
  if (!match) return
  const valueFrom = at + match[0].length
  const raw = text.slice(valueFrom)
  const lead = raw.length - raw.trimStart().length
  const value = raw.trim()
  if (!value) return
  const valueStart = start + valueFrom + lead
  found.push({
    name: match[1]!,
    value,
    start: valueStart,
    end: valueStart + value.length,
    line: lineOf(css, start + at),
    modifiers,
  })
}

/**
 * Checks a new token value: one CSS value with no way to end the declaration
 * or the block, start a comment, or break out of a string.
 */
export function checkTokenValue(value: unknown): string | null {
  if (typeof value !== 'string') return 'The new value must be text.'
  const trimmed = value.trim()
  if (!trimmed) return 'The new value is empty.'
  if (trimmed.length > MAX_TOKEN_VALUE) return `Token values are limited to ${MAX_TOKEN_VALUE} characters.`
  if (/[;{}\\<>\r\n]/.test(trimmed) || trimmed.includes('/*') || trimmed.includes('*/')) {
    return 'The new value must be a single CSS value, without ; { } \\ < > or comments.'
  }
  if (/!\s*important/i.test(trimmed)) return 'Theme tokens cannot be !important.'
  if (/["']/.test(trimmed)) {
    // Quotes are fine in font names, but they must pair up.
    const quotes = trimmed.match(/["']/g) ?? []
    let open: string | null = null
    for (const q of quotes) {
      if (open === null) open = q
      else if (open === q) open = null
    }
    if (open !== null) return 'The new value has a quote that is not closed.'
  }
  let depth = 0
  for (const ch of trimmed) {
    if (ch === '(') depth++
    else if (ch === ')' && --depth < 0) return 'The new value has a ) without a (.'
  }
  if (depth !== 0) return 'The new value has a ( that is not closed.'
  return null
}

/** Every .css file in the project, skipping node_modules, build output and dot folders. */
export async function listStylesheets(realRoot: string): Promise<string[]> {
  const files: string[] = []
  const pending = ['']
  while (pending.length > 0) {
    const dir = pending.shift()!
    let entries
    try {
      entries = await readdir(path.join(realRoot, ...dir.split('/').filter(Boolean)), { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const relative = dir ? `${dir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name)) pending.push(relative)
      } else if (entry.isFile() && /\.css$/i.test(entry.name)) {
        if (files.length >= MAX_FILES) return files
        files.push(relative)
      }
    }
  }
  return files
}

/** Finds where each named token is defined in the project's stylesheets. */
export async function lookupTokens(realRoot: string, names: readonly string[]): Promise<TokenLookup[]> {
  const wanted = [...new Set(names.filter(isTokenName))].slice(0, 100)
  const places = new Map<string, Array<{ file: string; declaration: ThemeDeclaration }>>()
  for (const file of await listStylesheets(realRoot)) {
    const real = path.join(realRoot, ...file.split('/'))
    let css: string
    try {
      if ((await stat(real)).size > MAX_FILE_BYTES) continue
      css = await readFile(real, 'utf8')
    } catch {
      continue
    }
    if (!css.includes('@theme')) continue
    for (const declaration of scanTheme(css)) {
      if (!wanted.includes(declaration.name)) continue
      const list = places.get(declaration.name) ?? []
      list.push({ file, declaration })
      places.set(declaration.name, list)
    }
  }
  return wanted.map((name): TokenLookup => {
    const list = places.get(name) ?? []
    if (list.length === 0) return { name, defined: false, reason: 'default', places: [] }
    if (list.length > 1) {
      return { name, defined: false, reason: 'ambiguous', places: list.map((p) => ({ file: p.file, line: p.declaration.line })) }
    }
    const { file, declaration } = list[0]!
    return { name, defined: true, file, line: declaration.line, value: declaration.value, inline: declaration.modifiers.includes('inline') }
  })
}

/** A token change as the extension sends it. `from` is the value the panel showed, checked against the file. */
export interface TokenChange {
  name: string
  from: string
  to: string
}

export class TokenError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'TokenError'
    this.code = code
  }
}

/** Checks the shape of a token edit request: one stylesheet, 1 to 20 tokens. */
export function parseTokenEdit(raw: unknown): { file: string; changes: TokenChange[] } {
  const value = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  if (typeof value.file !== 'string' || value.file.length === 0 || value.file.length > 1024) {
    throw new TokenError('invalid-edit', 'params.file must be the stylesheet the token is defined in')
  }
  if (!Array.isArray(value.changes) || value.changes.length === 0 || value.changes.length > 20) {
    throw new TokenError('invalid-edit', 'params.changes must list 1 to 20 token changes')
  }
  const changes = value.changes.map((item: unknown): TokenChange => {
    const change = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>
    if (!isTokenName(change.name)) throw new TokenError('invalid-edit', 'Each change needs a token name such as --color-brand-600')
    if (typeof change.from !== 'string') throw new TokenError('invalid-edit', `${change.name} needs the value the panel showed`)
    const problem = checkTokenValue(change.to)
    if (problem) throw new TokenError('invalid-value', `${change.name}: ${problem}`)
    return { name: change.name, from: change.from.trim(), to: (change.to as string).trim() }
  })
  if (new Set(changes.map((c) => c.name)).size !== changes.length) throw new TokenError('invalid-edit', 'Each token can change once per save')
  return { file: value.file, changes }
}

/**
 * Rewrites token values in one stylesheet's text. Each token must be defined
 * once in the file's @theme blocks with the value the panel showed. Only the
 * value's characters change.
 */
export function applyTokenChanges(css: string, file: string, changes: readonly TokenChange[]): string {
  const declarations = scanTheme(css)
  const edits: Array<{ start: number; end: number; to: string }> = []
  for (const change of changes) {
    const matches = declarations.filter((d) => d.name === change.name)
    if (matches.length === 0) throw new TokenError('not-found', `${change.name} is no longer defined in ${file}.`)
    if (matches.length > 1) throw new TokenError('ambiguous', `${change.name} is defined ${matches.length} times in ${file}, so the helper does not choose one.`)
    const declaration = matches[0]!
    if (declaration.value !== change.from) {
      throw new TokenError('stale', `${change.name} in ${file} is now ${declaration.value}, not the ${change.from} the panel showed. Pick the element again.`)
    }
    if (change.to !== change.from) edits.push({ start: declaration.start, end: declaration.end, to: change.to })
  }
  edits.sort((a, b) => b.start - a.start)
  let next = css
  for (const edit of edits) next = next.slice(0, edit.start) + edit.to + next.slice(edit.end)
  // Read it back: every token must now hold its new value, and nothing else in the theme may have moved.
  const after = scanTheme(next)
  if (after.length !== declarations.length) throw new TokenError('parse-error', 'The edited stylesheet would not read back the same, so nothing was written.')
  for (const change of changes) {
    if (after.find((d) => d.name === change.name)?.value !== change.to) {
      throw new TokenError('parse-error', 'The edited stylesheet would not read back the same, so nothing was written.')
    }
  }
  return next
}

function lineOf(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line++
  return line
}
