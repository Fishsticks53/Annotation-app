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
  type UndoResult,
} from './helper-client.ts'
import { gradeFor } from './content/layers.ts'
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
  type Selection,
  type TabState,
  type WorkerMessage,
} from './messages.ts'
import { isInspectableUrl, sanitizePageState, sanitizePicked } from './picked.ts'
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
        }
        return reply({ ok: true })
      }
      case 'refresh-styles':
        // The content script answers with a "styles" message.
        await commandTab(message.tabId, { type: 'read-styles' })
        return reply({ ok: true })
      case 'apply-edit':
        return reply({ ok: true, result: await applyEdit(message.tabId, message.change) })
      case 'undo':
        return reply({ ok: true, result: await undoEdit(message.tabId) })
      case 'preview':
        await commandTab(
          message.tabId,
          message.preview ? { type: 'preview', preview: message.preview } : { type: 'end-preview', restore: true },
        )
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
      await writeTab(tabId, EMPTY_TAB_STATE)
      return
    case 'page-state': {
      const page = sanitizePageState(raw.state)
      if (page) await writeTab(tabId, { ...(await readTab(tabId)), page })
      return
    }
    case 'picked': {
      const element = sanitizePicked(raw.element)
      if (element) await resolveSelection(tabId, element, Date.now(), { ...(await checkedStyles(raw.styles, raw.stylesError)), lastEdit: null })
      return
    }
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

chrome.tabs.onRemoved.addListener((tabId) => {
  tabStates.delete(tabId)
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
  const base = { element, pickedAt, location: null, error: null, resolving: false, ...kept }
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

// --- manual edits ---------------------------------------------------------

/**
 * Saves a drafted change to the selected element's source through the
 * helper, which checks it again against the file on disk. A refusal comes
 * back as an outcome with the helper's reason, so the panel can show it.
 */
async function applyEdit(tabId: number, change: unknown): Promise<EditOutcome> {
  const selection = (await readTab(tabId)).selection
  const location = selection?.location
  if (!selection || !location) return refused('no-selection', 'Pick an element first.')
  if (!selection.element.ownStamp || location.grade !== 'exact' || !selection.element.stamp) {
    return refused('not-exact', 'This element has no source stamp of its own, so it cannot be edited by hand. Its nearest stamped ancestor is a different element.')
  }
  let result: EditResult
  try {
    const live = await ensureConnection()
    result = await live.call<EditResult>(
      'applyEdit',
      { stamp: selection.element.stamp, fileHash: location.fileHash, tag: location.tag, change },
      10_000,
    )
  } catch (error) {
    return failure(error)
  }
  // The file is written: keep the previewed look until the hot reload replaces it.
  await commandTab(tabId, { type: 'end-preview', restore: false }).catch(() => {})
  const edit: LastEdit = { kind: 'saved', file: result.file, line: result.line, before: result.before, after: result.after, ms: result.ms }
  await refreshAfterEdit(tabId, selection.pickedAt, edit)
  return { ok: true, edit }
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
  const edit: LastEdit = { kind: 'undone', file: result.file, line: result.line, before: result.before, after: result.after, ms: null }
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
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content.js'] })
    answer = await chrome.tabs.sendMessage(tabId, message, { frameId: 0 })
  }
  const page = sanitizePageState(answer)
  if (!page) throw new Error('The page did not answer. Reload it and try again.')
  await writeTab(tabId, { ...(await readTab(tabId)), page })
  return page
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
  const stored = (await chrome.storage.session.get(tabKey(tabId)))[tabKey(tabId)] as TabState | undefined
  const state = stored ?? EMPTY_TAB_STATE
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
