import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { readStateJson, removeStateFile, writeStateFile } from './state.ts'

/** A pairing code is valid for 5 minutes (spec: Communication and security). */
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000

/** Wrong guesses allowed before the current code is thrown away. */
export const MAX_CODE_ATTEMPTS = 5

const PAIRING_FILE = 'pairing.json'

/** Stored in .annotate/pairing.json. Only a hash of the token is kept. */
export interface PairingRecord {
  extensionOrigin: string
  tokenSha256: string
  pairedAt: string
}

interface ActiveCode {
  code: string
  expiresAt: number
  attemptsLeft: number
}

export type TradeResult =
  | { ok: true; token: string }
  | { ok: false; reason: 'already-paired' | 'no-code' | 'expired' | 'wrong-code' | 'too-many-attempts' }

/**
 * Pairing between one browser extension and this project's helper.
 *
 * The helper shows a 6-digit code. The extension trades it once for a random
 * token, which it keeps; the helper keeps only the token's hash and the
 * extension's origin, so later connections from any other origin are refused.
 */
export class PairingManager {
  #root: string
  #now: () => number
  #record: PairingRecord | null = null
  #code: ActiveCode | null = null

  constructor(root: string, options: { now?: () => number } = {}) {
    this.#root = root
    this.#now = options.now ?? Date.now
  }

  async load(): Promise<void> {
    const record = await readStateJson<PairingRecord>(this.#root, PAIRING_FILE)
    this.#record = isPairingRecord(record) ? record : null
  }

  get paired(): PairingRecord | null {
    return this.#record
  }

  /** Issues a fresh code, replacing any earlier one. */
  newCode(): { code: string; expiresAt: number } {
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0')
    const expiresAt = this.#now() + PAIRING_CODE_TTL_MS
    this.#code = { code, expiresAt, attemptsLeft: MAX_CODE_ATTEMPTS }
    return { code, expiresAt }
  }

  /** The current code, or null when there is none or it has expired. */
  activeCode(): { code: string; expiresAt: number } | null {
    if (!this.#code || this.#now() >= this.#code.expiresAt) return null
    return { code: this.#code.code, expiresAt: this.#code.expiresAt }
  }

  /** Trades a code for a token. A code works once; wrong guesses use up attempts. */
  async trade(code: string, extensionOrigin: string): Promise<TradeResult> {
    if (this.#record) return { ok: false, reason: 'already-paired' }
    const active = this.#code
    if (!active) return { ok: false, reason: 'no-code' }
    if (this.#now() >= active.expiresAt) {
      this.#code = null
      return { ok: false, reason: 'expired' }
    }
    if (!safeEqual(normalizeCode(code), active.code)) {
      active.attemptsLeft--
      if (active.attemptsLeft <= 0) {
        this.#code = null
        return { ok: false, reason: 'too-many-attempts' }
      }
      return { ok: false, reason: 'wrong-code' }
    }

    this.#code = null
    const token = randomBytes(32).toString('base64url')
    const record: PairingRecord = {
      extensionOrigin,
      tokenSha256: sha256(token),
      pairedAt: new Date(this.#now()).toISOString(),
    }
    await writeStateFile(this.#root, PAIRING_FILE, `${JSON.stringify(record, null, 2)}\n`, true)
    this.#record = record
    return { ok: true, token }
  }

  /** True when the token and origin match the stored pairing. */
  verify(token: string, extensionOrigin: string): boolean {
    const record = this.#record
    if (!record || typeof token !== 'string' || token.length === 0) return false
    return record.extensionOrigin === extensionOrigin && safeEqual(sha256(token), record.tokenSha256)
  }

  /** Revokes the pairing and any pending code. */
  async unpair(): Promise<boolean> {
    const had = this.#record !== null
    this.#record = null
    this.#code = null
    await removeStateFile(this.#root, PAIRING_FILE)
    return had
  }
}

/** Accepts "123456", "123 456" or "123-456". */
function normalizeCode(code: string): string {
  return typeof code === 'string' ? code.replace(/[\s-]/g, '') : ''
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function isPairingRecord(value: unknown): value is PairingRecord {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.extensionOrigin === 'string' &&
    typeof record.tokenSha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(record.tokenSha256) &&
    typeof record.pairedAt === 'string'
  )
}
