// The annotation as the extension sees it. Mirrors Annotation in
// @annotate/helper (src/queue.ts); the extension keeps its own copy so its
// build does not depend on the helper package.

import type { OwnerCandidate } from '../content/owners.ts'
import type { Anchor } from './anchors.ts'

export type AnnotationStatus = 'draft' | 'open' | 'in_progress' | 'done' | 'failed'

export interface ProposedChange {
  kind: 'class' | 'text'
  before: string | null
  after: string | null
}

export interface PayloadStyle {
  prop: string
  value: string
  from: {
    type: 'tailwind' | 'rule' | 'inline' | 'inherited' | 'default'
    class: string | null
    variant: string | null
    token: string | null
    selector: string | null
    sheet: string | null
  }
}

/** What queue.add takes. */
export interface AddParams {
  id: string
  status: 'open'
  request: { text: string }
  page: { url: string; route: string; viewport: { width: number; height: number }; theme: 'light' | 'dark' | null }
  targets: Array<{
    tag: string
    text: string | null
    anchor: Anchor
    /** Where each parent component was rendered, as the page reported it. The helper checks these. */
    owners?: OwnerCandidate[]
    state: { pseudo: string[]; breakpoint: string | null; disabled: boolean }
    styles: PayloadStyle[]
    proposed: ProposedChange[]
  }>
}

/** The parts of a stored annotation the side panel shows and the extension caches. */
export interface AnnotationSummary {
  id: string
  status: AnnotationStatus
  createdAt: string
  updatedAt: string
  rev: number
  page: { url: string; route: string }
  request: { text: string; followUps: Array<{ text: string; at: string }> }
  targets: Array<{
    tag: string
    text: string | null
    source: { file: string; line: number; column: number; grade: string; component: string | null } | null
    anchor: Anchor
  }>
  lease: { by: string; until: string } | null
  result: { summary: string; filesChanged: string[]; note: string | null } | null
}

/** A change waiting to reach the helper. Each carries the id that makes a retry a no-op. */
export type OutboxOp =
  | { kind: 'add'; id: string; params: AddParams; at: number }
  | { kind: 'update'; id: string; update: { opId: string; action: 'reopen' | 'edit'; text: string }; at: number }
  | { kind: 'remove'; id: string; at: number }

export interface QueueItem {
  annotation: AnnotationSummary
  /** Set while a change to this annotation has not reached the helper yet. */
  pending: OutboxOp['kind'] | null
}

/** A change the helper refused for good, kept so the panel can say why. */
export interface SyncFailure {
  id: string
  kind: OutboxOp['kind']
  message: string
  at: number
}

export interface QueueView {
  projectId: string
  items: QueueItem[]
  /** True when the list came from the helper just now; false when it is the cached copy. */
  live: boolean
  /** When the list was last read from the helper. */
  syncedAt: number | null
  /** Changes not yet sent. */
  pending: number
  failures: SyncFailure[]
  /** Files in .annotate/annotations the helper could not read. */
  skipped: number
}
