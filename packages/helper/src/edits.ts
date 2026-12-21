import { randomBytes } from 'node:crypto'
import { appendFile, chmod, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { EditRefusal, analyzeElement, applyChange, elementAt, parses, validateChange, type CheckedChange } from './jsx-edit.ts'
import { ResolveError, checkProjectFile, hashText, locateStamp, type ProjectFileKind } from './resolve.ts'
import { locateUsage } from './usage.ts'
import { ensureStateDir, isNotFound, statePath } from './state.ts'

// Manual mode's writes. The helper is the only part that writes to disk, and
// only here: at a location it stamped, inside the project, one file at a time,
// atomically, with each change recorded in .annotate/history.jsonl for undo.

const HISTORY_FILE = 'history.jsonl'
/** Rewrite the history keeping only recent entries once it grows past this. */
const HISTORY_MAX_BYTES = 1024 * 1024
const HISTORY_KEEP_LINES = 400
const PREVIEW_CHARS = 300
/**
 * Vite's file watcher (chokidar) drops a change that lands within about 50 ms
 * of the previous one to the same file, and the page then never reloads it.
 * Writes to one file are spaced at least this far apart.
 */
export const MIN_WRITE_GAP_MS = 120

export interface EditRequest {
  stamp: string
  /** The file's hash when the element was selected (from resolve). */
  fileHash: string
  /** Tag of the selected element, checked again when the file changed since. */
  tag: string
  change: CheckedChange
  /**
   * Where to write. Absent: at the stamped element (the component's
   * definition). A usage site: on the component element that renders the
   * stamped one there, such as `<Button>` in newsletter.tsx, so the change
   * reaches only that use (the "this use" scope).
   */
  target: UsageTargetRequest | null
}

export interface UsageTargetRequest {
  file: string
  line: number
  column: number
  /** The usage file's hash when the panel read it (from the usageTarget RPC). */
  fileHash: string
}

export interface EditResult {
  file: string
  /** Line where the file changed. */
  line: number
  /** Hash of the file after the write, for the next edit. */
  fileHash: string
  historyId: string
  /** True when the file had changed since the element was selected and was checked again before writing. */
  reresolved: boolean
  /** The edited line before and after, trimmed, for the panel. */
  before: string
  after: string
  /** Time from the request to the file being written, in milliseconds. */
  ms: number
  /** "definition" when the stamped element was written, "usage" when the usage site was. */
  scope: 'definition' | 'usage'
}

export interface UndoResult {
  file: string
  line: number
  fileHash: string
  /** The history entry that was undone. */
  undid: string
  before: string
  after: string
}

/** A stamp or change the helper will not write. `code` says why, for the panel. */
export class EditError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'EditError'
    this.code = code
  }
}

interface HistoryEdit {
  v: 1
  type: 'edit'
  id: string
  at: string
  file: string
  /** UTF-16 offset where the change starts. */
  start: number
  before: string
  after: string
  beforeHash: string
  afterHash: string
}

interface HistoryUndo {
  v: 1
  type: 'undo'
  id: string
  at: string
  of: string
}

type HistoryLine = HistoryEdit | HistoryUndo

type LocatedStampShape = Awaited<ReturnType<typeof locateStamp>>

export class EditManager {
  readonly #realRoot: string
  readonly #now: () => number
  /** One write at a time per file, and one history update at a time. */
  #locks = new Map<string, Promise<unknown>>()
  #historyLock: Promise<unknown> = Promise.resolve()
  #lastWrite = new Map<string, number>()

  constructor(realRoot: string, options: { now?: () => number } = {}) {
    this.#realRoot = realRoot
    this.#now = options.now ?? Date.now
  }

  /** Checks and applies one edit. Throws EditError with a reason the panel can show. */
  async apply(raw: unknown): Promise<EditResult> {
    const started = performance.now()
    const request = parseRequest(raw)
    const located = await this.#locate(request.stamp)
    if (request.target) return this.#applyAtUsage(request, located, request.target, started)
    return this.#withLock(located.realFile, async () => {
      // Read again under the lock: another write may have landed while waiting.
      const current = await this.#locate(request.stamp)
      if (current.tag !== request.tag) {
        throw new EditError('stale', `The file changed and ${current.file}:${current.line}:${current.column} is now a <${current.tag}>, not the <${request.tag}> you picked. Pick it again.`)
      }
      const reresolved = current.fileHash !== request.fileHash
      return this.#applyAndWrite(current, request, reresolved, started, 'definition')
    })
  }

  /**
   * Writes at a usage site: on the `<Component>` that renders the stamped
   * element there. The stamp is checked as usual, and must sit inside a
   * component that passes its className prop to it (for class changes); the
   * usage site must be a component element of that component, in a project
   * file that imports it.
   */
  async #applyAtUsage(request: EditRequest, located: LocatedStampShape, target: UsageTargetRequest, started: number): Promise<EditResult> {
    if (located.tag !== request.tag) {
      throw new EditError('stale', `The file changed and ${located.file}:${located.line}:${located.column} is now a <${located.tag}>, not the <${request.tag}> you picked. Pick it again.`)
    }
    if (!located.component) {
      throw new EditError('not-usage', `${located.file}:${located.line} is not inside a component, so there is no usage site to write to.`)
    }
    if (request.change.ops.length > 0) {
      const node = elementAt(located.code, located.realFile, located.offset)
      if (!node) throw new EditError('parse-error', `${located.file} does not parse`)
      const { classAttr } = analyzeElement(located.code, node)
      if (!classAttr.forwardsClassName) {
        throw new EditError(
          'not-forwarded',
          `${located.component} does not pass its className prop to this <${located.tag}>, so a class set where it is used would not reach it. Save to the component instead, or ask your agent.`,
        )
      }
    }
    const definition = { file: located.file, component: located.component }
    const first = await this.#locateUsage(definition, target)
    return this.#withLock(first.realFile, async () => {
      const current = await this.#locateUsage(definition, target)
      return this.#applyAndWrite(current, request, current.fileHash !== target.fileHash, started, 'usage')
    })
  }

  /** Applies the change to the element at `current.offset` and writes the file. Runs under the file's lock. */
  async #applyAndWrite(
    current: { realFile: string; file: string; code: string; offset: number; fileHash: string },
    request: EditRequest,
    reresolved: boolean,
    started: number,
    scope: EditResult['scope'],
  ): Promise<EditResult> {
    await assertRoundTrips(current.realFile, current.code)
    let next: string
    try {
      next = applyChange(current.code, current.realFile, current.offset, request.change)
    } catch (error) {
      if (error instanceof EditRefusal) throw new EditError(error.code, error.message)
      throw error
    }
    if (next === current.code) throw new EditError('no-change', 'The edit leaves the file as it is.')
    return this.#commit(current, next, reresolved, started, scope)
  }

  /**
   * Writes new file content that the caller has checked, records it for
   * undo, and describes the change. Runs under the file's lock.
   */
  async #commit(
    current: { realFile: string; file: string; code: string; fileHash: string },
    next: string,
    reresolved: boolean,
    started: number,
    scope: EditResult['scope'],
  ): Promise<EditResult> {
    await this.#write(current.realFile, next)
    const id = newId(this.#now())
    const diff = changedRange(current.code, next)
    await this.#record({
      v: 1,
      type: 'edit',
      id,
      at: new Date(this.#now()).toISOString(),
      file: current.file,
      start: diff.start,
      before: diff.before,
      after: diff.after,
      beforeHash: current.fileHash,
      afterHash: hashText(next),
    })
    return {
      file: current.file,
      line: lineOf(next, diff.start),
      fileHash: hashText(next),
      historyId: id,
      reresolved,
      before: lineAround(current.code, diff.start),
      after: lineAround(next, diff.start),
      ms: Math.round(performance.now() - started),
      scope,
    }
  }

  /**
   * Writes a change that `prepare` works out from the file's current text,
   * under the file's lock, with the same atomic write and undo history as
   * element edits. Used for theme tokens in stylesheets.
   */
  async writeChecked(
    file: string,
    kind: ProjectFileKind,
    prepare: (code: string) => string,
  ): Promise<Omit<EditResult, 'scope'>> {
    const started = performance.now()
    const realFile = await this.#checkedPath(file, kind)
    return this.#withLock(realFile, async () => {
      let code: string
      try {
        code = await readFile(realFile, 'utf8')
      } catch (error) {
        if (isNotFound(error)) throw new EditError('not-found', `${file} no longer exists.`)
        throw error
      }
      await assertRoundTrips(realFile, code)
      const next = prepare(code)
      if (next === code) throw new EditError('no-change', 'The edit leaves the file as it is.')
      const { scope: _scope, ...result } = await this.#commit({ realFile, file, code, fileHash: hashText(code) }, next, false, started, 'definition')
      return result
    })
  }

  /**
   * Undoes the newest edit not undone yet, in whichever file it was. Refuses
   * when that file changed since, so nobody's later work is overwritten.
   */
  async undo(): Promise<UndoResult> {
    const history = await this.#readHistory()
    const undone = new Set(history.filter((line): line is HistoryUndo => line.type === 'undo').map((line) => line.of))
    const entry = history.filter((line): line is HistoryEdit => line.type === 'edit' && !undone.has(line.id)).at(-1)
    if (!entry) throw new EditError('nothing-to-undo', 'There is no edit to undo.')

    const kind: ProjectFileKind = /\.css$/i.test(entry.file) ? 'css' : 'jsx'
    const realFile = await this.#checkedPath(entry.file, kind)
    return this.#withLock(realFile, async () => {
      let code: string
      try {
        code = await readFile(realFile, 'utf8')
      } catch (error) {
        if (isNotFound(error)) throw new EditError('changed-since', `${entry.file} no longer exists, so the last edit cannot be undone.`)
        throw error
      }
      if (hashText(code) !== entry.afterHash || code.slice(entry.start, entry.start + entry.after.length) !== entry.after) {
        throw new EditError(
          'changed-since',
          `${entry.file} changed after the last edit, so undoing it could overwrite newer work. Undo it in your editor instead.`,
        )
      }
      const restored = code.slice(0, entry.start) + entry.before + code.slice(entry.start + entry.after.length)
      if (hashText(restored) !== entry.beforeHash || (kind === 'jsx' && !parses(restored, realFile))) {
        throw new EditError('changed-since', `The history for ${entry.file} does not match the file, so nothing was changed.`)
      }
      await this.#write(realFile, restored)
      const id = newId(this.#now())
      await this.#record({ v: 1, type: 'undo', id, at: new Date(this.#now()).toISOString(), of: entry.id })
      const offset = Math.min(entry.start, restored.length)
      return {
        file: entry.file,
        line: lineOf(restored, offset),
        fileHash: entry.beforeHash,
        undid: entry.id,
        before: lineAround(code, offset),
        after: lineAround(restored, offset),
      }
    })
  }

  /** Whether there is an edit that `undo` would take back. */
  async canUndo(): Promise<boolean> {
    const history = await this.#readHistory()
    const undone = new Set(history.filter((line) => line.type === 'undo').map((line) => (line as HistoryUndo).of))
    return history.some((line) => line.type === 'edit' && !undone.has(line.id))
  }

  async #locate(stamp: string) {
    try {
      return await locateStamp(this.#realRoot, stamp)
    } catch (error) {
      if (error instanceof ResolveError) throw new EditError(error.code, error.message)
      throw error
    }
  }

  async #locateUsage(definition: { file: string; component: string }, target: UsageTargetRequest) {
    try {
      return await locateUsage(this.#realRoot, definition, target)
    } catch (error) {
      if (error instanceof ResolveError) throw new EditError(error.code, error.message)
      throw error
    }
  }

  /** Runs the same path checks as resolve on a file named in the history. */
  async #checkedPath(file: string, kind: ProjectFileKind = 'jsx'): Promise<string> {
    try {
      return (await checkProjectFile(this.#realRoot, file, kind)).realFile
    } catch (error) {
      if (error instanceof ResolveError) {
        throw new EditError(error.code === 'not-found' ? 'changed-since' : error.code, error.message)
      }
      throw error
    }
  }

  /** Writes atomically, waiting first if this file was written moments ago (see MIN_WRITE_GAP_MS). Runs under the file's lock. */
  async #write(file: string, data: string): Promise<void> {
    const wait = (this.#lastWrite.get(file) ?? -Infinity) + MIN_WRITE_GAP_MS - performance.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    await writeAtomic(file, data)
    this.#lastWrite.set(file, performance.now())
  }

  #withLock<T>(file: string, run: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(file) ?? Promise.resolve()
    const next = previous.then(run, run)
    const settled = next.catch(() => {})
    this.#locks.set(file, settled)
    void settled.then(() => {
      if (this.#locks.get(file) === settled) this.#locks.delete(file)
    })
    return next
  }

  async #readHistory(): Promise<HistoryLine[]> {
    await this.#historyLock
    let text: string
    try {
      text = await readFile(statePath(this.#realRoot, HISTORY_FILE), 'utf8')
    } catch (error) {
      if (isNotFound(error)) return []
      throw error
    }
    const lines: HistoryLine[] = []
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue
      try {
        const line = JSON.parse(raw) as HistoryLine
        if (line?.v === 1 && (line.type === 'edit' || line.type === 'undo')) lines.push(line)
      } catch {
        // A half-written last line after a crash: skip it.
      }
    }
    return lines
  }

  #record(line: HistoryLine): Promise<void> {
    const write = this.#historyLock.then(async () => {
      await ensureStateDir(this.#realRoot)
      const target = statePath(this.#realRoot, HISTORY_FILE)
      await appendFile(target, `${JSON.stringify(line)}\n`, 'utf8')
      const info = await stat(target)
      if (info.size > HISTORY_MAX_BYTES) {
        const kept = (await readFile(target, 'utf8')).split('\n').filter(Boolean).slice(-HISTORY_KEEP_LINES)
        await writeAtomic(target, `${kept.join('\n')}\n`)
      }
    })
    this.#historyLock = write.catch(() => {})
    return write
  }
}

function parseRequest(raw: unknown): EditRequest {
  if (typeof raw !== 'object' || raw === null) throw new EditError('invalid-edit', 'params must be an object')
  const value = raw as Record<string, unknown>
  if (typeof value.stamp !== 'string') throw new EditError('invalid-edit', 'params.stamp must be a string')
  if (typeof value.fileHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.fileHash)) {
    throw new EditError('invalid-edit', 'params.fileHash must be the hash resolve returned')
  }
  if (typeof value.tag !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value.tag)) throw new EditError('invalid-edit', 'params.tag must be a tag name')
  let target: UsageTargetRequest | null = null
  if (value.target !== undefined && value.target !== null) {
    const t = (typeof value.target === 'object' ? value.target : {}) as Record<string, unknown>
    const position = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= 9_999_999
    if (typeof t.file !== 'string' || !position(t.line) || !position(t.column) || typeof t.fileHash !== 'string' || !/^[0-9a-f]{64}$/.test(t.fileHash)) {
      throw new EditError('invalid-edit', 'params.target must be a usage site with file, line, column and fileHash')
    }
    target = { file: t.file, line: t.line as number, column: t.column as number, fileHash: t.fileHash }
  }
  try {
    return { stamp: value.stamp, fileHash: value.fileHash, tag: value.tag, change: validateChange(value.change), target }
  } catch (error) {
    if (error instanceof EditRefusal) throw new EditError(error.code, error.message)
    throw error
  }
}

/** Refuses files whose bytes would change just by being read and written as UTF-8. */
async function assertRoundTrips(file: string, code: string): Promise<void> {
  const bytes = await readFile(file)
  if (!bytes.equals(Buffer.from(code, 'utf8'))) {
    throw new EditError('unsupported-file', 'This file is not plain UTF-8, so the helper does not write to it.')
  }
}

/**
 * Writes a temp file next to the target, then renames it over the target, so
 * Vite and editors never see a half-written file. Keeps the file's mode. On
 * Windows a watcher can hold the file for a moment, so the rename is retried
 * and, as a last resort, the file is written in place.
 */
export async function writeAtomic(file: string, data: string): Promise<void> {
  let mode = 0o644
  try {
    mode = (await stat(file)).mode & 0o777
  } catch (error) {
    if (!isNotFound(error)) throw error
  }
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(4).toString('hex')}.annotate-tmp`)
  await writeFile(temp, data, { mode })
  await chmod(temp, mode).catch(() => {})
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, file)
      return
    } catch (error) {
      const code = (error as { code?: string }).code
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
        continue
      }
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        await rm(temp, { force: true })
        await writeFile(file, data)
        return
      }
      await rm(temp, { force: true })
      throw error
    }
  }
}

/** The smallest range that differs between two versions of a file. */
export function changedRange(before: string, after: string): { start: number; before: string; after: string } {
  let start = 0
  const max = Math.min(before.length, after.length)
  while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++
  let endBefore = before.length
  let endAfter = after.length
  while (endBefore > start && endAfter > start && before.charCodeAt(endBefore - 1) === after.charCodeAt(endAfter - 1)) {
    endBefore--
    endAfter--
  }
  return { start, before: before.slice(start, endBefore), after: after.slice(start, endAfter) }
}

function lineOf(code: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset; i++) if (code.charCodeAt(i) === 10) line++
  return line
}

/** The trimmed line holding `offset`, cut to a readable length. */
function lineAround(code: string, offset: number): string {
  const start = code.lastIndexOf('\n', offset - 1) + 1
  const end = code.indexOf('\n', offset)
  const line = code.slice(start, end === -1 ? code.length : end).replace(/\r$/, '').trim()
  return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - 1)}…` : line
}

function newId(now: number): string {
  return `ed_${now.toString(36)}_${randomBytes(4).toString('hex')}`
}

