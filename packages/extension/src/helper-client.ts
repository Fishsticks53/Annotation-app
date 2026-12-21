// Talks to the local helper. Kept free of chrome.* APIs so it can be tested
// in Node against a real helper.

import type { ClassAttrInfo, TextInfo } from './edit/model.ts'

/** Ports the helper may use (spec: Communication and security). */
export const HELPER_PORTS: readonly number[] = Array.from({ length: 10 }, (_, i) => 5750 + i)
export const HELPER_HOST = '127.0.0.1'

/** Close code the helper sends when the pairing is revoked or the token is refused. */
export const CLOSE_UNPAIRED = 4001

/** JSON-RPC error codes the helper uses. Mirrors RpcErrorCode in @annotate/helper. */
export const RpcErrorCode = {
  Unauthorized: -32001,
  PairingFailed: -32002,
  ResolveFailed: -32010,
  EditFailed: -32020,
  QueueFailed: -32030,
} as const

export interface HelperHealth {
  port: number
  projectId: string
  projectName: string
  paired: boolean
  version: string
}

/** What the helper's `resolve` returns. */
export interface ResolvedLocation {
  file: string
  line: number
  column: number
  tag: string
  component: string | null
  grade: 'exact' | 'likely' | 'guess'
  /** Null from `resolve`; the `usage` call supplies it. */
  usage: UsageSite | null
  /** Where the element's component is rendered across the project. More than one site means it is shared. */
  sharedUse: SharedUse | null
  fileHash: string
  /** The className as written, and which classes manual mode can change. */
  classAttr: ClassAttrInfo
  /** The text, when it is a plain JSX text child. */
  text: TextInfo
}

/** A place a parent component is rendered, checked by the helper. Mirrors UsageSite in @annotate/helper. */
export interface UsageSite {
  file: string
  line: number
  column: number
  /** The tag as written there, such as `Button`. */
  name: string
  /** The component that renders it. */
  component: string | null
  grade: 'likely' | 'guess'
}

/** Where a component is rendered across the project. Mirrors SharedUse in @annotate/helper. */
export interface SharedUse {
  component: string
  count: number
  sites: Array<{ file: string; line: number; column: number }>
  truncated: boolean
  partial: boolean
}

/** What the helper's applyEdit returns. */
export interface EditResult {
  file: string
  line: number
  fileHash: string
  historyId: string
  reresolved: boolean
  before: string
  after: string
  ms: number
  /** "usage" when the edit went on the component element at the usage site. Absent from token edits. */
  scope?: 'definition' | 'usage'
}

/** What the helper's usageTarget returns: the component element at a usage site, read from the file. Mirrors UsageTarget in @annotate/helper. */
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

/** What the helper's theme.lookup says about one token. Mirrors TokenLookup in @annotate/helper. */
export type TokenLookup =
  | { name: string; defined: true; file: string; line: number; value: string; inline: boolean }
  | { name: string; defined: false; reason: 'default' | 'ambiguous'; places: Array<{ file: string; line: number }> }

/** What the helper's undo returns. */
export interface UndoResult {
  file: string
  line: number
  fileHash: string
  undid: string
  before: string
  after: string
}

export class RpcError extends Error {
  readonly code: number
  readonly data: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    this.data = data
  }

  get reason(): string | undefined {
    const data = this.data as { reason?: unknown } | undefined
    return typeof data?.reason === 'string' ? data.reason : undefined
  }
}

/** Asks every helper port for /health at once and returns the helpers that answer. */
export async function discoverHelpers(
  options: { ports?: readonly number[]; fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<HelperHealth[]> {
  const fetchFn = options.fetch ?? fetch
  const ports = options.ports ?? HELPER_PORTS
  const found = await Promise.all(
    ports.map(async (port): Promise<HelperHealth | null> => {
      try {
        const response = await fetchFn(`http://${HELPER_HOST}:${port}/health`, {
          signal: AbortSignal.timeout(options.timeoutMs ?? 800),
          cache: 'no-store',
        })
        if (!response.ok) return null
        return parseHealth(port, await response.json())
      } catch {
        return null
      }
    }),
  )
  return found.filter((health): health is HelperHealth => health !== null)
}

function parseHealth(port: number, body: unknown): HelperHealth | null {
  if (typeof body !== 'object' || body === null) return null
  const value = body as Record<string, unknown>
  if (
    value.name !== 'annotate-helper' ||
    typeof value.projectId !== 'string' ||
    typeof value.projectName !== 'string' ||
    typeof value.paired !== 'boolean' ||
    typeof value.version !== 'string'
  ) {
    return null
  }
  return {
    port,
    projectId: value.projectId,
    projectName: value.projectName.slice(0, 200),
    paired: value.paired,
    version: value.version,
  }
}

export type SocketFactory = (url: string) => WebSocket

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** One JSON-RPC 2.0 connection to the helper's /rpc WebSocket. */
export class HelperConnection {
  readonly port: number
  #socket: WebSocket
  #nextId = 1
  #pending = new Map<number, Pending>()
  #closeListeners: Array<(code: number, reason: string) => void> = []
  #notificationListeners: Array<(method: string, params: unknown) => void> = []

  private constructor(port: number, socket: WebSocket) {
    this.port = port
    this.#socket = socket
    socket.addEventListener('message', (event) => this.#onMessage(event.data))
    socket.addEventListener('close', (event) => {
      for (const pending of this.#pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('Connection to the helper closed'))
      }
      this.#pending.clear()
      for (const listener of this.#closeListeners) listener(event.code, event.reason)
    })
  }

  static open(port: number, options: { socketFactory?: SocketFactory; timeoutMs?: number } = {}): Promise<HelperConnection> {
    const url = `ws://${HELPER_HOST}:${port}/rpc`
    const socket = options.socketFactory ? options.socketFactory(url) : new WebSocket(url)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.close()
        reject(new Error(`The helper on port ${port} did not answer`))
      }, options.timeoutMs ?? 3000)
      socket.addEventListener('open', () => {
        clearTimeout(timer)
        resolve(new HelperConnection(port, socket))
      })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error(`Could not connect to the helper on port ${port}`))
      })
    })
  }

  get isOpen(): boolean {
    return this.#socket.readyState === WebSocket.OPEN
  }

  onClose(listener: (code: number, reason: string) => void): void {
    this.#closeListeners.push(listener)
  }

  /** Hears messages the helper sends on its own, such as queueChanged. */
  onNotification(listener: (method: string, params: unknown) => void): void {
    this.#notificationListeners.push(listener)
  }

  call<T>(method: string, params?: unknown, timeoutMs = 5000): Promise<T> {
    const id = this.#nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`The helper did not answer ${method} in time`))
      }, timeoutMs)
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
      this.#socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    })
  }

  close(): void {
    this.#socket.close()
  }

  #onMessage(data: unknown): void {
    if (typeof data !== 'string') return
    let message: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown; data?: unknown } }
    try {
      message = JSON.parse(data)
    } catch {
      return
    }
    if (message.id === undefined && typeof message.method === 'string') {
      for (const listener of this.#notificationListeners) listener(message.method, message.params)
      return
    }
    if (typeof message.id !== 'number') return
    const pending = this.#pending.get(message.id)
    if (!pending) return
    this.#pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.error) {
      const { code, message: text, data: errorData } = message.error
      pending.reject(new RpcError(typeof code === 'number' ? code : -32603, String(text ?? 'Helper error'), errorData))
    } else {
      pending.resolve(message.result)
    }
  }
}
