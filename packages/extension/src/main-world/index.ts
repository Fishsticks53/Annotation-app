// Main-world script: answers the content script's "annotate:probe" event with
// what React knows about the picked element (see reader.ts). The two scripts
// share the DOM but not JavaScript objects, so the answer goes back as a JSON
// string on an event dispatched at the same element. Built as one classic
// script (see vite.config.ts) and loaded at document_start in world "MAIN".

import { probe } from './reader.ts'

const FLAG = '__annotateMainWorld'
type Flagged = typeof globalThis & { [FLAG]?: boolean }

if (!(globalThis as Flagged)[FLAG]) {
  ;(globalThis as Flagged)[FLAG] = true
  window.addEventListener(
    'annotate:probe',
    (event) => {
      const target = event.composedPath()[0]
      if (!(target instanceof Element)) return
      let detail: string
      try {
        detail = JSON.stringify(probe(target as unknown as Record<string, any>))
      } catch {
        detail = JSON.stringify({ stamp: null, stampTag: null, owners: [] })
      }
      target.dispatchEvent(new CustomEvent('annotate:probe-result', { detail }))
    },
    true,
  )
}
