// Milestone 8: the main-world reader, against objects shaped like React 19's
// fibers (__reactFiber$ on DOM nodes, return, memoizedProps, _debugOwner,
// _debugStack). No real React runs here: there is no browser in the tests.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { componentName, fiberFor, probe } from '../src/main-world/reader.ts'

type Fiber = Record<string, any>

function fiber(type: unknown, extra: Fiber = {}): Fiber {
  return { type, memoizedProps: {}, return: null, _debugOwner: null, _debugStack: null, ...extra }
}

function stack(text: string) {
  return { stack: text }
}

describe('probe', () => {
  test('lists the parent components, nearest first, with the stack where each was created', () => {
    function Page() {}
    function Button() {}
    const page = fiber(Page, { _debugStack: stack('Error: react-stack-top-frame\n    at App (http://localhost:5173/src/App.tsx:5:3)') })
    const button = fiber(Button, { _debugOwner: page, _debugStack: stack('Error\n    at Page (http://localhost:5173/src/page.tsx:7:7)') })
    const host = fiber('button', { _debugOwner: button, memoizedProps: { 'data-ann-loc': 'src/button.tsx:2:10' } })
    const node = { ['__reactFiber$abc123']: host }
    assert.deepEqual(probe(node), {
      stamp: 'src/button.tsx:2:10',
      stampTag: 'button',
      owners: [
        { name: 'Button', stack: 'Error\n    at Page (http://localhost:5173/src/page.tsx:7:7)' },
        { name: 'Page', stack: 'Error: react-stack-top-frame\n    at App (http://localhost:5173/src/App.tsx:5:3)' },
      ],
    })
  })

  test('follows the React tree past a portal to the nearest stamped host element', () => {
    function Tooltip() {}
    const stamped = fiber('div', { memoizedProps: { 'data-ann-loc': 'src/page.tsx:12:5' } })
    const portal = fiber(null, { return: fiber(Tooltip, { return: stamped }) })
    const libraryDiv = fiber('div', { return: portal, _debugOwner: fiber(Tooltip) })
    const result = probe({ ['__reactFiber$x']: libraryDiv })
    assert.equal(result.stamp, 'src/page.tsx:12:5')
    assert.equal(result.stampTag, 'div')
    assert.deepEqual(result.owners.map((o) => o.name), ['Tooltip'])
  })

  test('a text-only or unrendered node uses the nearest DOM ancestor React knows, also out of a shadow root', () => {
    const host = fiber('span', { memoizedProps: { 'data-ann-loc': 'src/a.tsx:1:1' } })
    const parent = { ['__reactFiber$y']: host }
    assert.equal(fiberFor({ parentNode: parent }), host)
    const shadowRoot = { parentNode: null, host: parent }
    assert.equal(fiberFor({ parentNode: shadowRoot }), host)
    assert.deepEqual(probe({}), { stamp: null, stampTag: null, owners: [] })
  })

  test('stops on owner cycles, caps the list, and survives a stack getter that throws', () => {
    function A() {}
    const a = fiber(A)
    a._debugOwner = a
    const host = fiber('div', { _debugOwner: a })
    assert.equal(probe({ ['__reactFiber$z']: host }).owners.length, 1)

    let chain: Fiber | null = null
    for (let i = 0; i < 30; i++) chain = fiber(A, { _debugOwner: chain })
    assert.equal(probe({ ['__reactFiber$z']: fiber('div', { _debugOwner: chain }) }).owners.length, 12)

    const bad = fiber(A, {
      _debugStack: {
        get stack() {
          throw new Error('page code')
        },
      },
    })
    assert.deepEqual(probe({ ['__reactFiber$z']: fiber('div', { _debugOwner: bad }) }).owners, [{ name: 'A', stack: null }])
  })

  test('server component owners (info objects) are read too', () => {
    const info = { name: 'Layout', debugStack: stack('Error\n    at x (http://localhost:5173/src/layout.tsx:1:1)'), owner: null }
    const owners = probe({ ['__reactFiber$q']: fiber('div', { _debugOwner: info }) }).owners
    assert.deepEqual(owners, [{ name: 'Layout', stack: 'Error\n    at x (http://localhost:5173/src/layout.tsx:1:1)' }])
  })
})

describe('componentName', () => {
  test('reads function names, displayName, memo and forwardRef wrappers', () => {
    function Card() {}
    const Named = Object.assign(() => null, { displayName: 'Fancy.Card' })
    assert.equal(componentName(fiber(Card)), 'Card')
    assert.equal(componentName(fiber(Named)), 'Fancy.Card')
    assert.equal(componentName(fiber({ $$typeof: Symbol.for('react.memo'), type: Card })), 'Card')
    assert.equal(componentName(fiber({ $$typeof: Symbol.for('react.forward_ref'), render: Card })), 'Card')
    assert.equal(componentName(fiber({ displayName: '<img onerror=x>' })), null)
    assert.equal(componentName(fiber(null)), null)
  })
})
