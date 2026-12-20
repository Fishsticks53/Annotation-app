// Checks what a content script sends before the service worker uses it. The
// values come from the page's DOM, which page code controls, so they are
// bounded and type-checked here. Kept free of chrome.* APIs for tests.

import type { PageState, PickedElement } from './messages.ts'

const MAX_STAMP_LENGTH = 1024
const TAG = /^[a-z][a-z0-9-]{0,63}$/

export function sanitizePicked(raw: unknown): PickedElement | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  const tag = typeof value.tag === 'string' ? value.tag.toLowerCase() : ''
  if (!TAG.test(tag)) return null

  let stamp: string | null = null
  if (typeof value.stamp === 'string' && value.stamp.length > 0 && value.stamp.length <= MAX_STAMP_LENGTH) {
    stamp = value.stamp
  }
  const ownStamp = stamp !== null && value.ownStamp === true
  const stampedTag =
    stamp !== null && !ownStamp && typeof value.stampedTag === 'string' && TAG.test(value.stampedTag.toLowerCase())
      ? value.stampedTag.toLowerCase()
      : null

  const pickId = typeof value.pickId === 'number' && Number.isSafeInteger(value.pickId) && value.pickId >= 0 ? value.pickId : 0
  const instances =
    ownStamp && typeof value.instances === 'number' && Number.isSafeInteger(value.instances) ? Math.max(1, Math.min(value.instances, 10_000)) : 0
  return { pickId, tag, stamp, ownStamp, stampedTag, width: size(value.width), height: size(value.height), instances }
}

export function sanitizePageState(raw: unknown): PageState | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.inspecting !== 'boolean' || typeof value.frozen !== 'boolean') return null
  return { inspecting: value.inspecting, frozen: value.frozen }
}

/** Only plain http pages on localhost or 127.0.0.1 can be inspected (the extension's host permissions). */
export function isInspectableUrl(url: string | undefined): boolean {
  if (!url) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  } catch {
    return false
  }
}

function size(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(Math.round(value), 100_000)) : 0
}
