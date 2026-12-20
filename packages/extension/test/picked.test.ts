import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { isInspectableUrl, sanitizePageState, sanitizePicked } from '../src/picked.ts'

describe('messages from the content script', () => {
  test('keeps a well-formed picked element', () => {
    assert.deepEqual(
      sanitizePicked({ pickId: 3, tag: 'BUTTON', stamp: 'src/App.tsx:3:5', ownStamp: true, stampedTag: null, width: 99.6, height: 40, instances: 4 }),
      { pickId: 3, tag: 'button', stamp: 'src/App.tsx:3:5', ownStamp: true, stampedTag: null, stampVia: 'element', width: 100, height: 40, instances: 4 },
    )
  })

  test('keeps the ancestor tag only when the stamp is borrowed', () => {
    const borrowed = sanitizePicked({ tag: 'path', stamp: 'src/App.tsx:3:5', ownStamp: false, stampedTag: 'button', width: 1, height: 1 })
    assert.equal(borrowed?.stampedTag, 'button')
    const own = sanitizePicked({ tag: 'button', stamp: 'src/App.tsx:3:5', ownStamp: true, stampedTag: 'div', width: 1, height: 1 })
    assert.equal(own?.stampedTag, null)
  })

  test('drops what page code could have forged into something odd', () => {
    assert.equal(sanitizePicked(null), null)
    assert.equal(sanitizePicked({ tag: '<script>' }), null)
    assert.equal(sanitizePicked({ tag: 'a'.repeat(100) }), null)
    const long = sanitizePicked({ tag: 'div', stamp: 'x'.repeat(2000), ownStamp: true, width: Number.NaN, height: -5 })
    assert.deepEqual(long, { pickId: 0, tag: 'div', stamp: null, ownStamp: false, stampedTag: null, stampVia: null, width: 0, height: 0, instances: 0 })
    assert.equal(sanitizePicked({ tag: 'div', stampedTag: '"><img>', stamp: 's', ownStamp: false })?.stampedTag, null)
  })

  test('counts same-line instances only for an own stamp, within bounds', () => {
    const base = { tag: 'button', stamp: 'src/App.tsx:3:5', width: 1, height: 1 }
    assert.equal(sanitizePicked({ ...base, ownStamp: true, instances: 1e9 })?.instances, 10_000)
    assert.equal(sanitizePicked({ ...base, ownStamp: true, instances: 0 })?.instances, 1)
    assert.equal(sanitizePicked({ ...base, ownStamp: true, instances: '3' })?.instances, 0)
    assert.equal(sanitizePicked({ ...base, ownStamp: false, instances: 3 })?.instances, 0)
  })

  test('checks page state', () => {
    assert.deepEqual(sanitizePageState({ inspecting: true, frozen: false }), { inspecting: true, frozen: false })
    assert.equal(sanitizePageState({ inspecting: 'yes', frozen: false }), null)
    assert.equal(sanitizePageState(undefined), null)
  })
})

describe('inspectable pages', () => {
  test('only http pages on localhost or 127.0.0.1, any port', () => {
    assert.equal(isInspectableUrl('http://localhost:5173/'), true)
    assert.equal(isInspectableUrl('http://127.0.0.1:3000/pricing'), true)
    assert.equal(isInspectableUrl('https://localhost:5173/'), false)
    assert.equal(isInspectableUrl('http://localhost.evil.example/'), false)
    assert.equal(isInspectableUrl('http://192.168.1.5:5173/'), false)
    assert.equal(isInspectableUrl('chrome://extensions/'), false)
    assert.equal(isInspectableUrl(undefined), false)
    assert.equal(isInspectableUrl('not a url'), false)
  })
})
