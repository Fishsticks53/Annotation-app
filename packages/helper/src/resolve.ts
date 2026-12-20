import { DEFAULT_ATTRIBUTE, findHostElements } from '@annotate/vite-plugin'
import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { isNotFound } from './state.ts'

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
  /** Where the component is used. Comes from the owner stack in milestone 8. */
  usage: null
  /** SHA-256 of the file when it was resolved, so later writes can detect drift. */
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
  const { file, line, column } = parseStamp(stamp)
  checkRelativePath(file)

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
  checkRelativePath(relativePosix)

  const info = await stat(realFile)
  if (!info.isFile()) throw new ResolveError('not-found', `${file} is not a file`)
  if (info.size > MAX_FILE_BYTES) throw new ResolveError('too-large', `${file} is larger than 2 MB`)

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
    file: relativePosix,
    line,
    column,
    tag: element.tag,
    component: element.component,
    grade: 'exact',
    usage: null,
    fileHash: createHash('sha256').update(code).digest('hex'),
  }
}

function checkRelativePath(file: string): void {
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
  if (!JSX_FILE.test(file)) throw new ResolveError('not-allowed', 'Only .tsx and .jsx files can be resolved')
}
