// MV3 service worker. It owns the connection to the local helper and holds the
// pairing token. Chrome may stop it when idle, so nothing here lives only in
// memory: the pairing is in chrome.storage.local, and the WebSocket is opened
// again on demand after a wake. The helper treats a dropped socket as normal.

import {
  CLOSE_UNPAIRED,
  HelperConnection,
  RpcError,
  RpcErrorCode,
  discoverHelpers,
  type EditResult,
  type ResolvedLocation,
  type TokenLookup,
  type UndoResult,
  type UsageSite,
  type UsageTarget,
} from './helper-client.ts'
import { sanitizeExpectation, sanitizeVerifyResult } from './edit/verify-sanitize.ts'
import { StateForcer } from './force/cdp.ts'
import {
  FORCE_OFF,
  MAX_FORCED,
  attachErrorMessage,
  detachMessage,
  isForceableState,
  isToken,
  newToken,
  sanitizeForceState,
  toggleState,
  type ForcedElement,
} from './force/states.ts'
import type { VerifyExpectation } from './edit/verify.ts'
import { gradeFor } from './content/layers.ts'
import type { OwnerCandidate } from './content/owners.ts'
import {
  EMPTY_TAB_STATE,
  PANEL_PORT,
  type ConnectionStatus,
  type ContentCommand,
  type ContentMessage,
  type EditOutcome,
  type LastEdit,
  type PageState,
  type PanelRequestMessage,
  type PickedElement,
  type QueueOutcome,
  type Selection,
  type TabState,
  type WorkerMessage,
} from './messages.ts'
import { isInspectableUrl, sanitizeOwners, sanitizePageState, sanitizePicked } from './picked.ts'
import type { Anchor, AnchorState } from './queue/anchors.ts'
import { ANNOTATION_ID, newAnnotationId, newOpId } from './queue/ids.ts'
import { buildAddParams, sanitizeDescribed } from './queue/payload.ts'
import { routeOf, samePage } from './queue/route.ts'
import { QueueSync, type HelperCall } from './queue/sync.ts'
import type { OutboxOp, ProposedChange, QueueView } from './queue/types.ts'
import { sheetLabel, type StyleReport } from './styles/report.ts'
import { sanitizeStyleReport } from './styles/sanitize.ts'

interface StoredPairing {
  port: number
  projectId: string
  projectName: string
  token: string
}

const PAIRING_KEY = 'pairing'
/** Messages every 20 seconds keep an open WebSocket from being cut off while the panel is open. */
const KEEPALIVE_MS = 20_000

let connection: HelperConnection | null = null
let connecting: Promise<HelperConnection> | null = null
let status: ConnectionStatus = { kind: 'checking' }
const panels = new Set<chrome.runtime.Port>()
let keepalive: ReturnType<typeof setInterval> | null = null

chrome.runtime.onInstalled.addListener(() => {
  // Clicking the toolbar icon opens the side panel.
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((error: unknown) => {
    console.error('[annotate] could not set side panel behavior', error)
  })
})

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PANEL_PORT || port.sender?.id !== chrome.runtime.id) return
  panels.add(port)
  post(port, { type: 'status', status })
  void currentQueueView().then((view) => post(port, { type: 'queue', view }))
  port.onMessage.addListener((message: PanelRequestMessage) => void handle(port, message))
  port.onDisconnect.addListener(() => {
    panels.delete(port)
    if (panels.size === 0) stopKeepalive()
  })
  startKeepalive()
  void refresh()
})

async function handle(port: chrome.runtime.Port, message: PanelRequestMessage): Promise<void> {
  const reply = (body: { ok: true; result?: unknown } | { ok: false; error: string }) =>
    post(port, { type: 'reply', requestId: message.requestId, ...body })
  try {
    switch (message.type) {
      case 'refresh':
        await refresh()
        return reply({ ok: true })
      case 'pair':
        await pair(message.port, message.code)
        return reply({ ok: true })
      case 'unpair':
        await unpair()
        return reply({ ok: true })
      case 'get-tab':
        return reply({ ok: true, result: await readTab(message.tabId) })
      case 'inspect':
        await commandTab(message.tabId, { type: 'set-inspect', on: message.on })
        return reply({ ok: true })
      case 'freeze':
        await commandTab(message.tabId, { type: 'set-freeze', on: message.on })
        return reply({ ok: true })
      case 'clear':
        await commandTab(message.tabId, { type: 'clear-selection' }).catch(() => {})
        await writeTab(message.tabId, { ...(await readTab(message.tabId)), selection: null })
        return reply({ ok: true })
      case 'retry': {
        const selection = (await readTab(message.tabId)).selection
        if (selection) {
          await resolveSelection(message.tabId, selection.element, selection.pickedAt, {
            styles: selection.styles,
            stylesError: selection.stylesError,
            lastEdit: selection.lastEdit,
          })
          // Check the usage site again too, in case the helper was down the first time.
          if (selection.owners) await resolveUsage(message.tabId, selection.element.pickId, selection.owners)
        }
        return reply({ ok: true })
      }
      case 'refresh-styles':
        // The content script answers with a "styles" message.
        await commandTab(message.tabId, { type: 'read-styles' })
        return reply({ ok: true })
      case 'apply-edit':
        return reply({ ok: true, result: await applyEdit(message.tabId, message.change, message.target ?? null, message.expect ?? null) })
      case 'apply-token-edit':
        return reply({ ok: true, result: await applyTokenEdit(message.tabId, message.file, message.changes, message.expect ?? null) })
      case 'usage-target':
        return reply({ ok: true, result: await usageTargetFor(message.tabId) })
      case 'theme-lookup':
        return reply({ ok: true, result: await themeLookup(message.names) })
      case 'undo':
        return reply({ ok: true, result: await undoEdit(message.tabId) })
      case 'preview':
        await commandTab(
          message.tabId,
          message.preview ? { type: 'preview', preview: message.preview } : { type: 'end-preview', restore: true },
        )
        return reply({ ok: true })
      case 'queue-add':
        return reply({ ok: true, result: await addAnnotation(message.tabId, message.text, message.proposed) })
      case 'queue-reopen':
        return reply({ ok: true, result: await changeAnnotation(message.id, 'reopen', message.text) })
      case 'queue-remove':
        return reply({ ok: true, result: await changeAnnotation(message.id, 'remove', '') })
      case 'queue-show':
        await showAnnotation(message.tabId, message.id)
        return reply({ ok: true })
      case 'queue-track':
        await trackTab(message.tabId)
        return reply({ ok: true })
      case 'queue-sync':
        await refreshQueue()
        return reply({ ok: true })
      case 'queue-dismiss': {
        const pairing = await readPairing()
        if (pairing) broadcastQueue(await queueSync.dismissFailures(pairing.projectId))
        return reply({ ok: true })
      }
      case 'force-start':
        await serialForce(() => startForce(message.tabId))
        return reply({ ok: true })
      case 'force-stop':
        await serialForce(() => stopForce(message.tabId, null))
        return reply({ ok: true })
      case 'force-state':
        await serialForce(() => forceState(message.tabId, message.state, message.on))
        return reply({ ok: true })
      case 'force-clear':
        await serialForce(() => clearForced(message.tabId, message.token))
        return reply({ ok: true })
    }
  } catch (error) {
    reply({ ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

/** Works out the current status: connects when paired, lists helpers when not. */
async function refresh(): Promise<void> {
  const pairing = await readPairing()
  if (!pairing) {
    setStatus({ kind: 'unpaired', helpers: await discoverHelpers() })
    broadcastQueue(null)
    return
  }
  try {
    const live = await ensureConnection()
    setStatus({ kind: 'connected', projectName: pairing.projectName, port: live.port })
  } catch (error) {
    if (!(await readPairing())) return // forgotten while connecting; status already set
    setStatus({
      kind: 'offline',
      projectName: pairing.projectName,
      message: error instanceof Error ? error.message : String(error),
    })
  }
  // Connected: send waiting changes and read the list. Offline: show the cached list.
  await refreshQueue()
}

async function pair(port: number, code: string): Promise<void> {
  closeConnection()
  const live = await HelperConnection.open(port)
  try {
    const result = await live.call<{ token: string; projectId: string; projectName: string }>('pair', { code })
    await chrome.storage.local.set({
      [PAIRING_KEY]: { port, projectId: result.projectId, projectName: result.projectName, token: result.token } satisfies StoredPairing,
    })
    adopt(live)
    setStatus({ kind: 'connected', projectName: result.projectName, port })
  } catch (error) {
    live.close()
    throw error
  }
  await refreshQueue()
}

/** Revokes the pairing on the helper too when it is reachable, then forgets the token. */
async function unpair(): Promise<void> {
  try {
    const live = await ensureConnection()
    await live.call('unpair')
  } catch {
    // Helper offline or token already refused: forgetting locally is still right.
  }
  await forget()
}

async function forget(): Promise<void> {
  await chrome.storage.local.remove(PAIRING_KEY)
  closeConnection()
  setStatus({ kind: 'unpaired', helpers: await discoverHelpers() })
  broadcastQueue(null)
}

/**
 * Returns an authenticated connection, opening one if needed. The helper may
 * have restarted on another port, so a miss on the stored port looks for the
 * same project on the others.
 */
async function ensureConnection(): Promise<HelperConnection> {
  if (connection?.isOpen) return connection
  connecting ??= (async () => {
    const pairing = await readPairing()
    if (!pairing) throw new Error('Not paired with a helper yet')
    const helpers = await discoverHelpers()
    const match =
      helpers.find((h) => h.port === pairing.port && h.projectId === pairing.projectId) ??
      helpers.find((h) => h.projectId === pairing.projectId)
    if (!match) throw new Error(`No helper is running for ${pairing.projectName}. Run "annotate dev" in the project.`)

    const live = await HelperConnection.open(match.port)
    try {
      await live.call('hello', { token: pairing.token })
    } catch (error) {
      live.close()
      if (error instanceof RpcError && error.code === RpcErrorCode.Unauthorized) {
        await forget()
        throw new Error('The helper no longer accepts this browser. Pair again with a new code.')
      }
      throw error
    }
    if (match.port !== pairing.port) await chrome.storage.local.set({ [PAIRING_KEY]: { ...pairing, port: match.port } })
    adopt(live)
    return live
  })().finally(() => {
    connecting = null
  })
  return connecting
}

function adopt(live: HelperConnection): void {
  connection = live
  // An agent, the CLI or another window changed the queue: read it again.
  live.onNotification((method) => {
    if (method === 'queueChanged' && connection === live) scheduleQueueRefresh()
  })
  live.onClose((code) => {
    if (connection !== live) return
    connection = null
    if (code === CLOSE_UNPAIRED) {
      void forget()
    } else if (panels.size > 0) {
      void refresh()
    }
  })
}

function closeConnection(): void {
  const old = connection
  connection = null
  old?.close()
}

// --- picker: content scripts, commands and per-tab state -------------------

// Messages from content scripts. Only this extension's own content scripts can
// send them, but what they carry was read from the page, so it is checked.
chrome.runtime.onMessage.addListener((raw: ContentMessage, sender) => {
  const tabId = sender.tab?.id
  if (sender.id !== chrome.runtime.id || tabId === undefined || sender.frameId !== 0) return
  if (!isInspectableUrl(sender.url ?? sender.tab?.url)) return
  void onContentMessage(tabId, raw).catch((error: unknown) => console.error('[annotate] content message failed', error))
})

async function onContentMessage(tabId: number, raw: ContentMessage): Promise<void> {
  switch (raw?.type) {
    case 'page-ready':
      // A new page in the tab: the old selection pointed at elements that are gone.
      // The debugger stays attached across a reload, but the forced elements are gone too.
      earlyOwners.delete(tabId)
      forcer.forget(tabId)
      await writeTab(tabId, { ...EMPTY_TAB_STATE, force: { ...(await readTab(tabId)).force, elements: [] } })
      await trackTab(tabId)
      return
    case 'page-state': {
      const page = sanitizePageState(raw.state)
      if (page) await writeTab(tabId, { ...(await readTab(tabId)), page })
      return
    }
    case 'picked': {
      const element = sanitizePicked(raw.element)
      if (element) await resolveSelection(tabId, element, Date.now(), { ...(await checkedStyles(raw.styles, raw.stylesError)), lastEdit: null })
      // The owner stack can arrive before the pick is stored; it waits here until then.
      const early = earlyOwners.get(tabId)
      earlyOwners.delete(tabId)
      if (element && early?.pickId === element.pickId) await resolveUsage(tabId, element.pickId, early.owners)
      if (element) await serialForce(() => adoptForced(tabId, element.pickId)).catch(() => {})
      return
    }
    case 'owners': {
      if (typeof raw.pickId !== 'number') return
      const owners = sanitizeOwners(raw.owners)
      const current = await readTab(tabId)
      if (current.selection?.element.pickId === raw.pickId) await resolveUsage(tabId, raw.pickId, owners)
      else earlyOwners.set(tabId, { pickId: raw.pickId, owners })
      return
    }
    case 'anchors': {
      const results = sanitizeAnchors(raw.results)
      const current = await readTab(tabId)
      if (JSON.stringify(results) !== JSON.stringify(current.anchors)) await writeTab(tabId, { ...current, anchors: results })
      return
    }
    case 'force-moved':
      await serialForce(() => reapplyForced(tabId))
      return
    case 'styles': {
      const update = await checkedStyles(raw.styles, raw.stylesError)
      const current = await readTab(tabId)
      // Only for the element still selected: a late answer for an older pick is dropped.
      if (!current.selection || current.selection.element.pickId !== raw.pickId) return
      await writeTab(tabId, { ...current, selection: { ...current.selection, ...update } })
      return
    }
  }
}

// Keyboard shortcuts from the manifest's "commands" (changeable at chrome://extensions/shortcuts).
chrome.commands.onCommand.addListener((command, tab) => {
  if (tab?.id === undefined) return
  const message: ContentCommand | null =
    command === 'toggle-inspect' ? { type: 'toggle-inspect' } : command === 'toggle-freeze' ? { type: 'toggle-freeze' } : null
  if (!message) return
  commandTab(tab.id, message).catch((error: unknown) => {
    console.warn('[annotate]', error instanceof Error ? error.message : error)
  })
})

// A single-page app changing its route keeps the same document, so the content
// script does not start again; Chrome still reports the new URL here.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url !== undefined && isInspectableUrl(change.url)) void trackTab(tabId, change.url).catch(() => {})
})

chrome.tabs.onRemoved.addListener((tabId) => {
  forcer.forget(tabId)
  tabStates.delete(tabId)
  earlyOwners.delete(tabId)
  void chrome.storage.session.remove(tabKey(tabId))
})

/**
 * Looks up the picked element's stamp on the helper and stores the result.
 * `pickedAt` tells a late answer for an older pick apart from the current one.
 */
async function resolveSelection(
  tabId: number,
  element: PickedElement,
  pickedAt: number,
  kept: Pick<Selection, 'styles' | 'stylesError' | 'lastEdit'>,
): Promise<void> {
  const previous = (await readTab(tabId)).selection
  const same = previous?.pickedAt === pickedAt
  const base: Selection = {
    element,
    pickedAt,
    location: null,
    error: null,
    resolving: false,
    owners: same ? previous.owners : null,
    usage: same ? previous.usage : null,
    ...kept,
  }
  if (!element.stamp) {
    await writeTab(tabId, {
      ...(await readTab(tabId)),
      selection: { ...base, error: 'This element has no source location. It was not rendered from a stamped .tsx or .jsx file.' },
    })
    return
  }
  await writeTab(tabId, { ...(await readTab(tabId)), selection: { ...base, resolving: true } })

  let update: Partial<Selection>
  try {
    const live = await ensureConnection()
    const found = await live.call<ResolvedLocation>('resolve', { stamp: element.stamp })
    update = { location: { ...found, grade: gradeFor(element.ownStamp, found.grade) } }
  } catch (error) {
    update = { error: error instanceof Error ? error.message : String(error) }
  }

  const current = await readTab(tabId)
  if (current.selection?.pickedAt !== pickedAt) return // a newer pick replaced this one
  await writeTab(tabId, { ...current, selection: { ...current.selection, ...update, resolving: false } })
}

/** Owner stacks that arrived before their pick was stored, by tab. */
const earlyOwners = new Map<number, { pickId: number; owners: OwnerCandidate[] }>()

/**
 * Asks the helper which of the page's owner frames point at a component
 * element in the project. The first one it keeps is the usage site the panel
 * shows next to the definition site. Display only: never used to pick the
 * file manual mode writes.
 */
async function resolveUsage(tabId: number, pickId: number, owners: OwnerCandidate[]): Promise<void> {
  const store = async (update: Partial<Selection>) => {
    const current = await readTab(tabId)
    if (current.selection?.element.pickId !== pickId) return
    await writeTab(tabId, { ...current, selection: { ...current.selection, ...update } })
  }
  if (owners.length === 0) {
    await store({ owners, usage: { chain: [], error: null } })
    return
  }
  await store({ owners })
  let usage: Selection['usage']
  try {
    const live = await ensureConnection()
    const answer = await live.call<{ chain: UsageSite[] }>('usage', { owners })
    usage = { chain: Array.isArray(answer?.chain) ? answer.chain.slice(0, 8) : [], error: null }
  } catch (error) {
    usage = { chain: [], error: error instanceof Error ? error.message : String(error) }
  }
  await store({ usage })
}

// --- annotation queue -----------------------------------------------------

const queueSync = new QueueSync({
  get: async (key) => (await chrome.storage.local.get(key))[key],
  set: (key, value) => chrome.storage.local.set({ [key]: value }),
})
let queueTimer: ReturnType<typeof setTimeout> | null = null

function queueCall(live: HelperConnection): HelperCall {
  return (method, params) => live.call(method, params, 10_000)
}

/** The paired project's queue as last known, without asking the helper. */
async function currentQueueView(): Promise<QueueView | null> {
  const pairing = await readPairing()
  return pairing ? queueSync.view(pairing.projectId) : null
}

/**
 * Sends waiting changes and reads the queue when the helper is connected; uses
 * the cached copy when it is not. Then looks for the annotations again in the
 * tabs the panel has shown.
 */
async function refreshQueue(): Promise<void> {
  const pairing = await readPairing()
  if (!pairing) return broadcastQueue(null)
  const live = connection?.isOpen ? connection : null
  const view = live ? await queueSync.sync(pairing.projectId, queueCall(live)) : await queueSync.view(pairing.projectId)
  broadcastQueue(view)
  await Promise.all([...tabStates.keys()].map((tabId) => trackTab(tabId).catch(() => {})))
}

function scheduleQueueRefresh(): void {
  if (queueTimer) clearTimeout(queueTimer)
  queueTimer = setTimeout(() => {
    queueTimer = null
    void refreshQueue().catch((error: unknown) => console.warn('[annotate] queue refresh failed', error))
  }, 100)
}

function broadcastQueue(view: QueueView | null): void {
  for (const panel of panels) post(panel, { type: 'queue', view })
}

/**
 * Adds the selected element to the queue. The id is made here, before the
 * first send, so if the reply is lost the change waits in the outbox and is
 * sent again with the same id, which the helper treats as the same annotation.
 */
async function addAnnotation(tabId: number, text: unknown, proposed: unknown): Promise<QueueOutcome> {
  const pairing = await readPairing()
  if (!pairing) return { ok: false, message: 'Pair with the helper first.' }
  const request = typeof text === 'string' ? text.trim() : ''
  if (!request) return { ok: false, message: 'Say what should change.' }
  if (request.length > 4000) return { ok: false, message: 'Keep the request under 4,000 characters.' }
  const selection = (await readTab(tabId)).selection
  if (!selection) return { ok: false, message: 'Pick an element first.' }

  const described = sanitizeDescribed(await askTab(tabId, { type: 'describe' }).catch(() => null))
  if (!described || described.pickId !== selection.element.pickId || !isInspectableUrl(described.url)) {
    return { ok: false, message: 'The selected element is no longer on the page. Pick it again.' }
  }
  const id = newAnnotationId()
  const params = buildAddParams({
    id,
    text: request,
    route: routeOf(described.url) ?? '/',
    described,
    styles: selection.styles,
    proposed: sanitizeProposed(proposed),
    owners: selection.owners ?? [],
  })
  const outcome = await submit(pairing.projectId, { kind: 'add', id, params, at: Date.now() })
  void trackTab(tabId).catch(() => {})
  return outcome
}

/** Reopens (with a follow-up) or removes an annotation. Works offline too: the change waits for the helper. */
async function changeAnnotation(id: unknown, action: 'reopen' | 'remove', text: unknown): Promise<QueueOutcome> {
  const pairing = await readPairing()
  if (!pairing) return { ok: false, message: 'Pair with the helper first.' }
  if (typeof id !== 'string' || !ANNOTATION_ID.test(id)) return { ok: false, message: 'Unknown annotation.' }
  if (action === 'remove') return submit(pairing.projectId, { kind: 'remove', id, at: Date.now() })
  const followUp = typeof text === 'string' ? text.trim() : ''
  if (!followUp) return { ok: false, message: 'Say what is still wrong.' }
  return submit(pairing.projectId, { kind: 'update', id, update: { opId: newOpId(), action, text: followUp.slice(0, 4000) }, at: Date.now() })
}

async function submit(projectId: string, op: OutboxOp): Promise<QueueOutcome> {
  const live = await ensureConnection().catch(() => null)
  const { view, failure, sent } = await queueSync.submit(projectId, op, live ? queueCall(live) : null)
  broadcastQueue(view)
  return failure ? { ok: false, message: failure.message } : { ok: true, id: op.id, sent }
}

/**
 * Tells the tab's content script which annotations belong to its page, so it
 * can look for them now and whenever the page changes. Pages from another app
 * or route are left out, so a "Save" button on one page is not taken for the
 * one an annotation on another page was made on.
 */
async function trackTab(tabId: number, knownUrl?: string): Promise<void> {
  const url = knownUrl ?? (await chrome.tabs.get(tabId).catch(() => null))?.url
  if (!isInspectableUrl(url)) return
  const route = routeOf(url)
  const view = await currentQueueView()
  const annotations = (view?.items ?? []).flatMap(({ annotation }) => {
    const anchor = annotation.targets[0]?.anchor
    return anchor && samePage(annotation.page.url, url) ? [{ id: annotation.id, anchor }] : []
  })
  const ids = new Set(annotations.map((a) => a.id))
  const current = await readTab(tabId)
  const anchors = Object.fromEntries(Object.entries(current.anchors).filter(([id]) => ids.has(id)))
  if (current.route !== route || Object.keys(anchors).length !== Object.keys(current.anchors).length) {
    await writeTab(tabId, { ...current, route, anchors })
  }
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'track', annotations } satisfies ContentCommand, { frameId: 0 })
  } catch {
    // No content script in the tab yet; it asks for this list when it starts.
  }
}

async function showAnnotation(tabId: number, id: string): Promise<void> {
  const view = await currentQueueView()
  const anchor: Anchor | undefined = view?.items.find((item) => item.annotation.id === id)?.annotation.targets[0]?.anchor
  if (!anchor) throw new Error('That annotation is not in the queue any more.')
  await commandTab(tabId, { type: 'show-annotation', anchor })
}

const ANCHOR_STATES = new Set<AnchorState>(['found', 'moved', 'lost'])

function sanitizeAnchors(raw: unknown): Record<string, AnchorState> {
  if (typeof raw !== 'object' || raw === null) return {}
  const out: Record<string, AnchorState> = {}
  for (const [id, state] of Object.entries(raw).slice(0, 500)) {
    if (ANNOTATION_ID.test(id) && ANCHOR_STATES.has(state as AnchorState)) out[id] = state as AnchorState
  }
  return out
}

function sanitizeProposed(raw: unknown): ProposedChange[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 50).flatMap((item): ProposedChange[] => {
    if (typeof item !== 'object' || item === null) return []
    const value = item as Record<string, unknown>
    if (value.kind !== 'class' && value.kind !== 'text') return []
    const text = (v: unknown) => (typeof v === 'string' ? v.slice(0, 2000) : null)
    return [{ kind: value.kind, before: text(value.before), after: text(value.after) }]
  })
}

/** Sends a message to the tab's content script and returns its answer as is. Does not inject the script. */
async function askTab(tabId: number, message: ContentCommand): Promise<unknown> {
  const tab = await chrome.tabs.get(tabId)
  if (!isInspectableUrl(tab.url)) throw new Error('Annotate works on pages served from localhost or 127.0.0.1.')
  return chrome.tabs.sendMessage(tabId, message, { frameId: 0 })
}

// --- manual edits ---------------------------------------------------------

/**
 * Saves a drafted change to the selected element's source through the
 * helper, which checks it again against the file on disk. A refusal comes
 * back as an outcome with the helper's reason, so the panel can show it.
 */
async function applyEdit(tabId: number, change: unknown, rawTarget: unknown, rawExpect: unknown): Promise<EditOutcome> {
  const selection = (await readTab(tabId)).selection
  const location = selection?.location
  if (!selection || !location) return refused('no-selection', 'Pick an element first.')
  if (!selection.element.ownStamp || location.grade !== 'exact' || !selection.element.stamp) {
    return refused('not-exact', 'This element has no source stamp of its own, so it cannot be edited by hand. Its nearest stamped ancestor is a different element.')
  }
  const target = sanitizeTarget(rawTarget)
  if (rawTarget && !target) return refused('invalid-edit', 'The usage site to write to was not understood. Pick the element again.')
  let result: EditResult
  try {
    const live = await ensureConnection()
    result = await live.call<EditResult>(
      'applyEdit',
      { stamp: selection.element.stamp, fileHash: location.fileHash, tag: location.tag, change, ...(target ? { target } : {}) },
      10_000,
    )
  } catch (error) {
    return failure(error)
  }
  return afterSave(tabId, selection.pickedAt, result, target ? 'usage' : 'definition', sanitizeExpectation(rawExpect))
}

/** Changes theme token values in one of the project's stylesheets (the token scope). */
async function applyTokenEdit(tabId: number, file: unknown, changes: unknown, rawExpect: unknown): Promise<EditOutcome> {
  const selection = (await readTab(tabId)).selection
  if (!selection?.location) return refused('no-selection', 'Pick an element first.')
  let result: EditResult
  try {
    const live = await ensureConnection()
    result = await live.call<EditResult>('applyTokenEdit', { file, changes }, 10_000)
  } catch (error) {
    return failure(error)
  }
  return afterSave(tabId, selection.pickedAt, result, 'token', sanitizeExpectation(rawExpect))
}

/**
 * After a write: put the page back from the preview, so the check below sees
 * the hot reload's real result rather than the draft; resolve the element
 * again; then read the page until it shows what was asked for, or time runs
 * out, and keep what the check found with the edit.
 */
async function afterSave(
  tabId: number,
  pickedAt: number,
  result: EditResult,
  scope: NonNullable<LastEdit['scope']>,
  expect: VerifyExpectation | null,
): Promise<EditOutcome> {
  await commandTab(tabId, { type: 'end-preview', restore: true }).catch(() => {})
  const edit: LastEdit = {
    id: result.historyId,
    kind: 'saved',
    file: result.file,
    line: result.line,
    before: result.before,
    after: result.after,
    ms: result.ms,
    scope,
    checking: expect !== null,
    verify: null,
  }
  await refreshAfterEdit(tabId, pickedAt, edit)
  if (expect) void verifyAfterSave(tabId, pickedAt, edit.id, expect)
  return { ok: true, edit }
}

async function verifyAfterSave(tabId: number, pickedAt: number, editId: string, expect: VerifyExpectation): Promise<void> {
  let verify: LastEdit['verify']
  try {
    verify = sanitizeVerifyResult(await askTab(tabId, { type: 'verify-edit', expect }))
  } catch (error) {
    verify = null
    console.warn('[annotate] could not check the edit on the page', error)
  }
  const current = await readTab(tabId)
  const selection = current.selection
  if (!selection || selection.pickedAt !== pickedAt || selection.lastEdit?.id !== editId) return
  const lastEdit: LastEdit = {
    ...selection.lastEdit,
    checking: false,
    verify: verify ?? { status: 'timeout', checks: [], summary: 'The page could not be read to check the edit. Reload it to look.' },
  }
  await writeTab(tabId, { ...current, selection: { ...selection, lastEdit } })
}

/**
 * Reads the selected element's usage site for writing (the "this use" scope):
 * the first site of the checked owner chain, checked again by the helper
 * against the stamped element's component.
 */
async function usageTargetFor(tabId: number): Promise<{ target: UsageTarget | null; error: string | null }> {
  const selection = (await readTab(tabId)).selection
  const site = selection?.usage?.chain[0]
  if (!selection?.element.stamp || !selection.location) return { target: null, error: 'Pick an element first.' }
  if (!site) return { target: null, error: null }
  try {
    const live = await ensureConnection()
    const target = await live.call<UsageTarget>('usageTarget', {
      stamp: selection.element.stamp,
      site: { file: site.file, line: site.line, column: site.column },
    })
    return { target, error: null }
  } catch (error) {
    return { target: null, error: error instanceof Error ? error.message : String(error) }
  }
}

async function themeLookup(names: unknown): Promise<TokenLookup[]> {
  const list = Array.isArray(names) ? names.filter((n): n is string => typeof n === 'string' && /^--[A-Za-z0-9_-]{1,100}$/.test(n)).slice(0, 100) : []
  if (list.length === 0) return []
  const live = await ensureConnection()
  const answer = await live.call<{ tokens: TokenLookup[] }>('theme.lookup', { names: list })
  return Array.isArray(answer?.tokens) ? answer.tokens : []
}

function sanitizeTarget(raw: unknown): { file: string; line: number; column: number; fileHash: string } | null {
  if (typeof raw !== 'object' || raw === null) return null
  const t = raw as Record<string, unknown>
  const position = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= 9_999_999
  if (typeof t.file !== 'string' || t.file.length > 1024 || !position(t.line) || !position(t.column)) return null
  if (typeof t.fileHash !== 'string' || !/^[0-9a-f]{64}$/.test(t.fileHash)) return null
  return { file: t.file, line: t.line, column: t.column, fileHash: t.fileHash }
}

/** Undoes the newest edit the helper wrote, in whichever file it was. */
async function undoEdit(tabId: number): Promise<EditOutcome> {
  let result: UndoResult
  try {
    const live = await ensureConnection()
    result = await live.call<UndoResult>('undo', undefined, 10_000)
  } catch (error) {
    return failure(error)
  }
  await commandTab(tabId, { type: 'end-preview', restore: true }).catch(() => {})
  const edit: LastEdit = {
    id: result.undid ? `undo:${result.undid}` : `undo:${Date.now()}`,
    kind: 'undone',
    file: result.file,
    line: result.line,
    before: result.before,
    after: result.after,
    ms: null,
    scope: null,
    checking: false,
    verify: null,
  }
  const selection = (await readTab(tabId)).selection
  if (selection) await refreshAfterEdit(tabId, selection.pickedAt, edit)
  return { ok: true, edit }
}

/**
 * Resolves the selected element again, so the panel shows the className as it
 * is now in the file. The old location stays on screen until the answer comes.
 */
async function refreshAfterEdit(tabId: number, pickedAt: number, edit: LastEdit): Promise<void> {
  const selection = (await readTab(tabId)).selection
  if (!selection || selection.pickedAt !== pickedAt || !selection.element.stamp) return
  let update: Partial<Selection> = { lastEdit: edit }
  try {
    const live = await ensureConnection()
    const found = await live.call<ResolvedLocation>('resolve', { stamp: selection.element.stamp })
    update = { ...update, location: { ...found, grade: gradeFor(selection.element.ownStamp, found.grade) }, error: null }
  } catch (error) {
    update = { ...update, location: null, error: error instanceof Error ? error.message : String(error) }
  }
  const current = await readTab(tabId)
  if (current.selection?.pickedAt !== pickedAt) return
  await writeTab(tabId, { ...current, selection: { ...current.selection, ...update } })
}

function refused(reason: string, message: string): EditOutcome {
  return { ok: false, reason, message }
}

function failure(error: unknown): EditOutcome {
  if (error instanceof RpcError) return refused(error.reason ?? 'error', error.message)
  return refused('error', error instanceof Error ? error.message : String(error))
}

/**
 * Checks a style report from the page and names its stylesheets. The page gives
 * them as Vite dev ids, which are absolute paths; the helper turns those inside
 * the project into project-relative ones. Absolute paths are not kept.
 */
async function checkedStyles(rawStyles: unknown, rawError: unknown): Promise<Pick<Selection, 'styles' | 'stylesError'>> {
  const stylesError = typeof rawError === 'string' ? rawError.slice(0, 500) : null
  const styles = sanitizeStyleReport(rawStyles)
  if (!styles) return { styles: null, stylesError: stylesError ?? (rawStyles ? 'The page sent styles that could not be read.' : null) }
  return { styles: await nameSheets(styles), stylesError }
}

async function nameSheets(styles: StyleReport): Promise<StyleReport> {
  const ids = [...new Set(styles.sheets.map((sheet) => sheet.id).filter((id): id is string => id !== null))]
  let relative: Array<string | null> = []
  const live = ids.length > 0 ? await ensureConnection().catch(() => null) : null
  if (live) {
    try {
      relative = await live.call<Array<string | null>>('relativize', { paths: ids })
    } catch {
      // An older helper or a dropped socket: file names are still shown.
    }
  }
  const named = new Map(ids.map((id, index) => [id, typeof relative[index] === 'string' ? relative[index]! : sheetLabel(id)]))
  return {
    ...styles,
    sheets: styles.sheets.map((sheet) => ({ id: null, label: sheet.id ? (named.get(sheet.id) ?? sheetLabel(sheet.id)) : sheet.label })),
  }
}

/**
 * Sends a command to the tab's content script and stores the page state it
 * answers with. Tabs opened before the extension was installed or reloaded
 * have no content script yet, so it is injected once and the command retried.
 */
async function commandTab(tabId: number, message: ContentCommand): Promise<PageState> {
  const tab = await chrome.tabs.get(tabId)
  if (!isInspectableUrl(tab.url)) throw new Error('Annotate works on pages served from localhost or 127.0.0.1.')
  let answer: unknown
  try {
    answer = await chrome.tabs.sendMessage(tabId, message, { frameId: 0 })
  } catch {
    // The main-world reader first, so the content script can ask it about the first pick.
    await chrome.scripting
      .executeScript({ target: { tabId, frameIds: [0] }, files: ['main-world.js'], world: 'MAIN' })
      .catch(() => {}) // without it, picking still works; only the usage site is missing
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content.js'] })
    answer = await chrome.tabs.sendMessage(tabId, message, { frameId: 0 })
  }
  const page = sanitizePageState(answer)
  if (!page) throw new Error('The page did not answer. Reload it and try again.')
  await writeTab(tabId, { ...(await readTab(tabId)), page })
  return page
}

// --- state preview (milestone 10) -------------------------------------------
//
// Opt-in: nothing touches chrome.debugger until the user turns state preview
// on for a tab in the side panel. While attached, Chrome shows its warning bar
// in every window; Cancel on that bar, or opening DevTools on the tab, ends
// the session and lands in onDetach below.

const forcer = new StateForcer({
  attach: (tabId) => chrome.debugger.attach({ tabId }, '1.3'),
  detach: (tabId) => chrome.debugger.detach({ tabId }),
  send: (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params),
})
let forceQueue: Promise<unknown> = Promise.resolve()

/** Runs state preview changes one at a time, so two quick clicks never interleave their debugger calls. */
function serialForce<T>(run: () => Promise<T>): Promise<T> {
  const next = forceQueue.then(run, run)
  forceQueue = next.catch(() => {})
  return next
}

function hasDebugger(): boolean {
  return typeof chrome.debugger?.attach === 'function'
}

if (hasDebugger()) {
  chrome.debugger.onDetach.addListener((source, reason) => {
    const tabId = source.tabId
    if (tabId === undefined) return
    forcer.forget(tabId)
    void serialForce(async () => {
      const current = await readTab(tabId)
      if (!current.force.on) return // our own stop, already recorded
      await writeTab(tabId, { ...current, force: { ...FORCE_OFF, message: detachMessage(reason) } })
      await askTab(tabId, { type: 'force-unmark' }).catch(() => {})
      await askTab(tabId, { type: 'read-styles' }).catch(() => {})
    }).catch(() => {})
  })
  chrome.debugger.onEvent.addListener((source, method) => {
    // The page loaded a new document: node ids from the old one are no good.
    if (source.tabId !== undefined && method === 'DOM.documentUpdated') forcer.forget(source.tabId)
  })
}

async function startForce(tabId: number): Promise<void> {
  if (!hasDebugger()) {
    throw new Error("This build of the extension does not have Chrome's debugger permission, so state preview is not available.")
  }
  const tab = await chrome.tabs.get(tabId)
  if (!isInspectableUrl(tab.url)) throw new Error('Annotate works on pages served from localhost or 127.0.0.1.')
  if ((await readTab(tabId)).force.on) return
  try {
    await forcer.start(tabId)
  } catch (error) {
    await writeTab(tabId, { ...(await readTab(tabId)), force: { ...FORCE_OFF, message: attachErrorMessage(error) } })
    return
  }
  await writeTab(tabId, { ...(await readTab(tabId)), force: { on: true, message: null, elements: [] } })
}

/** Clears every forced state, takes the marks off the page and detaches. `message` says why, when the user did not ask. */
async function stopForce(tabId: number, message: string | null): Promise<void> {
  const current = await readTab(tabId)
  const tokens = current.force.elements.map((e) => e.token)
  // Recorded first, so the detach event that may follow is not taken for Chrome ending the session.
  await writeTab(tabId, { ...current, force: { ...FORCE_OFF, message } })
  if (current.force.on && tokens.length > 0) await forcer.apply(tabId, [], tokens).catch(() => {})
  await forcer.stop(tabId).catch(() => {})
  await askTab(tabId, { type: 'force-unmark' }).catch(() => {})
  await askTab(tabId, { type: 'read-styles' }).catch(() => {})
}

/** Forces a state on the selected element, or stops forcing it. */
async function forceState(tabId: number, state: unknown, on: unknown): Promise<void> {
  if (!isForceableState(state)) throw new Error('Unknown state.')
  const current = await readTab(tabId)
  if (!current.force.on) throw new Error('Turn state preview on first.')
  const selection = current.selection
  if (!selection) throw new Error('Pick an element first.')

  let token: string | null = null
  const result = toggleState(current.force.elements, selection.element.pickId, state, on === true, () => {
    token = newToken()
    return { token, tag: selection.element.tag, stamp: selection.element.ownStamp ? selection.element.stamp : null }
  })
  if (result.full) throw new Error(`State preview holds ${MAX_FORCED} elements at a time. Clear one first.`)
  if (token) {
    const mark = await askTab(tabId, { type: 'force-mark', token })
    if (!mark || typeof mark !== 'object') throw new Error('The selected element is no longer on the page.')
  }
  const cleared = result.removed ? [result.removed.token] : []
  await applyForced(tabId, result.elements, cleared)
  if (cleared.length > 0) await askTab(tabId, { type: 'force-unmark', tokens: cleared }).catch(() => {})
}

async function clearForced(tabId: number, token: unknown): Promise<void> {
  if (!isToken(token)) throw new Error('Unknown element.')
  const current = await readTab(tabId)
  if (!current.force.elements.some((e) => e.token === token)) return
  await applyForced(
    tabId,
    current.force.elements.filter((e) => e.token !== token),
    [token],
  )
  await askTab(tabId, { type: 'force-unmark', tokens: [token] }).catch(() => {})
}

/** Picking an element that already has forced states makes it the selected one in the state preview card again. */
async function adoptForced(tabId: number, pickId: number): Promise<void> {
  const current = await readTab(tabId)
  if (!current.force.on || current.force.elements.length === 0) return
  const token = await askTab(tabId, { type: 'force-which' }).catch(() => null)
  if (!isToken(token)) return
  const elements = current.force.elements.map((e) => (e.token === token ? { ...e, pickId } : e))
  const latest = await readTab(tabId)
  await writeTab(tabId, { ...latest, force: { ...latest.force, elements } })
}

async function reapplyForced(tabId: number): Promise<void> {
  const current = await readTab(tabId)
  if (current.force.on && current.force.elements.length > 0) await applyForced(tabId, current.force.elements, [])
}

/**
 * Sets the forced states of every listed element through the debugger, drops
 * the ones no longer on the page, stores the list and has the styles read again.
 */
async function applyForced(tabId: number, elements: ForcedElement[], cleared: string[]): Promise<void> {
  let kept = elements
  try {
    const result = await forcer.apply(tabId, elements, cleared)
    if (result.missing.length > 0) kept = elements.filter((e) => !result.missing.includes(e.token))
  } catch (error) {
    // The session ended under us (for example the service worker slept through a detach).
    await stopForce(tabId, attachErrorMessage(error))
    throw new Error(attachErrorMessage(error))
  }
  const current = await readTab(tabId)
  await writeTab(tabId, { ...current, force: { ...current.force, elements: kept } })
  await askTab(tabId, { type: 'read-styles' }).catch(() => {})
}

// Per-tab state lives in chrome.storage.session, so it outlasts the service
// worker being stopped and is cleared when the browser closes. The map is a
// cache in front of it; writes go through a queue so updates never interleave.
const tabStates = new Map<number, TabState>()
let tabWrites: Promise<unknown> = Promise.resolve()

function tabKey(tabId: number): string {
  return `tab:${tabId}`
}

async function readTab(tabId: number): Promise<TabState> {
  await tabWrites
  const cached = tabStates.get(tabId)
  if (cached) return cached
  const stored = (await chrome.storage.session.get(tabKey(tabId)))[tabKey(tabId)] as Partial<TabState> | undefined
  // A state stored by an older version may lack newer fields.
  const state: TabState = { ...EMPTY_TAB_STATE, ...stored, force: sanitizeForceState(stored?.force) }
  tabStates.set(tabId, state)
  return state
}

function writeTab(tabId: number, state: TabState): Promise<void> {
  tabStates.set(tabId, state)
  for (const panel of panels) post(panel, { type: 'tab-state', tabId, state })
  const write = tabWrites.then(() => chrome.storage.session.set({ [tabKey(tabId)]: state }))
  tabWrites = write.catch(() => {})
  return write
}

async function readPairing(): Promise<StoredPairing | null> {
  const stored = (await chrome.storage.local.get(PAIRING_KEY))[PAIRING_KEY] as StoredPairing | undefined
  return stored && typeof stored.token === 'string' ? stored : null
}

function setStatus(next: ConnectionStatus): void {
  status = next
  for (const panel of panels) post(panel, { type: 'status', status })
}

function post(port: chrome.runtime.Port, message: WorkerMessage): void {
  try {
    port.postMessage(message)
  } catch {
    panels.delete(port)
  }
}

function startKeepalive(): void {
  keepalive ??= setInterval(() => {
    if (connection?.isOpen) connection.call('ping').catch(() => {})
  }, KEEPALIVE_MS)
}

function stopKeepalive(): void {
  if (keepalive) clearInterval(keepalive)
  keepalive = null
}
