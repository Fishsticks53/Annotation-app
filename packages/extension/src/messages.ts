// Messages between the side panel and the service worker, over a long-lived
// chrome.runtime port named "panel".

import type { HelperHealth, ResolvedLocation } from './helper-client.ts'

export const PANEL_PORT = 'panel'

export type ConnectionStatus =
  | { kind: 'checking' }
  /** No stored pairing. `helpers` lists helpers that answered on the helper ports. */
  | { kind: 'unpaired'; helpers: HelperHealth[] }
  | { kind: 'connected'; projectName: string; port: number }
  /** Paired, but the helper did not answer. */
  | { kind: 'offline'; projectName: string; message: string }

export type PanelRequest =
  | { type: 'refresh' }
  | { type: 'pair'; port: number; code: string }
  | { type: 'unpair' }
  | { type: 'resolve'; stamp: string }

export type PanelRequestMessage = PanelRequest & { requestId: number }

export type WorkerMessage =
  | { type: 'status'; status: ConnectionStatus }
  | { type: 'reply'; requestId: number; ok: true; result?: ResolvedLocation }
  | { type: 'reply'; requestId: number; ok: false; error: string }
