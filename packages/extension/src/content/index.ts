// Content script: runs in each localhost tab, in the extension's isolated
// world. It draws the hover outline, cycles layers on Alt+click, freezes the
// page on request, and reports the picked element to the service worker.
//
// It starts at document_start so its window listeners are registered before
// the page's, which lets it stop the page from seeing clicks while picking.
// It is built as one classic script (see vite.config.ts), because Chrome does
// not load content scripts as ES modules.

import { previewClasses } from '../edit/model.ts'
import { domReady, evaluate, PENDING, type VerifyExpectation, type VerifyReading, type VerifyResult } from '../edit/verify.ts'
import type { ContentCommand, ContentMessage, EditPreview, PageState, PickedElement } from '../messages.ts'
import { anchorFor, documentAdapter, locate, type Anchor, type AnchorState } from '../queue/anchors.ts'
import type { Described } from '../queue/payload.ts'
import { collapseLayers, hoverLabel, isTransparent, nextLayer, type Box, type LayerInfo } from './layers.ts'
import { Overlay } from './overlay.ts'
import { closestStamped, mapOwners, sanitizeProbe, viteBase, type ProbeResult } from './owners.ts'
import { readStyles } from './provenance.ts'
import { FORCE_ATTR, isToken } from '../force/states.ts'

const STAMP_ATTR = 'data-ann-loc'
/** Set on <html> while picking, so the Vite plugin's Alt+click logger steps aside. */
const ACTIVE_ATTR = 'data-annotate-inspecting'
const LOADED_FLAG = '__annotateContentScript'
/** States whose change makes the selected element's styles worth reading again. */
const WATCHED_STATES = [':hover', ':active', ':focus', ':focus-visible', ':focus-within', ':disabled', ':checked']
const STYLES_DEBOUNCE_MS = 150
/** Annotations are looked for again this long after the page stops changing. */
const TRACK_DEBOUNCE_MS = 250
const FLASH_MS = 1600
/** How long the check after an edit waits for Vite's hot reload to show it, and how often it looks. */
const VERIFY_TIMEOUT_MS = 6000
const VERIFY_INTERVAL_MS = 150
const VERIFY_SETTLE_MS = 1500
/** Forced elements are looked for again this long after the page stops changing. */
const FORCE_CHECK_DEBOUNCE_MS = 100

type Flagged = typeof globalThis & { [LOADED_FLAG]?: boolean }

// The service worker may inject this file again into a tab that already has it.
if (!(globalThis as Flagged)[LOADED_FLAG]) {
  ;(globalThis as Flagged)[LOADED_FLAG] = true
  start()
}

function start(): void {
  const overlay = new Overlay()
  const pageStyle = document.createElement('style')
  pageStyle.setAttribute('data-annotate', 'picker')

  let inspecting = false
  let frozen = false
  let pointer: { x: number; y: number } | null = null
  let layers: Element[] = []
  let layerIndex = 0
  let selected: { element: Element; stamp: string | null; nth: number; pickId: number; states: string } | null = null
  let pickCount = 0
  /** What a drafted edit changed on the page, so it can be put back. */
  let previewed = new Map<Element, { className: string | null; text: { node: Text; value: string } | null }>()
  /** Theme values shown on :root while a token edit is drafted, with what the inline style held before. */
  let previewedTokens = new Map<string, { value: string; priority: string }>()
  /** The selected element's computed styles before a token preview first changed them, for the check after saving. */
  let tokenBaseline: Record<string, string> | null = null
  let verifying = 0
  let frame = 0
  let stylesTimer: ReturnType<typeof setTimeout> | null = null
  // Watches the selected element's class and style attributes, and the <head> for CSS hot reloads.
  const attributeObserver = new MutationObserver(() => scheduleStylesRead())
  const headObserver = new MutationObserver((records) => {
    if (records.some(isStyleChange)) scheduleStylesRead()
  })

  // Annotations made on this route, found again whenever the page changes (a
  // React render after load, a route change, a hot reload after an edit).
  let tracked: Array<{ id: string; anchor: Anchor }> = []
  let lastResults = ''
  let trackTimer: ReturnType<typeof setTimeout> | null = null
  const trackObserver = new MutationObserver(() => scheduleTrack())
  let flash: { element: Element; until: number } | null = null

  // State preview: elements marked with a token so the debugger can find them.
  // A hot reload can replace a marked element; the new one is found by its
  // stamp, marked again, and the service worker sets its states again.
  const forceMarks = new Map<string, { element: Element; stamp: string | null; nth: number }>()
  let forceTimer: ReturnType<typeof setTimeout> | null = null
  const forceObserver = new MutationObserver(() => scheduleForceCheck())

  const state = (): PageState => ({ inspecting, frozen })

  send({ type: 'page-ready' })

  chrome.runtime.onMessage.addListener((message: ContentCommand, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return
    switch (message?.type) {
      case 'set-inspect':
        setInspecting(message.on === true)
        break
      case 'toggle-inspect':
        setInspecting(!inspecting)
        break
      case 'set-freeze':
        setFrozen(message.on === true)
        break
      case 'toggle-freeze':
        setFrozen(!frozen)
        break
      case 'clear-selection':
        endPreview(true)
        tokenBaseline = null
        selected = null
        attributeObserver.disconnect()
        headObserver.disconnect()
        overlay.hideSelected()
        break
      case 'read-styles':
        sendStyles()
        break
      case 'preview':
        showPreview(message.preview)
        break
      case 'end-preview':
        endPreview(message.restore === true)
        break
      case 'get-state':
        break
      case 'describe':
        sendResponse(describe())
        return
      case 'track':
        setTracked(Array.isArray(message.annotations) ? message.annotations : [])
        break
      case 'show-annotation':
        showAnnotation(message.anchor)
        break
      case 'verify-edit':
        void verifyEdit(message.expect).then(sendResponse, () => sendResponse(null))
        return true
      case 'force-mark':
        sendResponse(markForced(message.token))
        return
      case 'force-which': {
        const element = currentSelected()
        const token = element?.getAttribute(FORCE_ATTR) ?? null
        sendResponse(token && forceMarks.get(token)?.element === element ? token : null)
        return
      }
      case 'force-unmark':
        unmarkForced(Array.isArray(message.tokens) ? message.tokens : null)
        break
      default:
        return
    }
    sendResponse(state())
  })

  // --- mode changes -------------------------------------------------------

  function setInspecting(on: boolean): void {
    if (on === inspecting) return
    inspecting = on
    if (on) {
      document.documentElement.setAttribute(ACTIVE_ATTR, '')
      overlay.mount()
      if (pointer) updateLayers(pointer.x, pointer.y)
    } else {
      frozen = false
      document.documentElement.removeAttribute(ACTIVE_ATTR)
      layers = []
      layerIndex = 0
      overlay.hideHover()
    }
    applyPageStyle()
    updateBanner()
    schedule()
    send({ type: 'page-state', state: state() })
  }

  function setFrozen(on: boolean): void {
    if (on && !inspecting) setInspecting(true)
    if (on === frozen) return
    frozen = on
    if (on) overlay.mount()
    applyPageStyle()
    updateBanner()
    send({ type: 'page-state', state: state() })
  }

  function applyPageStyle(): void {
    if (!inspecting) {
      pageStyle.remove()
      return
    }
    // A crosshair shows the picker is on. Freezing also pauses CSS animations,
    // so a tooltip that fades out on a timer stays visible.
    pageStyle.textContent =
      '* { cursor: crosshair !important; }' +
      (frozen ? ' *, *::before, *::after { animation-play-state: paused !important; }' : '')
    if (!pageStyle.isConnected) (document.head ?? document.documentElement).append(pageStyle)
  }

  function updateBanner(): void {
    if (!inspecting) overlay.setBanner(null)
    else if (frozen) overlay.setBanner('Page frozen · F to unfreeze · click to pick', true)
    else overlay.setBanner('Picking · click to select · Alt+click for the layer below · F to freeze · Esc to stop')
  }

  // --- picking ------------------------------------------------------------

  function updateLayers(x: number, y: number): void {
    const stack = document
      .elementsFromPoint(x, y)
      .filter((el) => el !== overlay.host && el !== document.documentElement && el !== document.body)
    const infos: LayerInfo[] = stack.map((el) => ({ rect: toBox(el.getBoundingClientRect()), paints: paints(el) }))
    const next = collapseLayers(infos).map((i) => stack[i]!)
    // Moving within the same top element keeps a layer chosen with Alt+click.
    if (next[0] !== layers[0]) layerIndex = 0
    layers = next
    layerIndex = Math.min(layerIndex, Math.max(0, layers.length - 1))
  }

  function select(element: Element): void {
    endPreview(true)
    const stamped = closestStamped(element, STAMP_ATTR)
    let stamp = stamped?.getAttribute(STAMP_ATTR) ?? null
    let stampedTag = stamped && stamped !== element ? stamped.localName : null
    let stampVia: PickedElement['stampVia'] = stamped === element ? 'element' : stamped ? 'ancestor' : null
    // React's view of the element: parent components for the usage site, and,
    // when no DOM ancestor is stamped (a portal), the nearest stamp up the React tree.
    const probed = probeMainWorld(element)
    if (!stamped && probed?.stamp) {
      stamp = probed.stamp
      stampedTag = probed.stampTag
      stampVia = 'react'
    }
    const rect = element.getBoundingClientRect()
    const picked: PickedElement = {
      pickId: 0,
      tag: element.localName,
      stamp,
      ownStamp: stamped === element,
      stampedTag,
      stampVia,
      width: rect.width,
      height: rect.height,
      instances: stamped === element && stamp ? sameStamp(stamp).length : 0,
    }
    const ownStamp = element.getAttribute(STAMP_ATTR)
    const pickId = ++pickCount
    picked.pickId = pickId
    tokenBaseline = null
    selected = { element, stamp: ownStamp, nth: ownStamp ? sameStampIndex(element, ownStamp) : 0, pickId, states: '' }
    setInspecting(false)
    watchSelected(element)
    send({ type: 'picked', element: picked, ...stylesFor(element) })
    void sendOwners(pickId, probed)
  }

  /** Maps the parent components' creation frames to project files and sends them for the helper to check. */
  async function sendOwners(pickId: number, probed: ProbeResult | null): Promise<void> {
    if (!probed || probed.owners.length === 0) {
      // Not a React page, or React reported no parent: the panel says the usage site is not known.
      send({ type: 'owners', pickId, owners: [] })
      return
    }
    const origin = location.origin
    const base = viteBase(
      Array.from(document.querySelectorAll('script[src]'), (s) => s.getAttribute('src') ?? ''),
      origin,
    )
    try {
      const owners = await mapOwners(probed.owners, { origin, base, fetchText: fetchSameOrigin })
      if (selected?.pickId === pickId) send({ type: 'owners', pickId, owners })
    } catch (error) {
      console.warn('[annotate] could not read the owner stack', error)
      if (selected?.pickId === pickId) send({ type: 'owners', pickId, owners: [] })
    }
  }

  // --- styles -------------------------------------------------------------

  function stylesFor(element: Element): { styles: ReturnType<typeof readStyles> | null; stylesError: string | null } {
    try {
      return { styles: readStyles(element), stylesError: null }
    } catch (error) {
      console.warn('[annotate] could not read styles', error)
      return { styles: null, stylesError: `Could not read this element's styles: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  function watchSelected(element: Element): void {
    attributeObserver.disconnect()
    attributeObserver.observe(element, { attributes: true, attributeFilter: ['class', 'style'] })
    headObserver.disconnect()
    if (document.head) headObserver.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true })
    if (selected) selected.states = stateKey(element)
  }

  function scheduleStylesRead(): void {
    if (!selected) return
    if (stylesTimer) clearTimeout(stylesTimer)
    stylesTimer = setTimeout(() => {
      stylesTimer = null
      sendStyles()
    }, STYLES_DEBOUNCE_MS)
  }

  function sendStyles(): void {
    const element = currentSelected()
    if (!selected) return
    if (!element) {
      send({ type: 'styles', pickId: selected.pickId, styles: null, stylesError: 'The selected element is no longer on the page.' })
      return
    }
    selected.states = stateKey(element)
    send({ type: 'styles', pickId: selected.pickId, ...stylesFor(element) })
  }

  // --- edit preview -------------------------------------------------------

  /**
   * Shows a drafted edit on the page only. Every element rendered from the same
   * line gets it, because saving changes all of them. Nothing here is saved:
   * the helper writes the file, and Vite's hot reload brings the real change.
   */
  function showPreview(preview: EditPreview): void {
    const element = currentSelected()
    if (!selected || !element) return
    showTokenPreview(preview.tokens ?? {})
    const targets = selected.stamp && preview.targets !== 'selected' ? sameStamp(selected.stamp) : [element]
    // Put back any element the last preview changed that this one leaves out (switching to "this use").
    for (const [target, original] of previewed) {
      if (targets.includes(target)) continue
      restoreElement(target, original)
      previewed.delete(target)
    }
    for (const target of targets) {
      let original = previewed.get(target)
      if (!original) {
        original = { className: target.getAttribute('class'), text: plainTextNode(target) }
        previewed.set(target, original)
      }
      const base = (original.className ?? '').split(/\s+/).filter(Boolean)
      const next = previewClasses(base, Array.isArray(preview.ops) ? preview.ops : []).join(' ')
      if (next !== (target.getAttribute('class') ?? '')) target.setAttribute('class', next)
      if (original.text) {
        const value = typeof preview.text === 'string' ? keepSpacing(original.text.value, preview.text) : original.text.value
        if (original.text.node.nodeValue !== value) original.text.node.nodeValue = value
      }
    }
  }

  /** Sets drafted theme values on :root, which wins over the @theme block's :root rule. */
  function showTokenPreview(tokens: Record<string, string>): void {
    const root = document.documentElement
    const names = Object.keys(tokens).filter((name) => /^--[A-Za-z0-9_-]{1,100}$/.test(name))
    if (names.length > 0 && !tokenBaseline) {
      const element = currentSelected()
      tokenBaseline = element ? computedSnapshot(element) : {}
    }
    for (const [name, saved] of previewedTokens) {
      if (names.includes(name)) continue
      restoreToken(name, saved)
      previewedTokens.delete(name)
    }
    for (const name of names) {
      if (!previewedTokens.has(name)) {
        previewedTokens.set(name, { value: root.style.getPropertyValue(name), priority: root.style.getPropertyPriority(name) })
      }
      const value = String(tokens[name]).slice(0, 200)
      if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value)
    }
    if (names.length > 0) scheduleStylesRead()
  }

  function restoreToken(name: string, saved: { value: string; priority: string }): void {
    const root = document.documentElement
    if (saved.value) root.style.setProperty(name, saved.value, saved.priority)
    else root.style.removeProperty(name)
  }

  function restoreElement(target: Element, original: { className: string | null; text: { node: Text; value: string } | null }): void {
    if (!target.isConnected) return
    if (original.className === null) target.removeAttribute('class')
    else if (target.getAttribute('class') !== original.className) target.setAttribute('class', original.className)
    if (original.text && original.text.node.nodeValue !== original.text.value) original.text.node.nodeValue = original.text.value
  }

  function endPreview(restore: boolean): void {
    if (restore) {
      for (const [target, original] of previewed) restoreElement(target, original)
      for (const [name, saved] of previewedTokens) restoreToken(name, saved)
      if (previewedTokens.size > 0) scheduleStylesRead()
    }
    previewed = new Map()
    previewedTokens = new Map()
  }

  // --- check after an edit --------------------------------------------------

  /**
   * Reads the selected element again until it shows what the edit asked for,
   * or until time runs out, and says what matches and what does not. The
   * preview was put back before this runs, so what it sees is the hot
   * reload's real result.
   */
  async function verifyEdit(raw: VerifyExpectation): Promise<VerifyResult> {
    const run = ++verifying
    const expect: VerifyExpectation = {
      scope: raw?.scope === 'usage' || raw?.scope === 'token' ? raw.scope : 'definition',
      present: Array.isArray(raw?.present) ? raw.present.filter((c) => typeof c === 'string') : [],
      absent: Array.isArray(raw?.absent) ? raw.absent.filter((c) => typeof c === 'string') : [],
      text: typeof raw?.text === 'string' ? raw.text : null,
      tokens: Array.isArray(raw?.tokens) ? raw.tokens.filter((t) => typeof t?.name === 'string' && typeof t?.value === 'string') : [],
    }
    const before = tokenBaseline ?? (currentSelected() ? computedSnapshot(currentSelected()!) : {})
    tokenBaseline = null
    const deadline = performance.now() + VERIFY_TIMEOUT_MS
    let readyAt: number | null = null
    let last: VerifyResult = PENDING
    for (;;) {
      if (run !== verifying) return last // a newer save started its own check
      const now = performance.now()
      const reading = readForCheck(expect, before, false)
      // Styles are read only once the DOM shows the change, since reading them walks every stylesheet.
      const ready = domReady(expect, reading)
      if (ready) readyAt ??= now
      else readyAt = null
      // Once the DOM shows the change, a failing style check gets a moment for Tailwind's CSS to arrive, then counts.
      const final = now >= deadline || (readyAt !== null && now - readyAt >= VERIFY_SETTLE_MS)
      const full = ready || final ? readForCheck(expect, before, true) : reading
      last = evaluate(expect, full, final)
      if (last.status === 'verified' || final) return last
      await new Promise((resolve) => setTimeout(resolve, VERIFY_INTERVAL_MS))
    }
  }

  function readForCheck(expect: VerifyExpectation, before: Record<string, string>, withStyles: boolean): VerifyReading {
    const element = currentSelected()
    if (!element) return { found: false, classes: [], text: '', styles: null, tokenValues: {}, before, others: { total: 0, matching: 0 } }
    const rootStyle = getComputedStyle(document.documentElement)
    const tokenValues: Record<string, string> = {}
    for (const token of expect.tokens) tokenValues[token.name] = rootStyle.getPropertyValue(token.name).trim()
    const others = selected?.stamp ? sameStamp(selected.stamp).filter((e) => e !== element) : []
    return {
      found: true,
      classes: [...element.classList],
      text: (element.textContent ?? '').replace(/\s+/g, ' ').trim(),
      styles: withStyles ? stylesFor(element).styles : null,
      tokenValues,
      before,
      others: {
        total: others.length,
        matching: others.filter((e) => expect.present.every((c) => e.classList.contains(c)) && expect.absent.every((c) => !e.classList.contains(c))).length,
      },
    }
  }

  // --- annotations ----------------------------------------------------------

  /** What an annotation needs about the selected element: where it is, how to find it again, and its text. */
  function describe(): Described | null {
    const element = currentSelected()
    if (!selected || !element) return null
    return {
      pickId: selected.pickId,
      url: location.href,
      viewport: { width: innerWidth, height: innerHeight },
      tag: element.localName,
      text: element.textContent,
      disabled: element.matches(':disabled'),
      anchor: anchorFor(documentAdapter, element),
    }
  }

  function setTracked(list: Array<{ id: string; anchor: Anchor }>): void {
    tracked = list.filter((item) => typeof item?.id === 'string' && typeof item.anchor === 'object' && item.anchor !== null)
    lastResults = ''
    trackObserver.disconnect()
    if (tracked.length > 0) {
      trackObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: [STAMP_ATTR, 'id'],
      })
    }
    reportTracked()
  }

  function scheduleTrack(): void {
    if (trackTimer) clearTimeout(trackTimer)
    trackTimer = setTimeout(() => {
      trackTimer = null
      reportTracked()
    }, TRACK_DEBOUNCE_MS)
  }

  /** Looks for every tracked annotation and tells the service worker when any result changed. */
  function reportTracked(): void {
    const results: Record<string, AnchorState> = {}
    for (const { id, anchor } of tracked) {
      try {
        results[id] = locate(documentAdapter, anchor).state
      } catch {
        results[id] = 'lost'
      }
    }
    const key = JSON.stringify(results)
    if (key === lastResults) return
    lastResults = key
    send({ type: 'anchors', results })
  }

  function showAnnotation(anchor: Anchor): void {
    if (typeof anchor !== 'object' || anchor === null) return
    const { node } = locate(documentAdapter, anchor)
    if (!node) return
    node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
    overlay.mount()
    flash = { element: node, until: performance.now() + FLASH_MS }
    schedule()
  }

  // --- state preview ------------------------------------------------------

  function markForced(token: unknown): { tag: string; stamp: string | null } | null {
    const element = currentSelected()
    if (!selected || !element || !isToken(token)) return null
    // One token per element: a new mark on the same element replaces the old one.
    for (const [old, mark] of forceMarks) if (mark.element === element) forceMarks.delete(old)
    element.setAttribute(FORCE_ATTR, token)
    const stamp = element.getAttribute(STAMP_ATTR)
    forceMarks.set(token, { element, stamp, nth: stamp ? sameStampIndex(element, stamp) : 0 })
    forceObserver.disconnect()
    forceObserver.observe(document.documentElement, { childList: true, subtree: true })
    return { tag: element.tagName.toLowerCase(), stamp }
  }

  function unmarkForced(tokens: unknown[] | null): void {
    for (const [token, mark] of [...forceMarks]) {
      if (tokens && !tokens.includes(token)) continue
      if (mark.element.getAttribute(FORCE_ATTR) === token) mark.element.removeAttribute(FORCE_ATTR)
      forceMarks.delete(token)
    }
    if (forceMarks.size === 0) forceObserver.disconnect()
  }

  function scheduleForceCheck(): void {
    if (forceTimer) clearTimeout(forceTimer)
    forceTimer = setTimeout(() => {
      forceTimer = null
      checkForced()
    }, FORCE_CHECK_DEBOUNCE_MS)
  }

  /** Follows marked elements that a hot reload replaced, and asks for their states to be set again. */
  function checkForced(): void {
    let moved = false
    for (const [token, mark] of forceMarks) {
      if (mark.element.isConnected && mark.element.getAttribute(FORCE_ATTR) === token) continue
      const again = mark.stamp ? document.querySelectorAll(`[${STAMP_ATTR}="${CSS.escape(mark.stamp)}"]`)[mark.nth] : undefined
      if (!again) continue
      again.setAttribute(FORCE_ATTR, token)
      mark.element = again
      moved = true
    }
    if (moved) send({ type: 'force-moved' })
  }

  // --- drawing ------------------------------------------------------------

  function schedule(): void {
    if (frame || !(inspecting || selected || flash)) return
    frame = requestAnimationFrame(draw)
  }

  // Redrawn every frame while something is shown, so boxes follow scrolling,
  // animation and hot reloads.
  function draw(): void {
    frame = 0
    if (inspecting && pointer) {
      const target = layers[layerIndex]
      if (target?.isConnected) {
        const box = toBox(target.getBoundingClientRect())
        const stamped = target.closest(`[${STAMP_ATTR}]`)
        overlay.showHover(
          box,
          hoverLabel({
            tag: target.localName,
            stamp: stamped?.getAttribute(STAMP_ATTR) ?? null,
            ownStamp: stamped === target,
            width: box.width,
            height: box.height,
            layer: layerIndex,
            layers: layers.length,
          }),
        )
      } else {
        overlay.hideHover()
      }
    }
    if (flash) {
      if (performance.now() < flash.until && flash.element.isConnected) overlay.showFlash(toBox(flash.element.getBoundingClientRect()))
      else {
        flash = null
        overlay.hideFlash()
      }
    }
    if (selected) {
      const element = currentSelected()
      if (element) {
        overlay.showSelected(toBox(element.getBoundingClientRect()))
        // Hovering, focusing or disabling the element changes which rules apply.
        if (stateKey(element) !== selected.states) {
          selected.states = stateKey(element)
          scheduleStylesRead()
        }
      } else {
        overlay.hideSelected()
      }
    }
    schedule()
  }

  /** The selected element, found again by its stamp if a hot reload replaced it. */
  function currentSelected(): Element | null {
    if (!selected) return null
    if (selected.element.isConnected) return selected.element
    if (!selected.stamp) return null
    const again = document.querySelectorAll(`[${STAMP_ATTR}="${CSS.escape(selected.stamp)}"]`)[selected.nth]
    if (again) {
      // A hot reload replaced the element: follow the new one and read its styles again.
      selected.element = again
      watchSelected(again)
      scheduleStylesRead()
    }
    return again ?? null
  }

  // --- events -------------------------------------------------------------

  const capture = { capture: true } as const
  const passiveCapture = { capture: true, passive: true } as const

  const swallow = (event: Event) => {
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  addEventListener(
    'pointermove',
    (event) => {
      pointer = { x: event.clientX, y: event.clientY }
      if (!inspecting) return
      updateLayers(event.clientX, event.clientY)
      schedule()
      if (frozen) event.stopImmediatePropagation()
    },
    passiveCapture,
  )

  // The active breakpoint follows the viewport width.
  addEventListener('resize', () => scheduleStylesRead(), { passive: true })

  // While picking, presses never reach the page, so picking a link or button does not use it.
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'auxclick', 'touchstart', 'touchend']) {
    addEventListener(type, (event) => inspecting && swallow(event), { capture: true, passive: false })
  }
  // The browser's own context menu still opens; the page's handlers do not run.
  addEventListener('contextmenu', (event) => inspecting && event.stopImmediatePropagation(), capture)

  addEventListener(
    'click',
    (event) => {
      if (!inspecting) return
      swallow(event)
      if (event.button !== 0) return
      updateLayers(event.clientX, event.clientY)
      if (event.altKey) {
        layerIndex = nextLayer(layerIndex, layers.length)
        schedule()
        return
      }
      const target = layers[layerIndex]
      if (target) select(target)
    },
    capture,
  )

  addEventListener(
    'keydown',
    (event) => {
      if (!inspecting) return
      const plain = !event.altKey && !event.ctrlKey && !event.metaKey
      if (event.key === 'Escape') {
        swallow(event)
        if (frozen) setFrozen(false)
        else setInspecting(false)
      } else if (plain && (event.key === 'f' || event.key === 'F')) {
        swallow(event)
        setFrozen(!frozen)
      } else if (frozen) {
        event.stopImmediatePropagation()
        if (plain) event.preventDefault()
      }
    },
    capture,
  )

  // While frozen, the page does not hear the pointer leave, focus move or keys,
  // so menus and tooltips opened by scripts stay open while you pick inside them.
  // Scrolling still works; only the page's listeners are skipped.
  for (const type of [
    'keyup',
    'keypress',
    'pointerover',
    'pointerout',
    'pointerenter',
    'pointerleave',
    'mouseover',
    'mouseout',
    'mouseenter',
    'mouseleave',
    'mousemove',
    'touchmove',
    'focus',
    'blur',
    'focusin',
    'focusout',
    'wheel',
    'scroll',
  ]) {
    addEventListener(type, (event) => frozen && event.stopImmediatePropagation(), passiveCapture)
  }
}

function send(message: ContentMessage): void {
  try {
    chrome.runtime.sendMessage(message).catch(() => {})
  } catch {
    // The extension was reloaded; this copy of the script is orphaned.
  }
}

function stateKey(element: Element): string {
  return WATCHED_STATES.filter((pseudo) => {
    try {
      return element.matches(pseudo)
    } catch {
      return false
    }
  }).join(' ')
}

/** True for changes to stylesheets in <head>, ignoring the picker's own <style>. */
function isStyleChange(record: MutationRecord): boolean {
  const isSheet = (node: Node) =>
    node instanceof Element && (node.localName === 'style' || node.localName === 'link') && !node.hasAttribute('data-annotate')
  if (record.type === 'childList') return [...record.addedNodes, ...record.removedNodes].some(isSheet)
  const target = record.target instanceof Element ? record.target : record.target.parentElement
  return target !== null && isSheet(target)
}

function toBox(rect: DOMRect): Box {
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
}

/** Every computed property of an element, by name, for comparing before and after a token edit. */
function computedSnapshot(element: Element): Record<string, string> {
  const style = getComputedStyle(element)
  const out: Record<string, string> = {}
  for (let i = 0; i < style.length; i++) {
    const name = style.item(i)
    if (!name.startsWith('--')) out[name] = style.getPropertyValue(name).trim()
  }
  return out
}

function sameStamp(stamp: string): Element[] {
  return [...document.querySelectorAll(`[${STAMP_ATTR}="${CSS.escape(stamp)}"]`)]
}

/** The element's one text node with visible text, which is what a JSX text edit changes. */
function plainTextNode(element: Element): { node: Text; value: string } | null {
  const texts = [...element.childNodes].filter((node): node is Text => node.nodeType === Node.TEXT_NODE && !!node.nodeValue?.trim())
  if (texts.length !== 1 || element.children.length > 0) return null
  return { node: texts[0]!, value: texts[0]!.nodeValue ?? '' }
}

/** Swaps the visible text, keeping the whitespace around it. */
function keepSpacing(original: string, text: string): string {
  const start = original.length - original.trimStart().length
  const end = original.trimEnd().length
  return original.slice(0, start) + text + original.slice(end)
}

function sameStampIndex(element: Element, stamp: string): number {
  const all = document.querySelectorAll(`[${STAMP_ATTR}="${CSS.escape(stamp)}"]`)
  return Math.max(0, Array.prototype.indexOf.call(all, element))
}

const ALWAYS_PAINTS = new Set([
  'img',
  'picture',
  'video',
  'canvas',
  'iframe',
  'object',
  'embed',
  'input',
  'textarea',
  'select',
  'button',
  'hr',
  'progress',
  'meter',
])

/** Whether an element draws anything itself, as opposed to only wrapping its children. */
function paints(element: Element): boolean {
  if (ALWAYS_PAINTS.has(element.localName) || element instanceof SVGElement) return true
  const style = getComputedStyle(element)
  if (!isTransparent(style.backgroundColor) || style.backgroundImage !== 'none') return true
  if (style.boxShadow !== 'none') return true
  if (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) return true
  for (const side of ['top', 'right', 'bottom', 'left']) {
    const borderStyle = style.getPropertyValue(`border-${side}-style`)
    const width = parseFloat(style.getPropertyValue(`border-${side}-width`))
    if (borderStyle !== 'none' && borderStyle !== 'hidden' && width > 0) return true
  }
  for (const node of element.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) return true
  }
  return false
}

/**
 * Asks the main-world script (main-world/index.ts) about the element. The
 * event round trip is synchronous. Null when the script is not there or the
 * page is not a React app.
 */
function probeMainWorld(element: Element): ProbeResult | null {
  let answer: unknown = null
  const onResult = (event: Event) => {
    answer = (event as CustomEvent).detail
    event.stopImmediatePropagation()
  }
  element.addEventListener('annotate:probe-result', onResult)
  try {
    element.dispatchEvent(new CustomEvent('annotate:probe', { bubbles: true, composed: true }))
  } finally {
    element.removeEventListener('annotate:probe-result', onResult)
  }
  return sanitizeProbe(answer)
}

/** Reads a module from the page's own dev server. Other origins are never fetched. */
async function fetchSameOrigin(url: string): Promise<string | null> {
  if (new URL(url).origin !== location.origin) return null
  const response = await fetch(url, { credentials: 'same-origin' })
  return response.ok ? response.text() : null
}
