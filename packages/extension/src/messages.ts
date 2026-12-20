// Messages between the extension's parts:
// - side panel <-> service worker, over a long-lived chrome.runtime port named "panel"
// - content script <-> service worker, over chrome.runtime / chrome.tabs messages

import type { ClassOp, ElementChange } from './edit/model.ts'
import type { HelperHealth, ResolvedLocation, UsageSite } from './helper-client.ts'
import type { OwnerCandidate } from './content/owners.ts'
import type { Grade } from './content/layers.ts'
import type { StyleReport } from './styles/report.ts'
import type { Anchor, AnchorState } from './queue/anchors.ts'
import type { ProposedChange, QueueView } from './queue/types.ts'

export const PANEL_PORT = 'panel'

export type ConnectionStatus =
  | { kind: 'checking' }
  /** No stored pairing. `helpers` lists helpers that answered on the helper ports. */
  | { kind: 'unpaired'; helpers: HelperHealth[] }
  | { kind: 'connected'; projectName: string; port: number }
  /** Paired, but the helper did not answer. */
  | { kind: 'offline'; projectName: string; message: string }

/**
 * What the content script reports about a picked element. It is read from the
 * page, which could forge any of it, so it is used for display and for asking
 * the helper, which checks the stamp against the files on disk.
 */
export interface PickedElement {
  /** Counts picks in the page, so a late style update for an older pick is dropped. */
  pickId: number
  tag: string
  /** The element's own `data-ann-loc`, or the nearest stamped ancestor's. Null when neither exists. */
  stamp: string | null
  /** True when the stamp is on the element itself. */
  ownStamp: boolean
  /** Tag of the ancestor the stamp came from, when it is not the element's own. */
  stampedTag: string | null
  /**
   * Where the stamp was found: on the element, on a DOM ancestor, or up the
   * React tree (an element a library portaled elsewhere in the DOM). Null when none.
   */
  stampVia: 'element' | 'ancestor' | 'react' | null
  width: number
  height: number
  /** How many elements on the page carry the same stamp (0 without an own stamp). Saving an edit changes all of them. */
  instances: number
}

/** Whether the picker is on in a tab, and whether the page is frozen. */
export interface PageState {
  inspecting: boolean
  frozen: boolean
}

/** Where the helper placed the picked element, with the grade adjusted for an ancestor stamp. */
export type SelectedLocation = Omit<ResolvedLocation, 'grade'> & { grade: Grade }

export interface Selection {
  element: PickedElement
  pickedAt: number
  /** Set once the helper has resolved the stamp. */
  location: SelectedLocation | null
  /** Why there is no location, when there is none and the lookup finished. */
  error: string | null
  resolving: boolean
  /** Where each style comes from. Read again when the element's state, the viewport or the page's CSS changes. */
  styles: StyleReport | null
  /** Why the styles could not be read, when they could not. */
  stylesError: string | null
  /** The last edit saved or undone while this element was selected. */
  lastEdit: LastEdit | null
  /** Where each parent component was rendered, as the page reported it. Unchecked; sent to the helper to check. */
  owners: OwnerCandidate[] | null
  /** The owner frames the helper checked, nearest first. The first is the usage site. Null until asked. */
  usage: { chain: UsageSite[]; error: string | null } | null
}

/** A saved or undone edit, for the panel to confirm. */
export interface LastEdit {
  kind: 'saved' | 'undone'
  file: string
  line: number
  before: string
  after: string
  /** Time to write, for saves. */
  ms: number | null
}

/** The answer to an edit or undo request. A refusal is an answer, not an error, so its reason reaches the panel. */
export type EditOutcome = { ok: true; edit: LastEdit } | { ok: false; reason: string; message: string }

/** What the page previews while an edit is being drafted. */
export interface EditPreview {
  ops: ClassOp[]
  text: string | null
}

/** Everything the side panel shows for one tab. */
export interface TabState {
  page: PageState
  selection: Selection | null
  /** The page's route, which annotations are filed under. Null until the tab has been looked at. */
  route: string | null
  /** Whether each annotation made on this route was found on the page again, by annotation id. */
  anchors: Record<string, AnchorState>
}

export const EMPTY_TAB_STATE: TabState = { page: { inspecting: false, frozen: false }, selection: null, route: null, anchors: {} }

/** The answer to a queue change. `sent` is false when it waits for the helper to come back. */
export type QueueOutcome = { ok: true; id: string; sent: boolean } | { ok: false; message: string }

export type PanelRequest =
  | { type: 'refresh' }
  | { type: 'pair'; port: number; code: string }
  | { type: 'unpair' }
  | { type: 'get-tab'; tabId: number }
  | { type: 'inspect'; tabId: number; on: boolean }
  | { type: 'freeze'; tabId: number; on: boolean }
  | { type: 'clear'; tabId: number }
  | { type: 'retry'; tabId: number }
  | { type: 'refresh-styles'; tabId: number }
  /** Saves a change to the selected element's source. Answered with an EditOutcome. */
  | { type: 'apply-edit'; tabId: number; change: ElementChange }
  /** Undoes the newest edit the helper wrote. Answered with an EditOutcome. */
  | { type: 'undo'; tabId: number }
  /** Shows a drafted change on the page, or takes it back when preview is null. */
  | { type: 'preview'; tabId: number; preview: EditPreview | null }
  /** Adds the selected element to the queue with the user's request. Answered with a QueueOutcome. */
  | { type: 'queue-add'; tabId: number; text: string; proposed: ProposedChange[] }
  /** Sends a done or failed annotation back to the queue with a follow-up. Answered with a QueueOutcome. */
  | { type: 'queue-reopen'; id: string; text: string }
  /** Answered with a QueueOutcome. */
  | { type: 'queue-remove'; id: string }
  /** Scrolls to an annotation's element and outlines it for a moment. */
  | { type: 'queue-show'; tabId: number; id: string }
  /** Looks for this route's annotations on the page again. */
  | { type: 'queue-track'; tabId: number }
  /** Sends waiting changes and reads the queue from the helper again. */
  | { type: 'queue-sync' }
  | { type: 'queue-dismiss' }

export type PanelRequestMessage = PanelRequest & { requestId: number }

export type WorkerMessage =
  | { type: 'status'; status: ConnectionStatus }
  | { type: 'tab-state'; tabId: number; state: TabState }
  /** The queue for the paired project, or null when not paired. */
  | { type: 'queue'; view: QueueView | null }
  | { type: 'reply'; requestId: number; ok: true; result?: unknown }
  | { type: 'reply'; requestId: number; ok: false; error: string }

/** Content script to service worker. */
export type ContentMessage =
  /** Sent when the content script starts, so state left from the previous page is dropped. */
  | { type: 'page-ready' }
  | { type: 'page-state'; state: PageState }
  | { type: 'picked'; element: PickedElement; styles: StyleReport | null; stylesError: string | null }
  /** Where the picked element's parent components were rendered, mapped to project files. Unchecked. */
  | { type: 'owners'; pickId: number; owners: OwnerCandidate[] }
  /** The selected element's styles, read again after a hover change, resize, CSS hot reload or a request. */
  | { type: 'styles'; pickId: number; styles: StyleReport | null; stylesError: string | null }
  /** Whether each tracked annotation was found, sent whenever a result changes. */
  | { type: 'anchors'; results: Record<string, AnchorState> }

/** Service worker to content script. Each one is answered with the page's PageState, except describe. */
export type ContentCommand =
  | { type: 'set-inspect'; on: boolean }
  | { type: 'toggle-inspect' }
  | { type: 'set-freeze'; on: boolean }
  /** Turns freeze on or off. Turning it on also turns the picker on. */
  | { type: 'toggle-freeze' }
  | { type: 'clear-selection' }
  /** Reads the selected element's styles again and sends them as a "styles" message. */
  | { type: 'read-styles' }
  /** Shows a drafted edit on every element with the selected element's stamp. Page only; nothing is saved. */
  | { type: 'preview'; preview: EditPreview }
  /** Ends the preview. `restore` puts the page back; after a save the hot reload brings the real change instead. */
  | { type: 'end-preview'; restore: boolean }
  | { type: 'get-state' }
  /** Answered with what an annotation needs about the selected element (queue/payload.ts Described), or null. */
  | { type: 'describe' }
  /** Looks for these annotations' elements now and whenever the page changes, and reports with an "anchors" message. */
  | { type: 'track'; annotations: Array<{ id: string; anchor: Anchor }> }
  /** Scrolls to the element an anchor finds and outlines it for a moment. */
  | { type: 'show-annotation'; anchor: Anchor }
