// Messages between the extension's parts:
// - side panel <-> service worker, over a long-lived chrome.runtime port named "panel"
// - content script <-> service worker, over chrome.runtime / chrome.tabs messages

import type { HelperHealth, ResolvedLocation } from './helper-client.ts'
import type { Grade } from './content/layers.ts'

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
  tag: string
  /** The element's own `data-ann-loc`, or the nearest stamped ancestor's. Null when neither exists. */
  stamp: string | null
  /** True when the stamp is on the element itself. */
  ownStamp: boolean
  /** Tag of the ancestor the stamp came from, when it is not the element's own. */
  stampedTag: string | null
  width: number
  height: number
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
}

/** Everything the side panel shows for one tab. */
export interface TabState {
  page: PageState
  selection: Selection | null
}

export const EMPTY_TAB_STATE: TabState = { page: { inspecting: false, frozen: false }, selection: null }

export type PanelRequest =
  | { type: 'refresh' }
  | { type: 'pair'; port: number; code: string }
  | { type: 'unpair' }
  | { type: 'get-tab'; tabId: number }
  | { type: 'inspect'; tabId: number; on: boolean }
  | { type: 'freeze'; tabId: number; on: boolean }
  | { type: 'clear'; tabId: number }
  | { type: 'retry'; tabId: number }

export type PanelRequestMessage = PanelRequest & { requestId: number }

export type WorkerMessage =
  | { type: 'status'; status: ConnectionStatus }
  | { type: 'tab-state'; tabId: number; state: TabState }
  | { type: 'reply'; requestId: number; ok: true; result?: unknown }
  | { type: 'reply'; requestId: number; ok: false; error: string }

/** Content script to service worker. */
export type ContentMessage =
  /** Sent when the content script starts, so state left from the previous page is dropped. */
  | { type: 'page-ready' }
  | { type: 'page-state'; state: PageState }
  | { type: 'picked'; element: PickedElement }

/** Service worker to content script. Each one is answered with the page's PageState. */
export type ContentCommand =
  | { type: 'set-inspect'; on: boolean }
  | { type: 'toggle-inspect' }
  | { type: 'set-freeze'; on: boolean }
  /** Turns freeze on or off. Turning it on also turns the picker on. */
  | { type: 'toggle-freeze' }
  | { type: 'clear-selection' }
  | { type: 'get-state' }
