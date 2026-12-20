// Content script: runs in each localhost tab, in the extension's isolated
// world. It draws the hover outline, cycles layers on Alt+click, freezes the
// page on request, and reports the picked element to the service worker.
//
// It starts at document_start so its window listeners are registered before
// the page's, which lets it stop the page from seeing clicks while picking.
// It is built as one classic script (see vite.config.ts), because Chrome does
// not load content scripts as ES modules.

import type { ContentCommand, ContentMessage, PageState, PickedElement } from '../messages.ts'
import { collapseLayers, hoverLabel, isTransparent, nextLayer, type Box, type LayerInfo } from './layers.ts'
import { Overlay } from './overlay.ts'
import { readStyles } from './provenance.ts'

const STAMP_ATTR = 'data-ann-loc'
/** Set on <html> while picking, so the Vite plugin's Alt+click logger steps aside. */
const ACTIVE_ATTR = 'data-annotate-inspecting'
const LOADED_FLAG = '__annotateContentScript'
/** States whose change makes the selected element's styles worth reading again. */
const WATCHED_STATES = [':hover', ':active', ':focus', ':focus-visible', ':focus-within', ':disabled', ':checked']
const STYLES_DEBOUNCE_MS = 150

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
  let frame = 0
  let stylesTimer: ReturnType<typeof setTimeout> | null = null
  // Watches the selected element's class and style attributes, and the <head> for CSS hot reloads.
  const attributeObserver = new MutationObserver(() => scheduleStylesRead())
  const headObserver = new MutationObserver((records) => {
    if (records.some(isStyleChange)) scheduleStylesRead()
  })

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
        selected = null
        attributeObserver.disconnect()
        headObserver.disconnect()
        overlay.hideSelected()
        break
      case 'read-styles':
        sendStyles()
        break
      case 'get-state':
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
    const stamped = element.closest(`[${STAMP_ATTR}]`)
    const stamp = stamped?.getAttribute(STAMP_ATTR) ?? null
    const rect = element.getBoundingClientRect()
    const picked: PickedElement = {
      pickId: 0,
      tag: element.localName,
      stamp,
      ownStamp: stamped === element,
      stampedTag: stamped && stamped !== element ? stamped.localName : null,
      width: rect.width,
      height: rect.height,
    }
    const ownStamp = element.getAttribute(STAMP_ATTR)
    const pickId = ++pickCount
    picked.pickId = pickId
    selected = { element, stamp: ownStamp, nth: ownStamp ? sameStampIndex(element, ownStamp) : 0, pickId, states: '' }
    setInspecting(false)
    watchSelected(element)
    send({ type: 'picked', element: picked, ...stylesFor(element) })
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

  // --- drawing ------------------------------------------------------------

  function schedule(): void {
    if (frame || !(inspecting || selected)) return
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
