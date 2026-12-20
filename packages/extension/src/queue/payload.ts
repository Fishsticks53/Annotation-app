// Builds what queue.add takes from the selection the panel shows. Kept free of
// chrome.* APIs for tests.

import type { ClassOp } from '../edit/model.ts'
import type { StyleEntry, StyleReport } from '../styles/report.ts'
import type { OwnerCandidate } from '../content/owners.ts'
import type { Anchor } from './anchors.ts'
import type { AddParams, AnnotationStatus, AnnotationSummary, PayloadStyle, ProposedChange } from './types.ts'

const MAX_STYLES = 200
const STATUSES = new Set<string>(['draft', 'open', 'in_progress', 'done', 'failed'])

/** What the content script reports about the selected element when an annotation is added. */
export interface Described {
  pickId: number
  url: string
  viewport: { width: number; height: number }
  tag: string
  text: string | null
  disabled: boolean
  anchor: Anchor
}

/** Checks the content script's answer. It was read from the page, so every field is typed and cut to size. */
export function sanitizeDescribed(raw: unknown): Described | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  const anchor = typeof value.anchor === 'object' && value.anchor !== null ? (value.anchor as Record<string, unknown>) : null
  const viewport = typeof value.viewport === 'object' && value.viewport !== null ? (value.viewport as Record<string, unknown>) : {}
  if (!anchor || typeof value.url !== 'string' || typeof value.tag !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value.tag)) return null
  const stamp = typeof anchor.stamp === 'string' && anchor.stamp.length > 0 && anchor.stamp.length <= 1024 ? anchor.stamp : null
  return {
    pickId: whole(value.pickId),
    url: value.url.slice(0, 2000),
    viewport: { width: whole(viewport.width), height: whole(viewport.height) },
    tag: value.tag,
    text: typeof value.text === 'string' && value.text.trim() ? value.text.replace(/\s+/g, ' ').trim().slice(0, 500) : null,
    disabled: value.disabled === true,
    anchor: {
      stamp,
      own: stamp !== null && anchor.own === true,
      nth: whole(anchor.nth),
      selector: typeof anchor.selector === 'string' ? anchor.selector.slice(0, 1000) : '',
      fingerprint: typeof anchor.fingerprint === 'string' ? anchor.fingerprint.slice(0, 200) : '',
    },
  }
}

export function buildAddParams(input: {
  id: string
  text: string
  route: string
  described: Described
  styles: StyleReport | null
  proposed: ProposedChange[]
  /** Owner-stack frames from the page. The helper checks them and fills source.usage from those it keeps. */
  owners?: OwnerCandidate[]
}): AddParams {
  const { described, styles } = input
  return {
    id: input.id,
    status: 'open',
    request: { text: input.text.trim() },
    page: { url: described.url, route: input.route, viewport: described.viewport, theme: styles?.state.colorScheme ?? null },
    targets: [
      {
        tag: described.tag,
        text: described.text,
        anchor: described.anchor,
        owners: input.owners ?? [],
        state: {
          pseudo: styles?.state.active ?? [],
          breakpoint: styles?.viewport.breakpoint ?? null,
          disabled: described.disabled,
        },
        styles: stylesForPayload(styles),
        proposed: input.proposed,
      },
    ],
  }
}

/** Each property with a known source, as the payload format writes it: the value now and where it comes from. */
export function stylesForPayload(report: StyleReport | null): PayloadStyle[] {
  if (!report) return []
  const sheet = (index: number) => (index >= 0 ? (report.sheets[index]?.label ?? null) : null)
  const from = (entry: StyleEntry, type: PayloadStyle['from']['type'], token: string | null): PayloadStyle['from'] => ({
    type,
    class: entry.source.className,
    variant: entry.source.variants.length > 0 ? entry.source.variants.join(':') : null,
    token,
    selector: entry.source.selector,
    sheet: sheet(entry.source.sheet),
  })
  const out: PayloadStyle[] = []
  for (const property of report.properties) {
    const token = property.tokens[0] ?? null
    if (property.winner) {
      out.push({ prop: property.property, value: property.computed, from: from(property.winner, property.winner.source.kind, token) })
    } else if (property.inheritedFrom) {
      out.push({ prop: property.property, value: property.computed, from: from(property.inheritedFrom.entry, 'inherited', token) })
    }
    if (out.length >= MAX_STYLES) break
  }
  return out
}

/** The class and text changes drafted in the edit panel, as the agent's starting point. */
export function proposedFromDraft(ops: readonly ClassOp[], text: { from: string; to: string } | null): ProposedChange[] {
  const out: ProposedChange[] = ops.map((op) =>
    op.op === 'add'
      ? { kind: 'class', before: null, after: op.class }
      : op.op === 'remove'
        ? { kind: 'class', before: op.class, after: null }
        : { kind: 'class', before: op.from, after: op.to },
  )
  if (text) out.push({ kind: 'text', before: text.from, after: text.to })
  return out
}

/** Cuts a stored annotation down to what the panel shows, for the cache in chrome.storage.local. */
export function summarize(raw: unknown): AnnotationSummary | null {
  if (typeof raw !== 'object' || raw === null) return null
  const a = raw as Record<string, any>
  if (typeof a.id !== 'string' || !STATUSES.has(a.status) || typeof a.request?.text !== 'string' || !Array.isArray(a.targets)) return null
  return {
    id: a.id,
    status: a.status as AnnotationStatus,
    createdAt: String(a.createdAt ?? ''),
    updatedAt: String(a.updatedAt ?? a.createdAt ?? ''),
    rev: typeof a.rev === 'number' ? a.rev : 0,
    page: { url: String(a.page?.url ?? ''), route: String(a.page?.route ?? '/') },
    request: {
      text: a.request.text,
      followUps: Array.isArray(a.request.followUps)
        ? a.request.followUps.filter((f: any) => typeof f?.text === 'string').map((f: any) => ({ text: f.text, at: String(f.at ?? '') }))
        : [],
    },
    targets: a.targets.slice(0, 20).map((t: any) => ({
      tag: String(t?.tag ?? ''),
      text: typeof t?.text?.quoted === 'string' ? t.text.quoted : typeof t?.text === 'string' ? t.text : null,
      source:
        t?.source && typeof t.source.file === 'string'
          ? {
              file: t.source.file,
              line: Number(t.source.line) || 0,
              column: Number(t.source.column) || 0,
              grade: String(t.source.grade ?? ''),
              component: typeof t.source.component === 'string' ? t.source.component : null,
            }
          : null,
      anchor: {
        stamp: typeof t?.anchor?.stamp === 'string' ? t.anchor.stamp : null,
        own: t?.anchor?.own === true,
        nth: Number(t?.anchor?.nth) || 0,
        selector: String(t?.anchor?.selector ?? ''),
        fingerprint: String(t?.anchor?.fingerprint ?? ''),
      },
    })),
    lease: a.lease && typeof a.lease.until === 'string' ? { by: String(a.lease.by ?? ''), until: a.lease.until } : null,
    result:
      a.result && typeof a.result.summary === 'string'
        ? {
            summary: a.result.summary,
            filesChanged: Array.isArray(a.result.filesChanged) ? a.result.filesChanged.map(String) : [],
            note: typeof a.result.note === 'string' ? a.result.note : null,
          }
        : null,
  }
}

function whole(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(Math.round(value), 100_000)) : 0
}
