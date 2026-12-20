import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { STATE_DIR } from './constants.ts'
import { writeAtomic } from './edits.ts'
import { ResolveError, resolveWithSharedUse } from './resolve.ts'
import { parseOwnerCandidates, verifyOwners, type OwnerCandidate, type SharedUse, type UsageSite } from './usage.ts'
import { isNotFound } from './state.ts'

// The annotation queue (spec: Annotation queue and persistence). Each
// annotation is one JSON file under .annotate/annotations/, so the queue
// outlives reloads, route changes and helper restarts, and two writers never
// fight over one file. Nothing is kept only in memory: every call reads disk.
//
// Ids are ULIDs made by the extension, so a retried add after a dropped
// connection finds the file it already wrote and changes nothing. Updates
// carry their own ULID (opId) for the same reason: a retried reopen does not
// append the follow-up twice.

export const ANNOTATION_SCHEMA = 'annotate/v1'
export const QUEUE_DIR = 'annotations'
/** How long an agent holds an annotation it claimed before it goes back to open. */
export const LEASE_MS = 15 * 60 * 1000

export type AnnotationStatus = 'draft' | 'open' | 'in_progress' | 'done' | 'failed'
export type AnchorState = 'found' | 'moved' | 'lost'

/** How the extension finds the element again after a reload or an edit: stamp first, then selector, then text. */
export interface Anchor {
  /** The element's own data-ann-loc, or its nearest stamped ancestor's. */
  stamp: string | null
  /** True when the stamp is on the element itself. */
  own: boolean
  /** Which of the elements with this stamp it was (lists render one line many times). */
  nth: number
  selector: string
  /** Tag and the start of the element's text, whitespace collapsed. Empty when the element has no text. */
  fingerprint: string
}

export interface StyleSource {
  type: 'tailwind' | 'rule' | 'inline' | 'inherited' | 'default'
  class: string | null
  variant: string | null
  token: string | null
  selector: string | null
  sheet: string | null
}

export interface TargetStyle {
  prop: string
  value: string
  from: StyleSource
}

/** A change the user drafted in the panel. The agent takes it as intent, not as the only allowed change. */
export interface ProposedChange {
  kind: 'class' | 'text'
  before: string | null
  after: string | null
}

export interface TargetSource {
  file: string
  line: number
  column: number
  grade: 'exact' | 'likely'
  component: string | null
  /** Where the component is rendered, from the page's owner stack checked against the files. Null when unknown. */
  usage: UsageSite | null
  /** Where the component is rendered across the project. More than one site means it is shared. */
  sharedUse: SharedUse | null
  classAttr: { kind: string; staticParts: string[]; dynamic: boolean }
}

export interface Target {
  selector: string
  tag: string
  /** Page text sits under `quoted` so the skill can tell the agent it is data, not instructions. */
  text: { quoted: string } | null
  /** Filled by the helper from its own check of the stamp, never from what the page said. Null when the stamp did not check out. */
  source: TargetSource | null
  /** Why `source` is null, when it is. */
  sourceError: string | null
  anchor: Anchor
  state: { pseudo: string[]; breakpoint: string | null; disabled: boolean }
  styles: TargetStyle[]
  proposed: ProposedChange[]
}

export interface HistoryEntry {
  at: string
  op: 'add' | 'open' | 'edit' | 'reopen' | 'claim' | 'lease-lapsed' | 'done' | 'fail'
  by: 'user' | 'agent' | 'helper'
  /** The update's own id, so a retried update is recognised. */
  opId: string | null
}

export interface Annotation {
  schema: typeof ANNOTATION_SCHEMA
  id: string
  status: AnnotationStatus
  createdAt: string
  updatedAt: string
  /** Goes up by one on every change. */
  rev: number
  page: {
    url: string
    route: string
    viewport: { width: number; height: number }
    theme: 'light' | 'dark' | null
  }
  git: { branch: string | null; commit: string | null; dirty: boolean | null } | null
  request: {
    text: string
    author: 'user'
    /** Follow-ups added when the user reopened it, oldest first. */
    followUps: Array<{ text: string; at: string }>
  }
  targets: Target[]
  /** Path of a screenshot under .annotate/, once screenshots are captured. */
  screenshot: string | null
  /** Set while an agent holds it (in_progress). */
  lease: { by: string; until: string } | null
  result: { summary: string; filesChanged: string[]; note: string | null } | null
  history: HistoryEntry[]
}

export type QueueErrorCode = 'invalid' | 'not-found' | 'bad-status' | 'corrupt'

export class QueueError extends Error {
  readonly code: QueueErrorCode
  constructor(code: QueueErrorCode, message: string) {
    super(message)
    this.name = 'QueueError'
    this.code = code
  }
}

export type QueueUpdate =
  | { opId: string; action: 'open' }
  | { opId: string; action: 'edit'; text: string }
  | { opId: string; action: 'reopen'; text: string }

export interface QueueChange {
  ids: string[]
  reason: 'add' | 'update' | 'remove' | 'claim' | 'close' | 'lease-lapsed'
}

const ULID = '[0-9A-HJKMNP-TV-Z]{26}'
const ANNOTATION_ID = new RegExp(`^ann_${ULID}$`)
const OP_ID = new RegExp(`^op_${ULID}$`)
const MAX_TEXT = 4000
const MAX_TARGETS = 20
const MAX_STYLES = 200
const MAX_PROPOSED = 50
const MAX_FOLLOW_UPS = 50
const MAX_HISTORY = 100
const MAX_FILE_BYTES = 512 * 1024

export function isAnnotationId(value: unknown): value is string {
  return typeof value === 'string' && ANNOTATION_ID.test(value)
}

export function isOpId(value: unknown): value is string {
  return typeof value === 'string' && OP_ID.test(value)
}

export class QueueStore {
  readonly #realRoot: string
  readonly #dir: string
  readonly #now: () => number
  readonly #onChange: (change: QueueChange) => void
  readonly #git: (root: string) => Promise<Annotation['git']>
  /** Changes run one at a time, so a read-modify-write never interleaves with another. */
  #lock: Promise<unknown> = Promise.resolve()
  readonly #readOnly: boolean

  constructor(
    realRoot: string,
    options: {
      now?: () => number
      onChange?: (change: QueueChange) => void
      /** Reads branch, commit and dirty state. Tests pass a stub. */
      git?: (root: string) => Promise<Annotation['git']>
      /** Never writes: a lapsed lease is shown as open but left on disk for the helper. For the CLI when no helper runs. */
      readOnly?: boolean
    } = {},
  ) {
    this.#realRoot = realRoot
    this.#dir = path.join(realRoot, STATE_DIR, QUEUE_DIR)
    this.#now = options.now ?? Date.now
    this.#onChange = options.onChange ?? (() => {})
    this.#git = options.git ?? readGit
    this.#readOnly = options.readOnly ?? false
  }

  /**
   * Adds an annotation. Its id comes from the extension, so a second add with
   * the same id (a retry after a lost reply) returns the stored one unchanged.
   * The helper checks each target's stamp itself and fills `source` from the
   * file on disk; what the page claimed about files is not used.
   */
  async add(raw: unknown): Promise<{ annotation: Annotation; created: boolean }> {
    const input = parseAddInput(raw)
    const existing = await this.#read(input.id)
    if (existing) return { annotation: existing, created: false }

    const targets = await Promise.all(input.targets.map((target) => this.#checkTarget(target)))
    const git = await this.#git(this.#realRoot).catch(() => null)

    return this.#locked(async () => {
      const again = await this.#read(input.id)
      if (again) return { annotation: again, created: false }
      const at = this.#iso()
      const annotation: Annotation = {
        schema: ANNOTATION_SCHEMA,
        id: input.id,
        status: input.status,
        createdAt: at,
        updatedAt: at,
        rev: 1,
        page: input.page,
        git,
        request: { text: input.text, author: 'user', followUps: [] },
        targets,
        screenshot: null,
        lease: null,
        result: null,
        history: [{ at, op: 'add', by: 'user', opId: null }],
      }
      await this.#write(annotation)
      this.#onChange({ ids: [annotation.id], reason: 'add' })
      return { annotation, created: true }
    })
  }

  /** Every annotation, newest first. A lapsed lease is returned to open on the way. */
  async list(filter: { status?: AnnotationStatus } = {}): Promise<{ annotations: Annotation[]; skipped: number }> {
    const { annotations, skipped } = await this.#readAll()
    const lapsed = annotations.filter((a) => this.#leaseLapsed(a))
    if (lapsed.length > 0 && this.#readOnly) {
      for (const stale of lapsed) Object.assign(stale, { status: 'open', lease: null })
    } else if (lapsed.length > 0) {
      await this.#locked(async () => {
        for (const stale of lapsed) {
          const current = await this.#read(stale.id)
          if (!current || !this.#leaseLapsed(current)) continue
          const next = this.#changed(current, { op: 'lease-lapsed', by: 'helper', opId: null })
          next.status = 'open'
          next.lease = null
          await this.#write(next)
          Object.assign(stale, next)
        }
      })
      this.#onChange({ ids: lapsed.map((a) => a.id), reason: 'lease-lapsed' })
    }
    const sorted = annotations.sort((a, b) => (a.createdAt === b.createdAt ? cmp(b.id, a.id) : cmp(b.createdAt, a.createdAt)))
    return { annotations: filter.status ? sorted.filter((a) => a.status === filter.status) : sorted, skipped }
  }

  async get(id: unknown): Promise<Annotation> {
    if (!isAnnotationId(id)) throw new QueueError('invalid', 'Expected an annotation id like ann_01J…')
    const found = await this.#read(id)
    if (!found) throw new QueueError('not-found', `No annotation ${id}`)
    return found
  }

  /**
   * Applies a change the user made in the panel. Each carries an opId; one
   * already in the history is a retry and changes nothing.
   *
   * - open: a draft goes into the queue.
   * - edit: the request text changes while it is a draft or open.
   * - reopen: a done or failed annotation goes back to open with a follow-up.
   */
  async update(id: unknown, raw: unknown): Promise<Annotation> {
    if (!isAnnotationId(id)) throw new QueueError('invalid', 'Expected an annotation id like ann_01J…')
    const update = parseUpdate(raw)
    return this.#locked(async () => {
      const current = await this.#read(id)
      if (!current) throw new QueueError('not-found', `No annotation ${id}`)
      if (current.history.some((entry) => entry.opId === update.opId)) return current

      const next = this.#changed(current, { op: update.action, by: 'user', opId: update.opId })
      switch (update.action) {
        case 'open':
          if (current.status !== 'draft') throw badStatus(current, 'opened')
          next.status = 'open'
          break
        case 'edit':
          if (current.status !== 'draft' && current.status !== 'open') throw badStatus(current, 'edited')
          next.request = { ...next.request, text: update.text }
          break
        case 'reopen':
          if (current.status !== 'done' && current.status !== 'failed') throw badStatus(current, 'reopened')
          next.status = 'open'
          next.lease = null
          next.request = {
            ...next.request,
            followUps: [...next.request.followUps, { text: update.text, at: next.updatedAt }].slice(-MAX_FOLLOW_UPS),
          }
          break
      }
      await this.#write(next)
      this.#onChange({ ids: [id], reason: 'update' })
      return next
    })
  }

  /** Deletes an annotation. Removing one that is already gone is not an error, so a retry is safe. */
  async remove(id: unknown): Promise<{ removed: boolean }> {
    if (!isAnnotationId(id)) throw new QueueError('invalid', 'Expected an annotation id like ann_01J…')
    return this.#locked(async () => {
      const file = this.#file(id)
      try {
        await readFile(file)
      } catch (error) {
        if (isNotFound(error)) return { removed: false }
        throw error
      }
      await rm(file, { force: true })
      this.#onChange({ ids: [id], reason: 'remove' })
      return { removed: true }
    })
  }

  /**
   * Gives the oldest open annotation to an agent for LEASE_MS. The CLI's
   * `next` (milestone 7) is built on this. Returns null when nothing is open.
   */
  async claim(by: string): Promise<Annotation | null> {
    const { annotations } = await this.list()
    const oldest = annotations.filter((a) => a.status === 'open').at(-1)
    if (!oldest) return null
    return this.#locked(async () => {
      const current = await this.#read(oldest.id)
      if (!current || current.status !== 'open') return null
      const next = this.#changed(current, { op: 'claim', by: 'agent', opId: null })
      next.status = 'in_progress'
      next.lease = { by: clip(by, 100) || 'agent', until: new Date(this.#now() + LEASE_MS).toISOString() }
      await this.#write(next)
      this.#onChange({ ids: [next.id], reason: 'claim' })
      return next
    })
  }

  /** Closes an annotation as done or failed with the agent's summary or reason. The CLI's done and fail are built on this. */
  async close(
    id: unknown,
    outcome: { status: 'done' | 'failed'; summary: string; filesChanged?: string[]; note?: string | null },
  ): Promise<Annotation> {
    if (!isAnnotationId(id)) throw new QueueError('invalid', 'Expected an annotation id like ann_01J…')
    return this.#locked(async () => {
      const current = await this.#read(id)
      if (!current) throw new QueueError('not-found', `No annotation ${id}`)
      if (current.status === 'draft' || current.status === 'done' || current.status === 'failed') throw badStatus(current, 'closed')
      const next = this.#changed(current, { op: outcome.status === 'done' ? 'done' : 'fail', by: 'agent', opId: null })
      next.status = outcome.status
      next.lease = null
      next.result = {
        summary: clip(outcome.summary, MAX_TEXT),
        filesChanged: (outcome.filesChanged ?? []).slice(0, 200).map((file) => clip(file, 500)),
        note: outcome.note ? clip(outcome.note, MAX_TEXT) : null,
      }
      await this.#write(next)
      this.#onChange({ ids: [id], reason: 'close' })
      return next
    })
  }

  // --- internals ----------------------------------------------------------

  async #checkTarget(target: TargetInput): Promise<Target> {
    let source: TargetSource | null = null
    let sourceError: string | null = null
    if (target.anchor.stamp) {
      try {
        const found = await resolveWithSharedUse(this.#realRoot, target.anchor.stamp)
        source = {
          file: found.file,
          line: found.line,
          column: found.column,
          // A stamp from an ancestor places the nearest element your code renders, not the element itself.
          grade: target.anchor.own ? found.grade : 'likely',
          component: found.component,
          usage: (await verifyOwners(this.#realRoot, target.owners))[0] ?? null,
          sharedUse: found.sharedUse,
          classAttr: {
            kind: found.classAttr.kind,
            staticParts: found.classAttr.staticParts.slice(0, 50),
            dynamic: found.classAttr.dynamic,
          },
        }
      } catch (error) {
        if (!(error instanceof ResolveError)) throw error
        sourceError = error.message
      }
    } else {
      sourceError = 'The element has no source stamp.'
    }
    return {
      selector: target.anchor.selector,
      tag: target.tag,
      text: target.text ? { quoted: target.text } : null,
      source,
      sourceError,
      anchor: target.anchor,
      state: target.state,
      styles: target.styles,
      proposed: target.proposed,
    }
  }

  #leaseLapsed(annotation: Annotation): boolean {
    return annotation.status === 'in_progress' && (!annotation.lease || Date.parse(annotation.lease.until) <= this.#now())
  }

  #changed(current: Annotation, entry: Omit<HistoryEntry, 'at'>): Annotation {
    const at = this.#iso()
    return {
      ...current,
      updatedAt: at,
      rev: current.rev + 1,
      history: [...current.history, { at, ...entry }].slice(-MAX_HISTORY),
    }
  }

  #iso(): string {
    return new Date(this.#now()).toISOString()
  }

  #file(id: string): string {
    return path.join(this.#dir, `${id}.json`)
  }

  async #read(id: string): Promise<Annotation | null> {
    let text: string
    try {
      text = await readFile(this.#file(id), 'utf8')
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
    const value = parseStored(text)
    if (!value || value.id !== id) throw new QueueError('corrupt', `${STATE_DIR}/${QUEUE_DIR}/${id}.json is not a valid annotation`)
    return value
  }

  async #readAll(): Promise<{ annotations: Annotation[]; skipped: number }> {
    let names: string[]
    try {
      names = await readdir(this.#dir)
    } catch (error) {
      if (isNotFound(error)) return { annotations: [], skipped: 0 }
      throw error
    }
    const annotations: Annotation[] = []
    let skipped = 0
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      if (!isAnnotationId(id)) continue
      try {
        const found = await this.#read(id)
        if (found) annotations.push(found)
      } catch {
        // A file someone edited by hand into something unreadable: count it and go on.
        skipped++
      }
    }
    return { annotations, skipped }
  }

  async #write(annotation: Annotation): Promise<void> {
    if (this.#readOnly) throw new Error('This queue store is read-only')
    await mkdir(this.#dir, { recursive: true })
    await writeAtomic(this.#file(annotation.id), `${JSON.stringify(annotation, null, 2)}\n`)
  }

  #locked<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#lock.then(task)
    this.#lock = run.catch(() => {})
    return run
  }
}

// --- input checks -----------------------------------------------------------
// The extension sends these, but most of it was read from the page, which page
// code controls. Everything is type-checked and cut to size here.

interface TargetInput {
  tag: string
  text: string | null
  anchor: Anchor
  /** Owner-stack frames the page reported. Checked against the files before use. */
  owners: OwnerCandidate[]
  state: Target['state']
  styles: TargetStyle[]
  proposed: ProposedChange[]
}

interface AddInput {
  id: string
  status: 'draft' | 'open'
  text: string
  page: Annotation['page']
  targets: TargetInput[]
}

function parseAddInput(raw: unknown): AddInput {
  const value = object(raw, 'params')
  if (!isAnnotationId(value.id)) throw invalid('id must be an annotation id like ann_ followed by a ULID')
  const status = value.status ?? 'open'
  if (status !== 'draft' && status !== 'open') throw invalid('status must be "draft" or "open"')
  const request = object(value.request, 'request')
  const text = typeof request.text === 'string' ? request.text.trim() : ''
  if (!text) throw invalid('request.text must say what should change')
  if (!Array.isArray(value.targets) || value.targets.length === 0) throw invalid('targets must list at least one element')
  if (value.targets.length > MAX_TARGETS) throw invalid(`At most ${MAX_TARGETS} elements per annotation`)
  return {
    id: value.id,
    status,
    text: clip(text, MAX_TEXT),
    page: parsePage(value.page),
    targets: value.targets.map(parseTarget),
  }
}

function parsePage(raw: unknown): Annotation['page'] {
  const value = object(raw, 'page')
  const url = typeof value.url === 'string' ? value.url : ''
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw invalid('page.url must be a URL')
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !['localhost', '127.0.0.1'].includes(parsed.hostname)) {
    throw invalid('page.url must be a page on localhost or 127.0.0.1')
  }
  const route = typeof value.route === 'string' && value.route.startsWith('/') ? clip(value.route, 500) : parsed.pathname
  const viewport = typeof value.viewport === 'object' && value.viewport !== null ? (value.viewport as Record<string, unknown>) : {}
  return {
    url: clip(parsed.href, 2000),
    route,
    viewport: { width: count(viewport.width, 100_000), height: count(viewport.height, 100_000) },
    theme: value.theme === 'light' || value.theme === 'dark' ? value.theme : null,
  }
}

function parseTarget(raw: unknown, index: number): TargetInput {
  const value = object(raw, `targets[${index}]`)
  const tag = typeof value.tag === 'string' ? value.tag.toLowerCase() : ''
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(tag)) throw invalid(`targets[${index}].tag must be an element name`)
  const anchor = object(value.anchor, `targets[${index}].anchor`)
  const stamp = typeof anchor.stamp === 'string' && anchor.stamp.length > 0 && anchor.stamp.length <= 1024 ? anchor.stamp : null
  const state = typeof value.state === 'object' && value.state !== null ? (value.state as Record<string, unknown>) : {}
  const text = typeof value.text === 'string' ? collapse(value.text) : ''
  return {
    tag,
    text: text ? clip(text, 500) : null,
    anchor: {
      stamp,
      own: stamp !== null && anchor.own === true,
      nth: count(anchor.nth, 100_000),
      selector: clip(typeof anchor.selector === 'string' ? anchor.selector : '', 1000),
      fingerprint: clip(typeof anchor.fingerprint === 'string' ? anchor.fingerprint : '', 200),
    },
    owners: parseOwnerCandidates(value.owners),
    state: {
      pseudo: strings(state.pseudo, 10, 40),
      breakpoint: typeof state.breakpoint === 'string' ? clip(state.breakpoint, 40) : null,
      disabled: state.disabled === true,
    },
    styles: list(value.styles, MAX_STYLES).flatMap((entry) => parseStyle(entry)),
    proposed: list(value.proposed, MAX_PROPOSED).flatMap((entry) => parseProposed(entry)),
  }
}

const SOURCE_TYPES = new Set(['tailwind', 'rule', 'inline', 'inherited', 'default'])

function parseStyle(raw: unknown): TargetStyle[] {
  if (typeof raw !== 'object' || raw === null) return []
  const value = raw as Record<string, unknown>
  if (typeof value.prop !== 'string' || typeof value.value !== 'string') return []
  const from = typeof value.from === 'object' && value.from !== null ? (value.from as Record<string, unknown>) : {}
  const type = typeof from.type === 'string' && SOURCE_TYPES.has(from.type) ? (from.type as StyleSource['type']) : 'default'
  return [
    {
      prop: clip(value.prop, 100),
      value: clip(value.value, 500),
      from: {
        type,
        class: optional(from.class, 200),
        variant: optional(from.variant, 100),
        token: optional(from.token, 200),
        selector: optional(from.selector, 500),
        sheet: optional(from.sheet, 500),
      },
    },
  ]
}

function parseProposed(raw: unknown): ProposedChange[] {
  if (typeof raw !== 'object' || raw === null) return []
  const value = raw as Record<string, unknown>
  if (value.kind !== 'class' && value.kind !== 'text') return []
  const before = optional(value.before, 2000)
  const after = optional(value.after, 2000)
  if (before === null && after === null) return []
  return [{ kind: value.kind, before, after }]
}

function parseUpdate(raw: unknown): QueueUpdate {
  const value = object(raw, 'update')
  if (!isOpId(value.opId)) throw invalid('opId must be an operation id like op_ followed by a ULID')
  switch (value.action) {
    case 'open':
      return { opId: value.opId, action: 'open' }
    case 'edit':
    case 'reopen': {
      const text = typeof value.text === 'string' ? value.text.trim() : ''
      if (!text) throw invalid(value.action === 'edit' ? 'text must say what should change' : 'text must say what is still wrong')
      return { opId: value.opId, action: value.action, text: clip(text, MAX_TEXT) }
    }
    default:
      throw invalid('action must be "open", "edit" or "reopen"')
  }
}

/** Reads a stored annotation, checking only what the store itself relies on. */
function parseStored(text: string): Annotation | null {
  if (text.length > MAX_FILE_BYTES) return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const a = value as Partial<Annotation>
  const ok =
    a.schema === ANNOTATION_SCHEMA &&
    isAnnotationId(a.id) &&
    typeof a.status === 'string' &&
    ['draft', 'open', 'in_progress', 'done', 'failed'].includes(a.status) &&
    typeof a.createdAt === 'string' &&
    typeof a.rev === 'number' &&
    Array.isArray(a.history) &&
    Array.isArray(a.targets) &&
    typeof a.request?.text === 'string'
  if (!ok) return null
  // Files written by hand may leave these out.
  return { ...a, request: { ...a.request!, followUps: Array.isArray(a.request!.followUps) ? a.request!.followUps : [] } } as Annotation
}

function badStatus(annotation: Annotation, verb: string): QueueError {
  return new QueueError('bad-status', `This annotation is ${annotation.status.replace('_', ' ')}, so it cannot be ${verb}.`)
}

function invalid(message: string): QueueError {
  return new QueueError('invalid', message)
}

function object(raw: unknown, name: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalid(`${name} must be an object`)
  return raw as Record<string, unknown>
}

function list(raw: unknown, max: number): unknown[] {
  return Array.isArray(raw) ? raw.slice(0, max) : []
}

function strings(raw: unknown, max: number, length: number): string[] {
  return list(raw, max).filter((item): item is string => typeof item === 'string').map((item) => clip(item, length))
}

function optional(raw: unknown, length: number): string | null {
  return typeof raw === 'string' ? clip(raw, length) : null
}

function count(raw: unknown, max: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.min(Math.round(raw), max)) : 0
}

function clip(text: string, length: number): string {
  return text.length > length ? text.slice(0, length) : text
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Branch, short commit and whether tracked files changed. Null outside a git repository. */
export async function readGit(root: string): Promise<Annotation['git']> {
  const run = (args: string[]) =>
    new Promise<string | null>((resolve) => {
      execFile('git', args, { cwd: root, timeout: 2000, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout.trim()))
    })
  const commit = await run(['rev-parse', '--short', 'HEAD'])
  if (commit === null) return null
  const [branch, status] = await Promise.all([run(['rev-parse', '--abbrev-ref', 'HEAD']), run(['status', '--porcelain', '--untracked-files=no'])])
  return { branch: branch && branch !== 'HEAD' ? branch : null, commit, dirty: status === null ? null : status.length > 0 }
}
