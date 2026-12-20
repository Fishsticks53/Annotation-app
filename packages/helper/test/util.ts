import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'

export const EXTENSION_ORIGIN = `chrome-extension://${'a'.repeat(32)}`
export const OTHER_EXTENSION_ORIGIN = `chrome-extension://${'b'.repeat(32)}`

export const CARD_TSX = [
  "import { cn } from '../lib/utils'",
  '',
  'export function Card({ className }: { className?: string }) {',
  '  return (',
  '    <section className={cn("rounded-lg", className)}>',
  '      <h2>Title</h2>',
  '    </section>',
  '  )',
  '}',
  '',
].join('\n')

/** A throwaway project with src/components/Card.tsx. */
export async function makeProject(files: Record<string, string> = { 'src/components/Card.tsx': CARD_TSX }) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'annotate-test-')))
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await writeFile(path.join(root, name), content)
  }
  return root
}

/** Opens a WebSocket and resolves once open, or rejects with the HTTP status of a refused upgrade. */
export function connect(port: number, options: { origin?: string; host?: string; path?: string } = {}) {
  return new Promise<RpcClient>((resolve, reject) => {
    const headers: Record<string, string> = {}
    if (options.host) headers.host = options.host
    const socket = new WebSocket(`ws://127.0.0.1:${port}${options.path ?? '/rpc'}`, {
      origin: options.origin,
      headers,
    })
    socket.once('open', () => resolve(new RpcClient(socket)))
    socket.once('unexpected-response', (_req, res) => {
      reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }))
      socket.terminate()
    })
    socket.once('error', reject)
  })
}

export interface RpcReply {
  result?: any
  error?: { code: number; message: string; data?: any }
}

export class RpcClient {
  socket: WebSocket
  #nextId = 1
  #pending = new Map<number, (reply: RpcReply) => void>()
  /** Notifications the helper sent (messages without an id), oldest first. */
  notifications: Array<{ method: string; params: any }> = []
  closed: Promise<{ code: number; reason: string }>

  constructor(socket: WebSocket) {
    this.socket = socket
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as RpcReply & { id?: number; method?: string; params?: unknown }
      if (message.id === undefined && typeof message.method === 'string') {
        this.notifications.push({ method: message.method, params: message.params })
        return
      }
      this.#pending.get(message.id!)?.(message)
      this.#pending.delete(message.id!)
    })
    this.closed = new Promise((resolve) => socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() })))
  }

  call(method: string, params?: unknown): Promise<RpcReply> {
    const id = this.#nextId++
    return new Promise((resolve) => {
      this.#pending.set(id, resolve)
      this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    })
  }

  sendRaw(text: string): Promise<RpcReply> {
    return new Promise((resolve) => {
      this.socket.once('message', (data) => resolve(JSON.parse(data.toString()) as RpcReply))
      this.socket.send(text)
    })
  }

  close() {
    this.socket.close()
  }
}
