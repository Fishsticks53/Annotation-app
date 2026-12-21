// Shape checks for what crosses between the extension's parts during a
// check after an edit: the expectation the panel sends, and the result the
// content script reports. The result is built from the page, so it is only
// ever shown, and it is cut to a size the panel can show.

import type { VerifyCheck, VerifyExpectation, VerifyResult, VerifyStatus } from './verify.ts'

const STATUSES: ReadonlySet<VerifyStatus> = new Set(['verified', 'mismatch', 'timeout', 'lost'])
const MAX_ITEMS = 40
const MAX_TEXT = 400

export function sanitizeExpectation(raw: unknown): VerifyExpectation | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  const scope = value.scope === 'usage' || value.scope === 'definition' || value.scope === 'token' ? value.scope : null
  if (!scope) return null
  const classes = (list: unknown) =>
    Array.isArray(list) ? list.filter((c): c is string => typeof c === 'string' && c.length > 0 && c.length <= 200).slice(0, MAX_ITEMS) : []
  const tokens = Array.isArray(value.tokens)
    ? value.tokens
        .filter(
          (t): t is { name: string; value: string } =>
            typeof t === 'object' && t !== null && typeof t.name === 'string' && /^--[A-Za-z0-9_-]{1,100}$/.test(t.name) && typeof t.value === 'string' && t.value.length <= 200,
        )
        .slice(0, 20)
        .map((t) => ({ name: t.name, value: t.value }))
    : []
  return {
    scope,
    present: classes(value.present),
    absent: classes(value.absent),
    text: typeof value.text === 'string' ? value.text.slice(0, 2000) : null,
    tokens,
  }
}

export function sanitizeVerifyResult(raw: unknown): VerifyResult | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.status !== 'string' || !STATUSES.has(value.status as VerifyStatus)) return null
  const checks: VerifyCheck[] = Array.isArray(value.checks)
    ? value.checks
        .filter((c): c is { ok: boolean; label: string } => typeof c === 'object' && c !== null && typeof c.ok === 'boolean' && typeof c.label === 'string')
        .slice(0, MAX_ITEMS)
        .map((c) => ({ ok: c.ok, label: c.label.slice(0, MAX_TEXT) }))
    : []
  return {
    status: value.status as VerifyStatus,
    checks,
    summary: typeof value.summary === 'string' ? value.summary.slice(0, MAX_TEXT) : '',
  }
}
