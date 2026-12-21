// Messages between the extension's parts:
// - side panel <-> service worker, over a long-lived chrome.runtime port named "panel"
// - content script <-> service worker, over chrome.runtime / chrome.tabs messages

import type { ClassOp, ElementChange } from './edit/model.ts'
import type { EditScope } from './edit/scope.ts'
import type { VerifyExpectation, VerifyResult } from './edit/verify.ts'
import type { HelperHealth, ResolvedLocation, UsageSite } from './helper-client.ts'
import type { OwnerCandidate } from './content/owners.ts'
import type { Grade } from './content/layers.ts'
import type { StyleReport } from './styles/report.ts'
import type { Anchor, AnchorState } from './queue/anchors.ts'
import type { ProposedChange, QueueView } from './queue/types.ts'
import { FORCE_OFF, type ForceableState, type ForceState } from './force/states.ts'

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
  /** The helper's history id for a save, or the undo's own id, so the panel can tell edits apart. */
  id: string
  kind: 'saved' | 'undone'
  file: string
  line: number
  before: string
  after: string
  /** Time to write, for saves. */
  ms: number | null
  /** Where a save went: this use, the component, or a theme token. */
  scope: EditScope | null
  /** True while the page is being read again to check the save. */
  checking: boolean
  /** What the check after the save found. Null before it runs, and for undos. */
  verify: VerifyResult | null
}

/** The answer to an edit or undo request. A refusal is an answer, not an error, so its reason reaches the panel. */
export type EditOutcome = { ok: true; edit: LastEdit } | { ok: false; reason: string; message: string }

/** What the page previews while an edit is being drafted. */
export interface EditPreview {
  ops: ClassOp[]
  text: string | null
  /** Which elements show it: every element from the same line (the component), or only the picked one (this use). Defaults to line. */
  targets?: 'line' | 'selected'
  /** Theme values to show on the page, set on :root (the token scope). */
  tokens?: Record<string, string>
}

/** A usage site to write to, as the helper's usageTarget read it. */
export interface UsageTargetRef {
  file: string
  line: number
  column: number
  fileHash: string
}

/** Everything the side panel shows for one tab. */
export interface TabState {
  page: PageState
  selection: Selection | null
  /** The page's route, which annotations are filed under. Null until the tab has been looked at. */
  route: string | null
  /** Whether each annotation made on this route was found on the page again, by annotation id. */
  anchors: Record<string, AnchorState>
  /** State preview: whether Chrome's debugger is attached, and which elements have forced states. */
  force: ForceState
}

export const EMPTY_TAB_STATE: TabState = { page: { inspecting: false, frozen: false }, selection: null, route: null, anchors: {}, force: FORCE_OFF }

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
  /**
   * Saves a change to the selected element's source, at the element itself or,
   * with a target, at its usage site. Answered with an EditOutcome; the check
   * against `expect` runs after and lands in the selection's lastEdit.
   */
  | { type: 'apply-edit'; tabId: number; change: ElementChange; target?: UsageTargetRef | null; expect?: VerifyExpectation | null }
  /** Changes theme token values in one stylesheet. Answered with an EditOutcome. */
  | {
      type: 'apply-token-edit'
      tabId: number
      file: string
      changes: Array<{ name: string; from: string; to: string }>
      expect?: VerifyExpectation | null
    }
  /** Reads the selected element's usage site for writing. Answered with { target, error }. */
  | { type: 'usage-target'; tabId: number }
  /** Asks the helper where theme tokens are defined. Answered with TokenLookup[]. */
  | { type: 'theme-lookup'; names: string[] }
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
  /** Attaches Chrome's debugger to the tab so states can be forced. Chrome shows its warning bar while attached. */
  | { type: 'force-start'; tabId: number }
  /** Clears every forced state and detaches the debugger. */
  | { type: 'force-stop'; tabId: number }
  /** Forces a state on the selected element, or stops forcing it. */
  | { type: 'force-state'; tabId: number; state: ForceableState; on: boolean }
  /** Stops forcing every state on one element, by its token. */
  | { type: 'force-clear'; tabId: number; token: string }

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
  /** A forced element was replaced by a hot reload and the new one carries its token, so its states need setting again. */
  | { type: 'force-moved' }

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
  /** Reads the selected element again until it shows the expectation or time runs out. Answered with a VerifyResult. */
  | { type: 'verify-edit'; expect: VerifyExpectation }
  /** Marks the selected element with a state preview token. Answered with { tag, stamp } or null when nothing is selected. */
  | { type: 'force-mark'; token: string }
  /** Takes state preview tokens off the page. With no tokens, takes all of them off. */
  | { type: 'force-unmark'; tokens?: string[] }
  /** Answered with the state preview token on the selected element, or null. */
  | { type: 'force-which' }
