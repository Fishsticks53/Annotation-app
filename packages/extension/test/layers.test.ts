import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  collapseLayers,
  gradeFor,
  hoverLabel,
  isTransparent,
  labelPosition,
  nextLayer,
  parseStamp,
  shortStamp,
  type LayerInfo,
} from '../src/content/layers.ts'

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height })

describe('layers under the pointer', () => {
  test('keeps every layer that has its own box or paints', () => {
    const stack: LayerInfo[] = [
      { rect: box(10, 10, 80, 20), paints: true }, // <span>
      { rect: box(0, 0, 100, 40), paints: true }, // <button>
      { rect: box(0, 0, 300, 200), paints: false }, // <section>, bigger
    ]
    assert.deepEqual(collapseLayers(stack), [0, 1, 2])
  })

  test('skips transparent wrappers with the same box as the layer above', () => {
    const stack: LayerInfo[] = [
      { rect: box(0, 0, 100, 40), paints: true }, // <button>
      { rect: box(0, 0, 100, 40), paints: false }, // <div> wrapper, same box
      { rect: box(0, 0, 100.2, 40.3), paints: false }, // another wrapper, sub-pixel difference
      { rect: box(0, 0, 100, 40), paints: true }, // a card with a fill, same box: kept
      { rect: box(0, 0, 400, 300), paints: false },
    ]
    assert.deepEqual(collapseLayers(stack), [0, 3, 4])
  })

  test('keeps the top layer even when it paints nothing', () => {
    assert.deepEqual(collapseLayers([{ rect: box(0, 0, 10, 10), paints: false }]), [0])
    assert.deepEqual(collapseLayers([]), [])
  })

  test('Alt+click cycles down and wraps to the top', () => {
    assert.equal(nextLayer(0, 3), 1)
    assert.equal(nextLayer(2, 3), 0)
    assert.equal(nextLayer(0, 1), 0)
    assert.equal(nextLayer(0, 0), 0)
  })
})

describe('transparency', () => {
  test('reads zero alpha in the forms Chrome computes', () => {
    assert.equal(isTransparent('transparent'), true)
    assert.equal(isTransparent('rgba(0, 0, 0, 0)'), true)
    assert.equal(isTransparent('oklch(0.62 0.19 260 / 0)'), true)
    assert.equal(isTransparent('color(srgb 1 1 1 / 0)'), true)
  })

  test('treats opaque and partly transparent colors as painting', () => {
    assert.equal(isTransparent('rgb(0, 0, 0)'), false)
    assert.equal(isTransparent('rgba(0, 0, 0, 0.5)'), false)
    assert.equal(isTransparent('rgba(0, 0, 0, 0.05)'), false)
    assert.equal(isTransparent('oklch(0.62 0.19 260)'), false)
    assert.equal(isTransparent('oklch(0.62 0.19 260 / 0.1)'), false)
  })
})

describe('stamps and grades', () => {
  test('parses stamps, including paths with colons', () => {
    assert.deepEqual(parseStamp('src/App.tsx:12:5'), { file: 'src/App.tsx', line: 12, column: 5 })
    assert.deepEqual(parseStamp('src/a:b.tsx:1:1'), { file: 'src/a:b.tsx', line: 1, column: 1 })
    assert.equal(parseStamp('src/App.tsx:0:5'), null)
    assert.equal(parseStamp('nonsense'), null)
  })

  test('shortens a stamp to file name and line', () => {
    assert.equal(shortStamp('src/components/plan-card.tsx:24:7'), 'plan-card.tsx:24')
    assert.equal(shortStamp(null), null)
    assert.equal(shortStamp('bad'), null)
  })

  test('an own stamp keeps the helper grade; an ancestor stamp is likely at best', () => {
    assert.equal(gradeFor(true, 'exact'), 'exact')
    assert.equal(gradeFor(false, 'exact'), 'likely')
    assert.equal(gradeFor(false, 'guess'), 'guess')
  })
})

describe('hover label', () => {
  test('names the tag, location, size and layer', () => {
    assert.equal(
      hoverLabel({ tag: 'button', stamp: 'src/ui/button.tsx:9:5', ownStamp: true, width: 120.4, height: 39.6, layer: 1, layers: 3 }),
      '<button> · button.tsx:9 · 120×40 · layer 2 of 3',
    )
  })

  test('marks a location borrowed from an ancestor and leaves out a single layer', () => {
    assert.equal(
      hoverLabel({ tag: 'svg', stamp: 'src/App.tsx:4:3', ownStamp: false, width: 16, height: 16, layer: 0, layers: 1 }),
      '<svg> · in App.tsx:4 · 16×16',
    )
    assert.equal(
      hoverLabel({ tag: 'div', stamp: null, ownStamp: false, width: 1, height: 1, layer: 0, layers: 1 }),
      '<div> · 1×1',
    )
  })

  test('sits above the box, or below it near the top, inside the viewport', () => {
    const viewport = { width: 800, height: 600 }
    const label = { width: 200, height: 18 }
    assert.deepEqual(labelPosition(box(100, 100, 50, 50), label, viewport), { x: 100, y: 78 })
    assert.deepEqual(labelPosition(box(100, 5, 50, 50), label, viewport), { x: 100, y: 59 })
    assert.deepEqual(labelPosition(box(700, 100, 50, 50), label, viewport), { x: 600, y: 78 })
    // A box filling the viewport puts the label inside its top edge.
    assert.deepEqual(labelPosition(box(0, 0, 800, 600), label, viewport), { x: 0, y: 4 })
  })
})
