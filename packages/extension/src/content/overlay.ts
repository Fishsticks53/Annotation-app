// The boxes and labels drawn over the page. They live in a closed shadow root
// on one host element so page CSS cannot restyle them, and the host is a
// manual popover so it sits in the top layer, above the page's own dialogs and
// popovers. Nothing here takes pointer events, so it never blocks the page.

import { labelPosition, type Box } from './layers.ts'

const STYLE = `
.layer { position: fixed; inset: 0; pointer-events: none; font: 12px/1.4 ui-sans-serif, system-ui, sans-serif; }
.box { position: fixed; box-sizing: border-box; display: none; border-radius: 2px; }
.hover { border: 2px solid #2563eb; background: rgb(37 99 235 / 0.12); }
.selected { border: 2px dashed #db2777; }
.flash { border: 3px solid #f59e0b; background: rgb(245 158 11 / 0.15); border-radius: 4px; }
.label {
  position: fixed; display: none; max-width: 80vw; padding: 2px 6px; border-radius: 4px;
  background: #1e3a8a; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
}
.banner {
  position: fixed; left: 50%; bottom: 12px; transform: translateX(-50%); display: none;
  padding: 6px 12px; border-radius: 999px; background: #18181b; color: #fafafa;
  box-shadow: 0 4px 16px rgb(0 0 0 / 0.25); white-space: nowrap;
}
.banner.frozen { background: #0e7490; }
`

/** Properties set on the host with !important, so page CSS cannot move or hide it. */
const HOST_STYLE: Record<string, string> = {
  all: 'initial',
  display: 'block',
  position: 'fixed',
  inset: '0',
  width: '100%',
  height: '100%',
  margin: '0',
  padding: '0',
  border: '0',
  background: 'transparent',
  overflow: 'visible',
  'pointer-events': 'none',
  'z-index': '2147483647',
}

export class Overlay {
  readonly host: HTMLElement
  #hoverBox: HTMLDivElement
  #hoverLabel: HTMLDivElement
  #selectedBox: HTMLDivElement
  #flashBox: HTMLDivElement
  #banner: HTMLDivElement

  constructor() {
    // A custom tag, so page rules written for div or span do not match it.
    this.host = document.createElement('annotate-overlay')
    this.host.setAttribute('popover', 'manual')
    for (const [name, value] of Object.entries(HOST_STYLE)) this.host.style.setProperty(name, value, 'important')

    const root = this.host.attachShadow({ mode: 'closed' })
    const style = document.createElement('style')
    style.textContent = STYLE
    const layer = document.createElement('div')
    layer.className = 'layer'
    this.#selectedBox = div('box selected')
    this.#flashBox = div('box flash')
    this.#hoverBox = div('box hover')
    this.#hoverLabel = div('label')
    this.#banner = div('banner')
    layer.append(this.#flashBox, this.#selectedBox, this.#hoverBox, this.#hoverLabel, this.#banner)
    root.append(style, layer)
  }

  /** Adds the host to the page if needed and moves it to the top of the top layer. */
  mount(): void {
    if (!this.host.isConnected) document.documentElement.append(this.host)
    try {
      if (this.host.matches(':popover-open')) this.host.hidePopover()
      this.host.showPopover()
    } catch {
      // Popover unsupported or the host was moved by the page; the z-index still applies.
    }
  }

  showHover(box: Box, label: string): void {
    place(this.#hoverBox, box)
    this.#hoverLabel.textContent = label
    this.#hoverLabel.style.display = 'block'
    const size = this.#hoverLabel.getBoundingClientRect()
    const at = labelPosition(box, size, { width: innerWidth, height: innerHeight })
    this.#hoverLabel.style.left = `${at.x}px`
    this.#hoverLabel.style.top = `${at.y}px`
  }

  hideHover(): void {
    this.#hoverBox.style.display = 'none'
    this.#hoverLabel.style.display = 'none'
  }

  showSelected(box: Box): void {
    place(this.#selectedBox, box)
  }

  hideSelected(): void {
    this.#selectedBox.style.display = 'none'
  }

  /** Outlines an annotation's element after the panel asked to show it. */
  showFlash(box: Box): void {
    place(this.#flashBox, box)
  }

  hideFlash(): void {
    this.#flashBox.style.display = 'none'
  }

  setBanner(text: string | null, frozen = false): void {
    this.#banner.textContent = text ?? ''
    this.#banner.style.display = text ? 'block' : 'none'
    this.#banner.classList.toggle('frozen', frozen)
  }
}

function div(className: string): HTMLDivElement {
  const element = document.createElement('div')
  element.className = className
  return element
}

function place(element: HTMLElement, box: Box): void {
  element.style.display = 'block'
  element.style.left = `${box.x}px`
  element.style.top = `${box.y}px`
  element.style.width = `${box.width}px`
  element.style.height = `${box.height}px`
}
