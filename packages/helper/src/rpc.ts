/** JSON-RPC 2.0 error codes used by the helper. */
export const RpcErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  /** The connection has not paired or said hello with a valid token. */
  Unauthorized: -32001,
  /** The pairing code was wrong, expired or used up. `data.reason` says which. */
  PairingFailed: -32002,
  /** The stamp could not be resolved. `data.reason` is a ResolveErrorCode. */
  ResolveFailed: -32010,
  /** An edit was refused or could not be written. `data.reason` says why. */
  EditFailed: -32020,
  /** A queue call was refused. `data.reason` is a QueueErrorCode. */
  QueueFailed: -32030,
} as const

export type RpcId = string | number | null

export interface RpcRequest {
  jsonrpc: '2.0'
  id?: RpcId
  method: string
  params?: unknown
}

export class RpcError extends Error {
  readonly code: number
  readonly data: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}

/** Parses one incoming message. Batches are not used by the extension and are refused. */
export function parseRequest(raw: string): RpcRequest {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new RpcError(RpcErrorCode.ParseError, 'Message is not valid JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RpcError(RpcErrorCode.InvalidRequest, 'Expected a single JSON-RPC 2.0 request object')
  }
  const request = value as Record<string, unknown>
  const id = request.id
  if (
    request.jsonrpc !== '2.0' ||
    typeof request.method !== 'string' ||
    (id !== undefined && id !== null && typeof id !== 'string' && typeof id !== 'number')
  ) {
    throw new RpcError(RpcErrorCode.InvalidRequest, 'Expected a JSON-RPC 2.0 request object')
  }
  return request as unknown as RpcRequest
}

export function resultMessage(id: RpcId, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result })
}

/** A JSON-RPC notification: no id, no reply expected. */
export function notificationMessage(method: string, params: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', method, params })
}

export function errorMessage(id: RpcId, error: RpcError): string {
  const body: { code: number; message: string; data?: unknown } = { code: error.code, message: error.message }
  if (error.data !== undefined) body.data = error.data
  return JSON.stringify({ jsonrpc: '2.0', id, error: body })
}

/** Reads a string field from params that must be an object. */
export function stringParam(params: unknown, name: string): string {
  const value = typeof params === 'object' && params !== null ? (params as Record<string, unknown>)[name] : undefined
  if (typeof value !== 'string') throw new RpcError(RpcErrorCode.InvalidParams, `params.${name} must be a string`)
  return value
}
