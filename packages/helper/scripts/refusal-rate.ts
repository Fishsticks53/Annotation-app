/**
 * Measures how often manual mode can write directly in a project (the spec's
 * milestone 5 risk: most real Tailwind code builds classes with cn() and
 * variants). Read-only: parses every .tsx and .jsx file under a folder and
 * runs the same analysis resolve does on every host element.
 *
 *   node --experimental-strip-types scripts/refusal-rate.ts <folder> [<folder>...]
 */
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_ATTRIBUTE, findHostElements } from '@annotate/vite-plugin'
import { analyzeElement, elementAt, offsetAt } from '../src/jsx-edit.ts'

async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const nested = await Promise.all(
    entries.map(async (entry) => {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) return []
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) return files(full)
      return /\.[jt]sx$/.test(entry.name) ? [full] : []
    }),
  )
  return nested.flat()
}

const pct = (part: number, whole: number) => (whole === 0 ? '-' : `${Math.round((100 * part) / whole)}%`)

for (const folder of process.argv.slice(2)) {
  const counts = { elements: 0, withClass: 0, allStatic: 0, partly: 0, none: 0, canAdd: 0, withText: 0, textEditable: 0 }
  for (const file of await files(folder)) {
    const code = await readFile(file, 'utf8')
    for (const host of findHostElements(code, { filename: file, attribute: DEFAULT_ATTRIBUTE }) ?? []) {
      const element = elementAt(code, file, offsetAt(code, host.line, host.column))
      if (!element) continue
      const { classAttr, text } = analyzeElement(code, element)
      counts.elements++
      if (classAttr.canAdd) counts.canAdd++
      if (classAttr.kind !== 'none') {
        counts.withClass++
        if (classAttr.editable.length === 0) counts.none++
        else if (classAttr.dynamic || classAttr.conditional.length > 0) counts.partly++
        else counts.allStatic++
      }
      if (text.editable || text.value !== null || (text.reason !== null && !/no text/.test(text.reason))) {
        counts.withText++
        if (text.editable) counts.textEditable++
      }
    }
  }
  console.log(
    `${path.basename(path.resolve(folder))}: ${counts.elements} host elements, ${counts.withClass} with a className. ` +
      `All classes editable: ${pct(counts.allStatic, counts.withClass)}; some editable (cn() with conditions or props): ${pct(counts.partly, counts.withClass)}; ` +
      `none editable: ${pct(counts.none, counts.withClass)}. A class can be added to ${pct(counts.canAdd, counts.elements)} of elements. ` +
      `Text editable on ${pct(counts.textEditable, counts.withText)} of ${counts.withText} elements with text.`,
  )
}
