// Usage sites for elements inside shared components (spec: Source mapping,
// fallback chain step 3, and "Usage site vs definition site").
//
// Two jobs, both answered from the project's own files:
// - verifyOwners: the page reports where each parent component was rendered
//   (React's owner stack, mapped through Vite's source maps). That comes from
//   the page's main world, which page code controls, so each candidate is
//   kept only when a component element really starts at that place in a
//   project file. The result is shown and sent to agents; it never decides
//   which file manual mode writes.
// - findUsages: counts where a component is rendered across the project, so
//   the panel can warn that an edit inside it changes every use.

import { scanComponents, type ComponentScan } from '@annotate/vite-plugin'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { analyzeElement, elementAt, offsetAt, type ClassAttrInfo, type TextInfo } from './jsx-edit.ts'
import { checkProjectFile, hashText, ResolveError } from './resolve.ts'

/** Where a parent component is rendered, checked against the file on disk. */
export interface UsageSite {
  /** Project-relative path with forward slashes. */
  file: string
  line: number
  column: number
  /** The tag as written there, such as `Button` or `UI.Button`. */
  name: string
  /** The component that renders it, from the file's own source. */
  component: string | null
  /** likely: a component element starts exactly there. guess: the nearest element of that name. */
  grade: 'likely' | 'guess'
}

/** One frame of the owner stack, as the extension mapped it. Untrusted. */
export interface OwnerCandidate {
  file: string
  line: number
  column: number
  /** The component name React reported for this owner. */
  name: string | null
}

/** Where a component is rendered across the project. */
export interface SharedUse {
  component: string
  /** Component elements found that render it. */
  count: number
  /** The first sites, sorted by file and line. */
  sites: Array<{ file: string; line: number; column: number }>
  /** True when there are more sites than listed. */
  truncated: boolean
  /** True when the file limit stopped the scan early, so `count` may be low. */
  partial: boolean
}

/** A usage site checked for writing: the component element there, read from the file on disk. */
export interface LocatedUsage {
  realFile: string
  /** Project-relative path with forward slashes. */
  file: string
  line: number
  column: number
  /** The tag as written there, such as `Button`. */
  name: string
  /** The component whose render holds this element, from the file's own source. */
  component: string | null
  code: string
  /** UTF-16 offset of the element's `<`. */
  offset: number
  fileHash: string
}

/** What the panel needs to offer "this use" as a scope: the usage element's className and text, as written. */
export interface UsageTarget {
  file: string
  line: number
  column: number
  name: string
  component: string | null
  fileHash: string
  classAttr: ClassAttrInfo
  text: TextInfo
}

const MAX_CANDIDATES = 8
const MAX_SITES = 20
const MAX_FILES = 5000
const MAX_FILE_BYTES = 2 * 1024 * 1024
const NEAR_LINES = 3
const JSX_FILE = /\.[jt]sx$/i
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage'])
const NAME = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/
/** Import prefixes that commonly stand for the source folder or project root. */
const ALIAS = /^(?:@\/|~\/|#\/|@@\/|@src\/|src\/)/

/** Checks the candidates' shape. They came from the page, so anything odd is dropped. */
export function parseOwnerCandidates(raw: unknown): OwnerCandidate[] {
  if (!Array.isArray(raw)) return []
  const out: OwnerCandidate[] = []
  for (const item of raw.slice(0, MAX_CANDIDATES)) {
    if (typeof item !== 'object' || item === null) continue
    const value = item as Record<string, unknown>
    if (typeof value.file !== 'string' || value.file.length === 0 || value.file.length > 1024) continue
    const line = value.line
    const column = value.column
    if (!isPosition(line) || !isPosition(column)) continue
    const name = typeof value.name === 'string' && value.name.length <= 100 && NAME.test(value.name) ? value.name : null
    out.push({ file: value.file, line, column, name })
  }
  return out
}

/**
 * Keeps each owner-stack frame that points at a component element in a
 * project file, nearest owner first. A frame whose position is off but whose
 * component name appears within a few lines is kept as a guess.
 */
export async function verifyOwners(realRoot: string, raw: unknown): Promise<UsageSite[]> {
  const index = usageIndex(realRoot)
  const sites: UsageSite[] = []
  for (const candidate of parseOwnerCandidates(raw)) {
    let checked: { realFile: string; file: string }
    try {
      checked = await checkProjectFile(realRoot, candidate.file)
    } catch (error) {
      if (error instanceof ResolveError) continue
      throw error
    }
    const scan = await index.scan(checked.realFile)
    if (!scan) continue
    const site = matchSite(scan, candidate)
    if (!site) continue
    const last = sites.at(-1)
    if (last && last.file === checked.file && last.line === site.line && last.column === site.column) continue
    sites.push({ file: checked.file, ...site })
  }
  return sites
}

function matchSite(scan: ComponentScan, candidate: OwnerCandidate): Omit<UsageSite, 'file'> | null {
  const exact = scan.elements.find((e) => e.line === candidate.line && e.column === candidate.column)
  if (exact) return { ...exact, grade: 'likely' }
  const sameLine = scan.elements.filter((e) => e.line === candidate.line)
  if (sameLine.length === 1) return { ...sameLine[0]!, grade: 'likely' }
  if (!candidate.name) return null
  const short = candidate.name.split('.').pop()!
  const near = scan.elements
    .filter((e) => (e.name === candidate.name || e.name.split('.').pop() === short) && Math.abs(e.line - candidate.line) <= NEAR_LINES)
    .sort((a, b) => Math.abs(a.line - candidate.line) - Math.abs(b.line - candidate.line))
  return near[0] ? { ...near[0], grade: 'guess' } : null
}

/**
 * Checks that a component element starts at `site` and that it renders
 * `component`, defined in `definitionFile`: in that same file, or imported
 * from it by a relative path or a common alias. This is the check before
 * manual mode writes at a usage site, so a site the page made up, or an
 * element of another component with the same name, is refused.
 */
export async function locateUsage(
  realRoot: string,
  definition: { file: string; component: string },
  site: { file: unknown; line: unknown; column: unknown },
): Promise<LocatedUsage> {
  if (typeof site.file !== 'string' || !isPosition(site.line) || !isPosition(site.column)) {
    throw new ResolveError('invalid-stamp', 'A usage site needs a file, line and column')
  }
  const { realFile, file } = await checkProjectFile(realRoot, site.file)
  const code = await readFile(realFile, 'utf8')
  let scan: ComponentScan | null = null
  try {
    scan = scanComponents(code, { filename: realFile })
  } catch {
    scan = null
  }
  if (!scan) throw new ResolveError('parse-error', `${file} does not parse`)
  const element = scan.elements.find((e) => e.line === site.line && e.column === site.column)
  if (!element) {
    throw new ResolveError('stale', `No component element starts at ${file}:${site.line}:${site.column}. The file may have changed; pick the element again.`)
  }
  if (!rendersComponent(scan, file, element.name, definition)) {
    throw new ResolveError(
      'not-usage',
      `The <${element.name}> at ${file}:${site.line} is not one the helper can tie to ${definition.component} in ${definition.file}. It follows direct imports, not re-exports through an index file.`,
    )
  }
  return {
    realFile,
    file,
    line: site.line,
    column: site.column,
    name: element.name,
    component: element.component,
    code,
    offset: offsetAt(code, site.line, site.column),
    fileHash: hashText(code),
  }
}

/** `locateUsage`, plus the usage element's className and text for the panel. */
export async function usageTarget(
  realRoot: string,
  definition: { file: string; component: string },
  site: { file: unknown; line: unknown; column: unknown },
): Promise<UsageTarget> {
  const located = await locateUsage(realRoot, definition, site)
  const node = elementAt(located.code, located.realFile, located.offset)
  if (!node) throw new ResolveError('parse-error', `${located.file} does not parse`)
  const { classAttr, text } = analyzeElement(located.code, node)
  return {
    file: located.file,
    line: located.line,
    column: located.column,
    name: located.name,
    component: located.component,
    fileHash: located.fileHash,
    classAttr,
    text,
  }
}

/** Whether the element name `name` in `file` refers to `definition.component` from `definition.file`. */
function rendersComponent(scan: ComponentScan, file: string, name: string, definition: { file: string; component: string }): boolean {
  if (file === definition.file && name === definition.component) return true
  const target = withoutExtension(definition.file)
  for (const binding of scan.imports) {
    if (!importsFile(binding.source, file, target)) continue
    if ((binding.imported === definition.component || (binding.imported === 'default' && binding.local === definition.component)) && name === binding.local) {
      return true
    }
    if (binding.imported === '*' && name === `${binding.local}.${definition.component}`) return true
  }
  return false
}

/**
 * Finds where `component`, defined in `definitionFile`, is rendered: in its
 * own file, and in files that import it from that file by a relative path or
 * a common alias such as `@/`. Re-exports through an index file are not
 * followed, so the count can be low for components behind a barrel file.
 */
export async function findUsages(realRoot: string, definitionFile: string, component: string): Promise<SharedUse> {
  return usageIndex(realRoot).findUsages(definitionFile, component)
}

class UsageIndex {
  readonly #root: string
  readonly #cache = new Map<string, { mtimeMs: number; size: number; scan: ComponentScan | null }>()

  constructor(realRoot: string) {
    this.#root = realRoot
  }

  /** Parses a file, reusing the last result while the file is unchanged. */
  async scan(realFile: string): Promise<ComponentScan | null> {
    let info
    try {
      info = await stat(realFile)
    } catch {
      this.#cache.delete(realFile)
      return null
    }
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null
    const cached = this.#cache.get(realFile)
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.scan
    let scan: ComponentScan | null = null
    try {
      scan = scanComponents(await readFile(realFile, 'utf8'), { filename: realFile })
    } catch {
      scan = null
    }
    this.#cache.set(realFile, { mtimeMs: info.mtimeMs, size: info.size, scan })
    return scan
  }

  async findUsages(definitionFile: string, component: string): Promise<SharedUse> {
    const { files, partial } = await this.#listFiles()
    const target = withoutExtension(definitionFile)
    const sites: SharedUse['sites'] = []
    for (const file of files) {
      const scan = await this.scan(path.join(this.#root, ...file.split('/')))
      if (!scan) continue
      const names = new Set<string>()
      if (file === definitionFile) names.add(component)
      for (const binding of scan.imports) {
        if (!importsFile(binding.source, file, target)) continue
        if (binding.imported === component || (binding.imported === 'default' && binding.local === component)) names.add(binding.local)
        else if (binding.imported === '*') names.add(`${binding.local}.${component}`)
      }
      if (names.size === 0) continue
      for (const element of scan.elements) {
        if (names.has(element.name)) sites.push({ file, line: element.line, column: element.column })
      }
    }
    sites.sort((a, b) => (a.file === b.file ? a.line - b.line || a.column - b.column : a.file < b.file ? -1 : 1))
    return { component, count: sites.length, sites: sites.slice(0, MAX_SITES), truncated: sites.length > MAX_SITES, partial }
  }

  /** Every .jsx and .tsx file in the project, skipping node_modules, build output and dot folders. */
  async #listFiles(): Promise<{ files: string[]; partial: boolean }> {
    const files: string[] = []
    const pending = ['']
    while (pending.length > 0) {
      const dir = pending.shift()!
      let entries
      try {
        entries = await readdir(path.join(this.#root, ...dir.split('/').filter(Boolean)), { withFileTypes: true })
      } catch {
        continue
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of entries) {
        const relative = dir ? `${dir}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          if (!entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name)) pending.push(relative)
        } else if (entry.isFile() && JSX_FILE.test(entry.name)) {
          if (files.length >= MAX_FILES) return { files, partial: true }
          files.push(relative)
        }
      }
    }
    return { files, partial: false }
  }
}

/** Does `source`, imported from `importer`, name the module `target` (a project path without extension)? */
export function importsFile(source: string, importer: string, target: string): boolean {
  const wanted = [target, target.endsWith('/index') ? target.slice(0, -'/index'.length) : null].filter(Boolean) as string[]
  if (source.startsWith('./') || source.startsWith('../')) {
    const resolved = withoutExtension(path.posix.normalize(path.posix.join(path.posix.dirname(importer), source)))
    return wanted.includes(resolved)
  }
  const match = ALIAS.exec(source)
  if (!match) return false
  const rest = withoutExtension(source.slice(match[0].length))
  if (!rest) return false
  return wanted.some((w) => w === rest || w.endsWith(`/${rest}`))
}

function withoutExtension(file: string): string {
  return file.replace(/\.(?:[cm]?[jt]sx?)$/i, '')
}

function isPosition(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 9_999_999
}

const indexes = new Map<string, UsageIndex>()

function usageIndex(realRoot: string): UsageIndex {
  let index = indexes.get(realRoot)
  if (!index) {
    index = new UsageIndex(realRoot)
    indexes.set(realRoot, index)
  }
  return index
}
