import { randomBytes, timingSafeEqual } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import path from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { HELPER_HOST, HELPER_NAME, HELPER_PORT_RANGE, HELPER_VERSION } from './constants.ts'
import { agentPayload, claimNext, finish } from './agent.ts'
import { EditError, EditManager } from './edits.ts'
import { PairingManager } from './pairing.ts'
import { relativizePaths } from './paths.ts'
import { QueueError, QueueStore, type Annotation, type AnnotationStatus } from './queue.ts'
import { ResolveError, locateStamp, parseStamp, resolveWithSharedUse } from './resolve.ts'
import { TokenError, applyTokenChanges, lookupTokens, parseTokenEdit } from './theme.ts'
import { usageTarget, verifyOwners } from './usage.ts'
import {
  RpcError,
  RpcErrorCode,
  errorMessage,
  notificationMessage,
  parseRequest,
  resultMessage,
  stringParam,
  type RpcRequest,
} from './rpc.ts'
import {
  isProcessAlive,
  projectIdFor,
  readStateJson,
  removeStateFile,
  writeStateFile,
  type HelperInfo,
} from './state.ts'

export interface HelperOptions {
  /** Project root: the folder Vite runs in, which stamps are relative to. */
  root: string
  /** Ports to try in order. Defaults to 5750 to 5759. */
  portRange?: { first: number; last: number }
  /** Receives one line per event worth showing in the terminal. */
  log?: (line: string) => void
  /** Clock, for tests. */
  now?: () => number
  /** How long a new WebSocket may stay open without pairing or saying hello. Defaults to 10 seconds. */
  authTimeoutMs?: number
  /** Reads git branch, commit and dirty state for new annotations. Tests pass a stub. */
  git?: (root: string) => Promise<Annotation['git']>
}

export interface RunningHelper {
  port: number
  projectId: string
  /** Project folder name, shown in the extension. */
  projectName: string
  realRoot: string
  pairing: PairingManager
  queue: QueueStore
  /** Revokes the pairing, closes every extension connection and issues a new code. */
  unpair(): Promise<{ wasPaired: boolean; code: string; expiresAt: number }>
  close(): Promise<void>
}

/** Close code sent when the pairing is revoked or a token is refused. The extension forgets its token. */
export const CLOSE_UNPAIRED = 4001
/** Close code sent when a connection neither pairs nor says hello in time. */
export const CLOSE_AUTH_TIMEOUT = 4002

const HELPER_FILE = 'helper.json'
const CLI_TOKEN_FILE = 'cli-token'
const MAX_MESSAGE_BYTES = 1024 * 1024
const MAX_CLI_BODY_BYTES = 64 * 1024
/** Chrome extension ids are 32 letters from a to p. */
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/

interface Connection {
  socket: WebSocket
  origin: string
  authed: boolean
}

/**
 * Starts the helper on 127.0.0.1.
 *
 * - `GET /health` tells the extension which project this helper serves.
 * - `ws://127.0.0.1:<port>/rpc` carries JSON-RPC 2.0 from the extension. The
 *   upgrade is refused unless Origin is a Chrome extension, and once paired,
 *   only the paired extension. Each connection must then `pair` with the code
 *   or say `hello` with its token before anything else.
 * - `POST /cli` is for the CLI, authorised by the token in .annotate/cli-token.
 *
 * Every request must carry a Host header naming 127.0.0.1 or localhost on
 * this port, which stops DNS rebinding.
 */
export async function startHelper(options: HelperOptions): Promise<RunningHelper> {
  const log = options.log ?? (() => {})
  const realRoot = await realpath(options.root)
  const projectId = projectIdFor(realRoot)
  const projectName = path.basename(realRoot)
  const authTimeoutMs = options.authTimeoutMs ?? 10_000

  const existing = await readStateJson<HelperInfo>(realRoot, HELPER_FILE)
  if (existing && isProcessAlive(existing.pid) && (await answersFor(existing.port, projectId))) {
    throw new HelperStartError(`A helper is already running for this project on port ${existing.port} (process ${existing.pid})`)
  }

  const pairing = new PairingManager(realRoot, { now: options.now })
  await pairing.load()

  const edits = new EditManager(realRoot, { now: options.now })
  const connections = new Set<Connection>()
  // Every paired connection hears about queue changes, so the panel updates
  // when an agent (milestone 7) or another tab changes an annotation.
  const queue = new QueueStore(realRoot, {
    now: options.now,
    git: options.git,
    onChange: (change) => {
      const message = notificationMessage('queueChanged', change)
      for (const connection of connections) {
        if (connection.authed && connection.socket.readyState === connection.socket.OPEN) connection.socket.send(message)
      }
    },
  })
  const cliToken = randomBytes(32).toString('base64url')
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES })
  let port = 0

  const isAllowedHost = (host: string | undefined) =>
    host === `${HELPER_HOST}:${port}` || host === `localhost:${port}`

  /**
   * The spec's rule for manual edits: no write to a file while an agent holds
   * an annotation on it, so the two never edit the same file at once.
   */
  async function refuseWhileAgentWorks(params: unknown) {
    const value = typeof params === 'object' && params !== null ? (params as { stamp?: unknown; target?: unknown }) : {}
    let file: string
    try {
      // A usage-site edit writes the usage file, not the stamped one.
      const target = value.target as { file?: unknown } | null | undefined
      file = target && typeof target.file === 'string' ? target.file : parseStamp(value.stamp).file
    } catch {
      return // edits.apply reports the bad stamp itself
    }
    await refuseFileWhileAgentWorks(file)
  }

  async function refuseFileWhileAgentWorks(file: string) {
    const { annotations } = await queue.list({ status: 'in_progress' })
    const busy = annotations.find((a) => a.targets.some((t) => t.source?.file === file || t.source?.usage?.file === file))
    if (busy) {
      throw new EditError(
        'agent-working',
        `${busy.lease?.by ?? 'An agent'} is working on ${file} for an annotation. Save again once it is done or the claim lapses.`,
      )
    }
  }

  async function unpair() {
    const wasPaired = await pairing.unpair()
    for (const connection of connections) connection.socket.close(CLOSE_UNPAIRED, 'unpaired')
    const { code, expiresAt } = pairing.newCode()
    log(wasPaired ? 'Pairing revoked. The extension must pair again.' : 'No extension was paired.')
    log(`Pairing code: ${formatCode(code)} (expires in 5 minutes)`)
    return { wasPaired, code, expiresAt }
  }

  async function handleRpc(connection: Connection, request: RpcRequest): Promise<unknown> {
    switch (request.method) {
      case 'pair': {
        const result = await pairing.trade(stringParam(request.params, 'code'), connection.origin)
        if (!result.ok) {
          if (result.reason === 'too-many-attempts') log('Too many wrong pairing codes. Run "annotate pair" for a new code.')
          throw new RpcError(RpcErrorCode.PairingFailed, pairingFailureMessage(result.reason), { reason: result.reason })
        }
        connection.authed = true
        log(`Paired with ${connection.origin}`)
        return { token: result.token, projectId, projectName, version: HELPER_VERSION }
      }
      case 'hello': {
        if (!pairing.verify(stringParam(request.params, 'token'), connection.origin)) {
          throw new RpcError(RpcErrorCode.Unauthorized, 'Token not recognised. Pair again with a new code.', {
            reason: 'bad-token',
          })
        }
        connection.authed = true
        return { projectId, projectName, version: HELPER_VERSION }
      }
    }

    if (!connection.authed) {
      throw new RpcError(RpcErrorCode.Unauthorized, 'Pair or say hello first', { reason: 'not-authenticated' })
    }

    switch (request.method) {
      case 'ping':
        return {}
      case 'unpair': {
        // Reply first, then revoke: unpair closes this socket too.
        setImmediate(() => void unpair().catch((error: unknown) => log(`Unpair failed: ${String(error)}`)))
        return { ok: true }
      }
      case 'resolve':
        try {
          return await resolveWithSharedUse(realRoot, stringParam(request.params, 'stamp'))
        } catch (error) {
          if (error instanceof ResolveError) {
            throw new RpcError(RpcErrorCode.ResolveFailed, error.message, { reason: error.code })
          }
          throw error
        }
      case 'usage': {
        // Owner-stack frames from the page, each kept only if a component element starts there.
        const params = typeof request.params === 'object' && request.params !== null ? (request.params as Record<string, unknown>) : {}
        return { chain: await verifyOwners(realRoot, params.owners) }
      }
      case 'usageTarget':
        // "This use" as a scope: checks that the usage site renders the stamped element's component, and reads its className.
        try {
          const params = typeof request.params === 'object' && request.params !== null ? (request.params as Record<string, unknown>) : {}
          const located = await locateStamp(realRoot, params.stamp)
          if (!located.component) throw new ResolveError('not-usage', 'This element is not inside a component, so it has no usage site.')
          const site = (typeof params.site === 'object' && params.site !== null ? params.site : {}) as Record<string, unknown>
          return await usageTarget(realRoot, { file: located.file, component: located.component }, { file: site.file, line: site.line, column: site.column })
        } catch (error) {
          if (error instanceof ResolveError) throw new RpcError(RpcErrorCode.ResolveFailed, error.message, { reason: error.code })
          throw error
        }
      case 'theme.lookup': {
        const names = typeof request.params === 'object' && request.params !== null ? (request.params as { names?: unknown }).names : undefined
        if (!Array.isArray(names)) throw new RpcError(RpcErrorCode.InvalidParams, 'params.names must be a list of token names')
        return { tokens: await lookupTokens(realRoot, names.filter((n): n is string => typeof n === 'string')) }
      }
      case 'applyTokenEdit':
        try {
          const { file, changes } = parseTokenEdit(request.params)
          await refuseFileWhileAgentWorks(file)
          const result = await edits.writeChecked(file, 'css', (css) => applyTokenChanges(css, file, changes))
          log(`Changed ${changes.map((c) => c.name).join(', ')} in ${result.file}:${result.line} in ${result.ms} ms`)
          return result
        } catch (error) {
          if (error instanceof TokenError) throw new RpcError(RpcErrorCode.EditFailed, error.message, { reason: error.code })
          throw editRpcError(error)
        }
      case 'applyEdit':
        try {
          await refuseWhileAgentWorks(request.params)
          const result = await edits.apply(request.params)
          log(`Edited ${result.file}:${result.line} in ${result.ms} ms`)
          return result
        } catch (error) {
          throw editRpcError(error)
        }
      case 'undo':
        try {
          const result = await edits.undo()
          log(`Undid the last edit in ${result.file}:${result.line}`)
          return result
        } catch (error) {
          throw editRpcError(error)
        }
      case 'canUndo':
        return { canUndo: await edits.canUndo() }
      case 'queue.add':
        return queueCall(async () => {
          const { annotation, created } = await queue.add(request.params)
          if (created) log(`Queued ${annotation.id}: ${annotation.request.text.slice(0, 60)}`)
          return { annotation, created }
        })
      case 'queue.list':
        return queueCall(async () => {
          const status = optionalParam(request.params, 'status')
          if (status !== undefined && !STATUSES.has(status)) {
            throw new QueueError('invalid', 'status must be draft, open, in_progress, done or failed')
          }
          return queue.list(status === undefined ? {} : { status: status as AnnotationStatus })
        })
      case 'queue.update':
        return queueCall(async () => ({
          annotation: await queue.update(stringParam(request.params, 'id'), (request.params as { update?: unknown }).update),
        }))
      case 'queue.remove':
        return queueCall(() => queue.remove(stringParam(request.params, 'id')))
      case 'relativize': {
        const paths = typeof request.params === 'object' && request.params !== null ? (request.params as { paths?: unknown }).paths : undefined
        try {
          return relativizePaths([...new Set([realRoot, path.resolve(options.root)])], paths)
        } catch (error) {
          throw new RpcError(RpcErrorCode.InvalidParams, error instanceof Error ? error.message : String(error))
        }
      }
      default:
        throw new RpcError(RpcErrorCode.MethodNotFound, `Unknown method ${JSON.stringify(request.method)}`)
    }
  }

  function onConnection(socket: WebSocket, origin: string) {
    const connection: Connection = { socket, origin, authed: false }
    connections.add(connection)
    const timer = setTimeout(() => {
      if (!connection.authed) socket.close(CLOSE_AUTH_TIMEOUT, 'pair or hello expected')
    }, authTimeoutMs)
    timer.unref()
    // Messages are handled one at a time, so a pair and a resolve sent together run in order.
    let queue = Promise.resolve()

    socket.on('message', (data, isBinary) => {
      queue = queue.then(async () => {
        let id: RpcRequest['id'] = null
        try {
          if (isBinary) throw new RpcError(RpcErrorCode.InvalidRequest, 'Binary messages are not supported')
          const request = parseRequest(data.toString())
          id = request.id
          const result = await handleRpc(connection, request)
          if (id !== undefined && socket.readyState === socket.OPEN) socket.send(resultMessage(id, result))
        } catch (error) {
          const rpcError =
            error instanceof RpcError ? error : new RpcError(RpcErrorCode.InternalError, 'Internal helper error')
          if (!(error instanceof RpcError)) log(`Internal error: ${(error as Error)?.stack ?? String(error)}`)
          if (id !== undefined && socket.readyState === socket.OPEN) socket.send(errorMessage(id ?? null, rpcError))
          if (rpcError.code === RpcErrorCode.Unauthorized && (rpcError.data as { reason?: string })?.reason === 'bad-token') {
            socket.close(CLOSE_UNPAIRED, 'token not recognised')
          }
        }
      })
    })
    socket.on('close', () => {
      clearTimeout(timer)
      connections.delete(connection)
    })
    // A dropped socket is normal (Chrome stops idle service workers); just forget it.
    socket.on('error', () => {})
  }

  function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const reject = (status: number, reason: string) => {
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    if (!isAllowedHost(req.headers.host)) return reject(403, 'Forbidden')
    if (requestPath(req) !== '/rpc') return reject(404, 'Not Found')
    const origin = req.headers.origin
    if (typeof origin !== 'string' || !EXTENSION_ORIGIN.test(origin)) {
      log(`Refused a WebSocket from origin ${JSON.stringify(origin ?? null)}`)
      return reject(403, 'Forbidden')
    }
    const paired = pairing.paired
    if (paired && paired.extensionOrigin !== origin) {
      log(`Refused a WebSocket from ${origin}; this helper is paired with ${paired.extensionOrigin}`)
      return reject(403, 'Forbidden')
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, origin))
  }

  async function onRequest(req: IncomingMessage, res: ServerResponse) {
    try {
      if (!isAllowedHost(req.headers.host)) return sendJson(res, 403, { error: 'forbidden' })
      const route = requestPath(req)
      if (route === '/health' && req.method === 'GET') {
        return sendJson(res, 200, {
          name: HELPER_NAME,
          version: HELPER_VERSION,
          projectId,
          projectName,
          paired: pairing.paired !== null,
        })
      }
      if (route === '/cli' && req.method === 'POST') return await handleCli(req, res)
      return sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      log(`Internal error: ${(error as Error)?.stack ?? String(error)}`)
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' })
    }
  }

  async function handleCli(req: IncomingMessage, res: ServerResponse) {
    // Browsers always send Origin on POST; the CLI never does. Refusing it keeps web pages out.
    if (req.headers.origin !== undefined) return sendJson(res, 403, { error: 'forbidden' })
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!safeEqual(token, cliToken)) return sendJson(res, 401, { error: 'unauthorized' })

    let body: { method?: unknown }
    try {
      body = JSON.parse(await readBody(req, MAX_CLI_BODY_BYTES)) as { method?: unknown }
    } catch {
      return sendJson(res, 400, { error: 'bad request' })
    }
    switch (body.method) {
      case 'status':
        return sendJson(res, 200, {
          result: {
            port,
            projectId,
            pairedWith: pairing.paired?.extensionOrigin ?? null,
            connections: [...connections].filter((c) => c.authed).length,
          },
        })
      case 'pair': {
        if (pairing.paired) {
          return sendJson(res, 409, {
            error: `Already paired with ${pairing.paired.extensionOrigin}. Run "annotate unpair" to pair a different browser.`,
          })
        }
        const { code, expiresAt } = pairing.newCode()
        log(`Pairing code: ${formatCode(code)} (expires in 5 minutes)`)
        return sendJson(res, 200, { result: { code, expiresAt } })
      }
      case 'unpair':
        return sendJson(res, 200, { result: await unpair() })
      case 'list': {
        const status = (body as { status?: unknown }).status
        if (status !== undefined && (typeof status !== 'string' || !STATUSES.has(status))) {
          return sendJson(res, 400, { error: 'status must be draft, open, in_progress, done or failed' })
        }
        return sendJson(res, 200, { result: await queue.list(status === undefined ? {} : { status: status as AnnotationStatus }) })
      }
      // The agent commands (milestone 7). Each answers with the agent's view of the annotation.
      case 'next':
      case 'show':
      case 'done':
      case 'fail':
        return cliQueueCall(res, async () => {
          const params = body as Record<string, unknown>
          if (body.method === 'next') {
            const claimed = await claimNext(queue, realRoot, typeof params.agent === 'string' ? params.agent : 'agent')
            if (claimed) log(`${claimed.lease?.by ?? 'An agent'} claimed ${claimed.id}`)
            return claimed
          }
          if (body.method === 'show') return queue.get(params.id)
          const closed =
            body.method === 'done'
              ? await finish(queue, realRoot, params.id, { status: 'done', summary: params.summary, note: params.note, files: params.files })
              : await finish(queue, realRoot, params.id, { status: 'failed', reason: params.reason })
          log(`${closed.id} ${closed.status === 'done' ? 'done' : 'failed'}: ${closed.result?.summary.slice(0, 60) ?? ''}`)
          return closed
        })
      default:
        return sendJson(res, 400, { error: 'unknown method' })
    }
  }

  const server: Server = createServer((req, res) => void onRequest(req, res))
  server.on('upgrade', onUpgrade)
  server.on('clientError', (_error, socket) => socket.destroy())

  port = await listenInRange(server, options.portRange ?? HELPER_PORT_RANGE)

  const info: HelperInfo = {
    version: HELPER_VERSION,
    port,
    pid: process.pid,
    projectId,
    startedAt: new Date().toISOString(),
  }
  await writeStateFile(realRoot, CLI_TOKEN_FILE, `${cliToken}\n`, true)
  await writeStateFile(realRoot, HELPER_FILE, `${JSON.stringify(info, null, 2)}\n`)

  let closed: Promise<void> | null = null
  return {
    port,
    projectId,
    projectName,
    realRoot,
    pairing,
    queue,
    unpair,
    close() {
      closed ??= (async () => {
        for (const connection of connections) connection.socket.terminate()
        wss.close()
        await new Promise<void>((resolve) => server.close(() => resolve()))
        const current = await readStateJson<HelperInfo>(realRoot, HELPER_FILE).catch(() => null)
        if (current?.pid === process.pid && current.port === port) {
          await removeStateFile(realRoot, HELPER_FILE)
          await removeStateFile(realRoot, CLI_TOKEN_FILE)
        }
      })()
      return closed
    },
  }
}

/** The helper could not start for a reason the user can act on; the CLI prints only the message. */
export class HelperStartError extends Error {
  override name = 'HelperStartError'
}

export function formatCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`
}

const STATUSES = new Set(['draft', 'open', 'in_progress', 'done', 'failed'])

/** Runs a queue call for the CLI and answers with the agent payload, or the error with a fitting status. */
async function cliQueueCall(res: ServerResponse, task: () => Promise<Annotation | null>): Promise<void> {
  try {
    const annotation = await task()
    return sendJson(res, 200, { result: annotation ? agentPayload(annotation) : null })
  } catch (error) {
    if (!(error instanceof QueueError)) throw error
    const status = error.code === 'not-found' ? 404 : error.code === 'bad-status' ? 409 : 422
    return sendJson(res, status, { error: error.message, reason: error.code })
  }
}

async function queueCall<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task()
  } catch (error) {
    if (error instanceof QueueError) throw new RpcError(RpcErrorCode.QueueFailed, error.message, { reason: error.code })
    throw error
  }
}

function optionalParam(params: unknown, name: string): string | undefined {
  const value = typeof params === 'object' && params !== null ? (params as Record<string, unknown>)[name] : undefined
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new QueueError('invalid', `params.${name} must be a string`)
  return value
}

function editRpcError(error: unknown): unknown {
  if (error instanceof EditError) return new RpcError(RpcErrorCode.EditFailed, error.message, { reason: error.code })
  return error
}

function pairingFailureMessage(reason: string): string {
  switch (reason) {
    case 'already-paired':
      return 'This helper is already paired. Run "annotate unpair" in the project to pair again.'
    case 'expired':
      return 'That code has expired. Run "annotate pair" in the project for a new one.'
    case 'too-many-attempts':
      return 'Too many wrong codes. Run "annotate pair" in the project for a new one.'
    case 'no-code':
      return 'There is no active code. Run "annotate pair" in the project for one.'
    default:
      return 'That code is not right. Check the terminal running "annotate dev".'
  }
}

async function listenInRange(server: Server, range: { first: number; last: number }): Promise<number> {
  for (let port = range.first; port <= range.last; port++) {
    const ok = await new Promise<boolean>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        server.off('listening', onListening)
        if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(false)
        else reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve(true)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, HELPER_HOST)
    })
    // Port 0 asks the OS for any free port (tests use this).
    if (ok) return (server.address() as AddressInfo).port
  }
  throw new HelperStartError(`No free port between ${range.first} and ${range.last} on ${HELPER_HOST}`)
}

/** True when a helper for this project answers on the port (helper.json can outlive a crash). */
async function answersFor(port: number, projectId: string): Promise<boolean> {
  try {
    const response = await fetch(`http://${HELPER_HOST}:${port}/health`, { signal: AbortSignal.timeout(1000) })
    const body = (await response.json()) as { name?: unknown; projectId?: unknown }
    return body.name === HELPER_NAME && body.projectId === projectId
  } catch {
    return false
  }
}

function requestPath(req: IncomingMessage): string {
  return (req.url ?? '/').split('?', 1)[0]!
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(text)
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
