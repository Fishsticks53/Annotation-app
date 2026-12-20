// Keeps the side panel's view of the queue, and the changes waiting to reach
// the helper. The helper owns the queue; this is a read-only cache in
// chrome.storage.local so the list still shows while the helper is down, plus
// an outbox for changes made while it could not be reached. The outbox is sent
// in order on reconnect. Each change carries the id that makes a retry a no-op
// on the helper, so a change whose reply was lost can be sent again safely.
// Kept free of chrome.* APIs so tests can run it against a real helper.

import { RpcError, RpcErrorCode } from '../helper-client.ts'
import { summarize } from './payload.ts'
import type { AnnotationSummary, OutboxOp, QueueItem, QueueView, SyncFailure } from './types.ts'

export interface KeyValueStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

/** Calls a helper method. Rejects with RpcError for a refusal and any other Error when the helper is out of reach. */
export type HelperCall = <T>(method: string, params?: unknown) => Promise<T>

interface CachedList {
  items: AnnotationSummary[]
  syncedAt: number | null
  skipped: number
}

const MAX_FAILURES = 5
const MAX_OUTBOX = 200

export class QueueSync {
  readonly #store: KeyValueStore
  readonly #now: () => number
  /** One operation at a time, so two flushes never send the same change at once. */
  #chain: Promise<unknown> = Promise.resolve()

  constructor(store: KeyValueStore, options: { now?: () => number } = {}) {
    this.#store = store
    this.#now = options.now ?? Date.now
  }

  /** The cached list with waiting changes applied, without asking the helper. */
  view(projectId: string): Promise<QueueView> {
    return this.#run(() => this.#view(projectId, false))
  }

  /**
   * Records a change and tries to send it. With no `call` (helper offline) it
   * only waits in the outbox. Resolves with the view and, when the helper
   * refused this change for good, why.
   */
  submit(projectId: string, op: OutboxOp, call: HelperCall | null): Promise<{ view: QueueView; failure: SyncFailure | null; sent: boolean }> {
    return this.#run(async () => {
      const outbox = await this.#outbox(projectId)
      if (outbox.length >= MAX_OUTBOX) throw new Error('Too many changes are waiting for the helper. Start it, then try again.')
      await this.#setOutbox(projectId, [...outbox, op])
      if (!call) return { view: await this.#view(projectId, false), failure: null, sent: false }
      const { failures, offline } = await this.#flush(projectId, call)
      const failure = failures.find((f) => f.id === op.id && f.kind === op.kind) ?? null
      if (failure) {
        // The caller shows this refusal itself, so it is not kept for the panel's list too.
        const kept = ((await this.#store.get(failuresKey(projectId))) as SyncFailure[] | undefined) ?? []
        await this.#store.set(failuresKey(projectId), kept.filter((f) => f !== failure && !(f.id === failure.id && f.at === failure.at && f.kind === failure.kind)))
      }
      const live = offline ? false : await this.#fetch(projectId, call)
      const sent = !failure && !(await this.#outbox(projectId)).some((waiting) => sameOp(waiting, op))
      return { view: await this.#view(projectId, live), failure, sent }
    })
  }

  /** Sends waiting changes in order, then reads the list from the helper. Leaves the cache as it was when the helper is out of reach. */
  sync(projectId: string, call: HelperCall): Promise<QueueView> {
    return this.#run(async () => {
      const { offline } = await this.#flush(projectId, call)
      const live = offline ? false : await this.#fetch(projectId, call)
      return this.#view(projectId, live)
    })
  }

  /** Forgets refusals the panel has shown. */
  dismissFailures(projectId: string): Promise<QueueView> {
    return this.#run(async () => {
      await this.#store.set(failuresKey(projectId), [])
      return this.#view(projectId, false)
    })
  }

  // --- internals ----------------------------------------------------------

  async #flush(projectId: string, call: HelperCall): Promise<{ failures: SyncFailure[]; offline: boolean }> {
    const failures: SyncFailure[] = []
    let outbox = await this.#outbox(projectId)
    while (outbox.length > 0) {
      const op = outbox[0]!
      try {
        await send(op, call)
      } catch (error) {
        if (!isRefusal(error)) return { failures, offline: true }
        failures.push({ id: op.id, kind: op.kind, message: (error as Error).message, at: this.#now() })
      }
      // Sent or refused for good: either way it leaves the outbox.
      outbox = (await this.#outbox(projectId)).filter((waiting) => !sameOp(waiting, op))
      await this.#setOutbox(projectId, outbox)
    }
    if (failures.length > 0) {
      const kept = [...((await this.#store.get(failuresKey(projectId))) as SyncFailure[] | undefined ?? []), ...failures]
      await this.#store.set(failuresKey(projectId), kept.slice(-MAX_FAILURES))
    }
    return { failures, offline: false }
  }

  async #fetch(projectId: string, call: HelperCall): Promise<boolean> {
    try {
      const result = await call<{ annotations: unknown[]; skipped?: number }>('queue.list')
      const items = (Array.isArray(result?.annotations) ? result.annotations : []).map(summarize).filter((a): a is AnnotationSummary => a !== null)
      await this.#store.set(cacheKey(projectId), { items, syncedAt: this.#now(), skipped: Number(result?.skipped) || 0 } satisfies CachedList)
      return true
    } catch {
      return false
    }
  }

  async #view(projectId: string, live: boolean): Promise<QueueView> {
    const cached = ((await this.#store.get(cacheKey(projectId))) as CachedList | undefined) ?? { items: [], syncedAt: null, skipped: 0 }
    const outbox = await this.#outbox(projectId)
    const failures = ((await this.#store.get(failuresKey(projectId))) as SyncFailure[] | undefined) ?? []
    return {
      projectId,
      items: applyOutbox(cached.items, outbox, new Date(this.#now()).toISOString()),
      live,
      syncedAt: cached.syncedAt,
      pending: outbox.length,
      failures,
      skipped: cached.skipped,
    }
  }

  async #outbox(projectId: string): Promise<OutboxOp[]> {
    const stored = await this.#store.get(outboxKey(projectId))
    return Array.isArray(stored) ? (stored as OutboxOp[]) : []
  }

  #setOutbox(projectId: string, outbox: OutboxOp[]): Promise<void> {
    return this.#store.set(outboxKey(projectId), outbox)
  }

  #run<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(task)
    this.#chain = run.catch(() => {})
    return run
  }
}

function send(op: OutboxOp, call: HelperCall): Promise<unknown> {
  switch (op.kind) {
    case 'add':
      return call('queue.add', op.params)
    case 'update':
      return call('queue.update', { id: op.id, update: op.update })
    case 'remove':
      return call('queue.remove', { id: op.id })
  }
}

/** A refusal is the helper saying no to this change; anything else means it could not be reached. */
function isRefusal(error: unknown): boolean {
  return error instanceof RpcError && error.code === RpcErrorCode.QueueFailed
}

function sameOp(a: OutboxOp, b: OutboxOp): boolean {
  if (a.kind !== b.kind || a.id !== b.id) return false
  return a.kind === 'update' && b.kind === 'update' ? a.update.opId === b.update.opId : a.at === b.at
}

/** Shows waiting changes on top of the cached list, so the panel reflects them before the helper confirms. */
export function applyOutbox(items: readonly AnnotationSummary[], outbox: readonly OutboxOp[], now: string): QueueItem[] {
  const byId = new Map<string, QueueItem>(items.map((annotation) => [annotation.id, { annotation, pending: null }]))
  const order = items.map((a) => a.id)
  for (const op of outbox) {
    const current = byId.get(op.id)
    if (op.kind === 'add') {
      if (current) continue // already on the helper; the add is a retry
      const target = op.params.targets[0]
      byId.set(op.id, {
        pending: 'add',
        annotation: {
          id: op.id,
          status: op.params.status,
          createdAt: now,
          updatedAt: now,
          rev: 0,
          page: { url: op.params.page.url, route: op.params.page.route },
          request: { text: op.params.request.text, followUps: [] },
          targets: target ? [{ tag: target.tag, text: target.text, source: null, anchor: target.anchor }] : [],
          lease: null,
          result: null,
        },
      })
      order.unshift(op.id)
    } else if (op.kind === 'remove') {
      byId.delete(op.id)
    } else if (current) {
      const annotation = { ...current.annotation, request: { ...current.annotation.request } }
      if (op.update.action === 'edit') annotation.request.text = op.update.text
      else {
        annotation.status = 'open'
        annotation.request.followUps = [...annotation.request.followUps, { text: op.update.text, at: now }]
      }
      byId.set(op.id, { annotation, pending: current.pending ?? 'update' })
    }
  }
  return order.filter((id, index) => byId.has(id) && order.indexOf(id) === index).map((id) => byId.get(id)!)
}

function cacheKey(projectId: string): string {
  return `queue:${projectId}`
}

function outboxKey(projectId: string): string {
  return `outbox:${projectId}`
}

function failuresKey(projectId: string): string {
  return `queueFailures:${projectId}`
}
