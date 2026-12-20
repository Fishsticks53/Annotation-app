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
  type ResolvedLocation,
} from './helper-client.ts'
import { PANEL_PORT, type ConnectionStatus, type PanelRequestMessage, type WorkerMessage } from './messages.ts'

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
  const reply = (body: { ok: true; result?: ResolvedLocation } | { ok: false; error: string }) =>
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
      case 'resolve': {
        const live = await ensureConnection()
        return reply({ ok: true, result: await live.call<ResolvedLocation>('resolve', { stamp: message.stamp }) })
      }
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
