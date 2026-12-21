import { DEFAULT_ATTRIBUTE, findHostElements } from '@annotate/vite-plugin'
import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { analyzeElement, elementAt, offsetAt, type ClassAttrInfo, type TextInfo } from './jsx-edit.ts'
import { isNotFound } from './state.ts'
import { findUsages, type SharedUse, type UsageSite } from './usage.ts'

/** What `resolve` returns for a stamp the helper could verify. */
export interface ResolvedLocation {
  /** Project-relative path with forward slashes. */
  file: string
  line: number
  column: number
  tag: string
  /** Component the element is defined in, from the file's own source. */
  component: string | null
  /** v1 grades: exact, likely, guess. A verified stamp is always exact. */
  grade: 'exact'
  /**
   * Where the component is used. The page's owner stack supplies it, so
   * `resolve` leaves it null and the `usage` call fills it in separately.
   */
  usage: UsageSite | null
  /** Where the component this element is defined in is rendered across the project. Null from `resolveStamp`. */
  sharedUse: SharedUse | null
  /** SHA-256 of the file when it was resolved, so later writes can detect drift. */
  fileHash: string
  /** The element's className as written, and which classes manual mode can change. */
  classAttr: ClassAttrInfo
  /** The element's text, when it is a plain JSX text child that can be edited. */
  text: TextInfo
}

/** A stamp checked against the file on disk, with what an edit needs. */
export interface LocatedStamp {
  realFile: string
  /** Project-relative path with forward slashes. */
  file: string
  line: number
  column: number
  tag: string
  component: string | null
  code: string
  /** UTF-16 offset of the opening tag's `<`. */
  offset: number
  fileHash: string
}

export type ResolveErrorCode =
  | 'invalid-stamp'
  | 'not-allowed'
  | 'outside-project'
  | 'not-found'
  | 'too-large'
  | 'parse-error'
  | 'stale'
  | 'not-usage'

export class ResolveError extends Error {
  readonly code: ResolveErrorCode
  constructor(code: ResolveErrorCode, message: string) {
    super(message)
    this.name = 'ResolveError'
    this.code = code
  }
}

const MAX_STAMP_LENGTH = 1024
const MAX_FILE_BYTES = 2 * 1024 * 1024
const JSX_FILE = /\.[jt]sx$/i
const CSS_FILE = /\.css$/i

/** Which files a path check accepts: JSX sources (stamps, usage sites) or stylesheets (theme tokens). */
export type ProjectFileKind = 'jsx' | 'css'

/** Splits `src/App.tsx:12:5` into its parts. The path may itself contain colons. */
export function parseStamp(stamp: unknown): { file: string; line: number; column: number } {
  if (typeof stamp !== 'string' || stamp.length === 0 || stamp.length > MAX_STAMP_LENGTH) {
    throw new ResolveError('invalid-stamp', 'Expected a stamp like "src/App.tsx:12:5"')
  }
  const match = /^(.+):([1-9]\d{0,6}):([1-9]\d{0,6})$/.exec(stamp)
  if (!match) throw new ResolveError('invalid-stamp', 'Expected a stamp like "src/App.tsx:12:5"')
  return { file: match[1]!, line: Number(match[2]), column: Number(match[3]) }
}

/**
 * Checks a `data-ann-loc` value against the project on disk and returns the
 * element it points at.
 *
 * The stamp comes from a web page, so nothing in it is trusted: the path must
 * stay inside the project root after symlinks are resolved, must be a .tsx or
 * .jsx file outside node_modules, and the line and column must land on a host
 * element that the Vite plugin itself would stamp.
 */
export async function resolveStamp(
  realRoot: string,
  stamp: unknown,
  options: { attribute?: string } = {},
): Promise<ResolvedLocation> {
  const located = await locateStamp(realRoot, stamp, options)
  const element = elementAt(located.code, located.realFile, located.offset)
  if (!element) throw new ResolveError('parse-error', `${located.file} does not parse`)
  const { classAttr, text } = analyzeElement(located.code, element)
  return {
    file: located.file,
    line: located.line,
    column: located.column,
    tag: located.tag,
    component: located.component,
    grade: 'exact',
    usage: null,
    sharedUse: null,
    fileHash: located.fileHash,
    classAttr,
    text,
  }
}

/**
 * `resolveStamp`, plus where the element's component is rendered across the
 * project, so the panel can say that an edit changes every use of it.
 */
export async function resolveWithSharedUse(
  realRoot: string,
  stamp: unknown,
  options: { attribute?: string } = {},
): Promise<ResolvedLocation> {
  const location = await resolveStamp(realRoot, stamp, options)
  if (!location.component) return location
  return { ...location, sharedUse: await findUsages(realRoot, location.file, location.component) }
}

/** Does the checks `resolveStamp` describes and returns the file's content with the element's offset. */
export async function locateStamp(
  realRoot: string,
  stamp: unknown,
  options: { attribute?: string } = {},
): Promise<LocatedStamp> {
  const { file, line, column } = parseStamp(stamp)
  const { realFile, file: relativePosix } = await checkProjectFile(realRoot, file)

  const code = await readFile(realFile, 'utf8')
  const elements = findHostElements(code, { filename: realFile, attribute: options.attribute ?? DEFAULT_ATTRIBUTE })
  if (!elements) throw new ResolveError('parse-error', `${file} does not parse`)
  const element = elements.find((e) => e.line === line && e.column === column)
  if (!element) {
    throw new ResolveError(
      'stale',
      `No element starts at ${file}:${line}:${column}. The file may have changed since the page loaded.`,
    )
  }

  return {
    realFile,
    file: relativePosix,
    line,
    column,
    tag: element.tag,
    component: element.component,
    code,
    offset: offsetAt(code, line, column),
    fileHash: hashText(code),
  }
}

/**
 * Checks a project-relative path the way stamps are checked: inside the
 * project after symlinks, a .tsx or .jsx file outside node_modules, at most
 * 2 MB. Returns the real path and the path relative to the project.
 */
export async function checkProjectFile(
  realRoot: string,
  file: string,
  kind: ProjectFileKind = 'jsx',
): Promise<{ realFile: string; file: string }> {
  checkRelativePath(file, kind)
  let realFile: string
  try {
    realFile = await realpath(path.resolve(realRoot, file))
  } catch (error) {
    if (isNotFound(error)) throw new ResolveError('not-found', `${file} does not exist in this project`)
    throw error
  }
  const relative = path.relative(realRoot, realFile)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new ResolveError('outside-project', `${file} resolves to a file outside the project`)
  }
  const relativePosix = relative.split(path.sep).join('/')
  checkRelativePath(relativePosix, kind)

  const info = await stat(realFile)
  if (!info.isFile()) throw new ResolveError('not-found', `${file} is not a file`)
  if (info.size > MAX_FILE_BYTES) throw new ResolveError('too-large', `${file} is larger than 2 MB`)
  return { realFile, file: relativePosix }
}

export function hashText(code: string): string {
  return createHash('sha256').update(code).digest('hex')
}

function checkRelativePath(file: string, kind: ProjectFileKind = 'jsx'): void {
  if (file.includes('\0') || file.includes('\\') || path.posix.isAbsolute(file) || /^[a-z]:/i.test(file)) {
    throw new ResolveError('not-allowed', 'Stamps must hold a project-relative path with forward slashes')
  }
  const segments = file.split('/')
  if (segments.some((s) => s === '..' || s === '.' || s === '')) {
    throw new ResolveError('not-allowed', 'Stamps must not contain ".", ".." or empty path segments')
  }
  if (segments.includes('node_modules')) {
    throw new ResolveError('not-allowed', 'Files inside node_modules are never resolved')
  }
  if (kind === 'css') {
    if (!CSS_FILE.test(file)) throw new ResolveError('not-allowed', 'Only .css files hold theme tokens')
  } else if (!JSX_FILE.test(file)) throw new ResolveError('not-allowed', 'Only .tsx and .jsx files can be resolved')
}
