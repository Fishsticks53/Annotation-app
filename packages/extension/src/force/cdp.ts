// Talks to Chrome's DevTools Protocol through chrome.debugger to force CSS
// states on elements. The chrome.debugger calls come in through DebuggerApi,
// so this runs in Node tests against a stand-in.
//
// Forced states live in the page's inspector agent and are tied to the
// element, so they last until the debugger detaches or the element is
// replaced. DOM.getDocument may hand out new node ids and drop earlier
// bindings, so every apply sets the states of every forced element again.

import { FORCE_ATTR, isToken, type ForcedElement } from './states.ts'

export interface DebuggerApi {
  attach(tabId: number): Promise<void>
  detach(tabId: number): Promise<void>
  send(tabId: number, method: string, params?: Record<string, unknown>): Promise<unknown>
}

export interface ApplyResult {
  /** Tokens whose element was found and had its states set. */
  applied: string[]
  /** Tokens with no element on the page any more. */
  missing: string[]
}

export class StateForcer {
  /** The document's node id per tab, from the last DOM.getDocument. */
  private readonly roots = new Map<number, number>()
  private readonly api: DebuggerApi

  constructor(api: DebuggerApi) {
    this.api = api
  }

  /** Attaches to the tab and turns on the DOM and CSS domains that forcing needs. */
  async start(tabId: number): Promise<void> {
    this.roots.delete(tabId)
    await this.api.attach(tabId)
    try {
      await this.api.send(tabId, 'DOM.enable')
      await this.api.send(tabId, 'CSS.enable')
    } catch (error) {
      await this.api.detach(tabId).catch(() => {})
      throw error
    }
  }

  /** Detaches. A tab that is already detached counts as done. */
  async stop(tabId: number): Promise<void> {
    this.roots.delete(tabId)
    try {
      await this.api.detach(tabId)
    } catch (error) {
      if (!/not attached/i.test(error instanceof Error ? error.message : String(error))) throw error
    }
  }

  /** Called when Chrome detaches or the document changes: node ids from before are no good. */
  forget(tabId: number): void {
    this.roots.delete(tabId)
  }

  /**
   * Sets each element's forced states, and clears them on `cleared` (elements
   * that just left the list). Elements are found by their FORCE_ATTR token.
   */
  async apply(tabId: number, elements: readonly ForcedElement[], cleared: readonly string[] = []): Promise<ApplyResult> {
    const result: ApplyResult = { applied: [], missing: [] }
    const wanted: Array<{ token: string; states: string[] }> = [
      ...cleared.filter(isToken).map((token) => ({ token, states: [] as string[] })),
      ...elements.filter((e) => isToken(e.token)).map((e) => ({ token: e.token, states: e.states.map((s) => s.slice(1)) })),
    ]
    if (wanted.length === 0) return result

    let root = await this.root(tabId, false)
    for (const { token, states } of wanted) {
      let nodeId: number
      try {
        nodeId = await this.find(tabId, root, token)
      } catch {
        // The document was replaced since the root was read: read it again once.
        root = await this.root(tabId, true)
        nodeId = await this.find(tabId, root, token)
      }
      if (!nodeId) {
        if (states.length > 0) result.missing.push(token)
        continue
      }
      await this.api.send(tabId, 'CSS.forcePseudoState', { nodeId, forcedPseudoClasses: states })
      if (states.length > 0) result.applied.push(token)
    }
    return result
  }

  private async root(tabId: number, fresh: boolean): Promise<number> {
    const cached = this.roots.get(tabId)
    if (cached !== undefined && !fresh) return cached
    const answer = (await this.api.send(tabId, 'DOM.getDocument', { depth: 0 })) as { root?: { nodeId?: unknown } } | undefined
    const nodeId = answer?.root?.nodeId
    if (typeof nodeId !== 'number') throw new Error('DOM.getDocument returned no document.')
    this.roots.set(tabId, nodeId)
    return nodeId
  }

  private async find(tabId: number, root: number, token: string): Promise<number> {
    const answer = (await this.api.send(tabId, 'DOM.querySelector', { nodeId: root, selector: `[${FORCE_ATTR}="${token}"]` })) as
      | { nodeId?: unknown }
      | undefined
    return typeof answer?.nodeId === 'number' ? answer.nodeId : 0
  }
}

