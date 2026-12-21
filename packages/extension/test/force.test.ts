import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { StateForcer, type DebuggerApi } from '../src/force/cdp.ts'
import {
  FORCE_ATTR,
  FORCE_OFF,
  MAX_FORCED,
  attachErrorMessage,
  detachMessage,
  isToken,
  newToken,
  orderStates,
  sanitizeForceState,
  toggleState,
  variantFor,
  type ForcedElement,
} from '../src/force/states.ts'
import { VARIANTS } from '../src/edit/model.ts'

const el = (token: string, pickId: number, states: ForcedElement['states']): ForcedElement => ({ token, pickId, tag: 'button', stamp: 'src/a.tsx:1:1', states })

describe('state preview model', () => {
  test('tokens are short lowercase ids that fit in an attribute selector', () => {
    const token = newToken()
    assert.ok(isToken(token), token)
    assert.equal(isToken('abc'), false)
    assert.equal(isToken('"] , *[x="'), false)
    assert.equal(isToken('ABCDEFGHIJ'), false)
  })

  test('each forced state offers its own variant, and every variant is in the add-class menu', () => {
    assert.equal(variantFor([':hover']), 'hover:')
    assert.equal(variantFor([':focus-visible']), 'focus-visible:')
    assert.equal(variantFor([':active', ':focus']), 'focus:')
    assert.equal(variantFor([]), '')
    for (const v of [':hover', ':focus', ':focus-visible', ':active']) {
      assert.ok(VARIANTS.some((entry) => entry.prefix === variantFor([v])), v)
    }
  })

  test('toggling adds an element, adds and removes states, and drops it with its last state', () => {
    const create = () => ({ token: 'aaaaaaaaaaaaaaaa', tag: 'button', stamp: null })
    let r = toggleState([], 7, ':hover', true, create)
    assert.deepEqual(r.changed?.states, [':hover'])
    r = toggleState(r.elements, 7, ':active', true, create)
    r = toggleState(r.elements, 7, ':focus', true, create)
    assert.deepEqual(r.elements[0]!.states, [':hover', ':focus', ':active'], 'kept in panel order')
    r = toggleState(r.elements, 7, ':hover', false, create)
    r = toggleState(r.elements, 7, ':focus', false, create)
    r = toggleState(r.elements, 7, ':active', false, create)
    assert.equal(r.elements.length, 0)
    assert.equal(r.removed?.token, 'aaaaaaaaaaaaaaaa')
  })

  test('turning a state off on an element that has none changes nothing', () => {
    let made = false
    const r = toggleState([el('bbbbbbbbbbbbbbbb', 1, [':hover'])], 2, ':hover', false, () => {
      made = true
      return { token: 'x', tag: 'a', stamp: null }
    })
    assert.equal(made, false)
    assert.equal(r.elements.length, 1)
  })

  test(`at most ${MAX_FORCED} elements are forced at once`, () => {
    const list = Array.from({ length: MAX_FORCED }, (_, i) => el(`tok${i}aaaaaaaaaa`, i, [':hover']))
    const r = toggleState(list, 99, ':hover', true, () => ({ token: 'zzzzzzzzzzzzzzzz', tag: 'a', stamp: null }))
    assert.equal(r.full, true)
    assert.equal(r.elements.length, MAX_FORCED)
    // An element already in the list can still change.
    assert.equal(toggleState(list, 0, ':focus', true, () => ({ token: 'q', tag: 'a', stamp: null })).full, false)
  })

  test('stored state is checked: bad tokens, unknown states and lists left over from a detach are dropped', () => {
    assert.deepEqual(sanitizeForceState(undefined), FORCE_OFF)
    const kept = sanitizeForceState({
      on: true,
      message: null,
      elements: [
        el('cccccccccccccccc', 1, [':hover']),
        { token: 'bad token', pickId: 2, tag: 'a', stamp: null, states: [':hover'] },
        { token: 'dddddddddddddddd', pickId: 3, tag: 'a', stamp: null, states: [':visited'] },
      ],
    })
    assert.deepEqual(kept.elements.map((e) => e.token), ['cccccccccccccccc'])
    assert.deepEqual(sanitizeForceState({ on: false, elements: [el('cccccccccccccccc', 1, [':hover'])] }).elements, [])
    assert.deepEqual(orderStates([':active', 'nope', ':hover', ':hover']), [':hover', ':active'])
  })

  test('Chrome errors and detach reasons become plain messages', () => {
    assert.match(attachErrorMessage(new Error('Another debugger is already attached to the tab with id: 4.')), /DevTools/)
    assert.match(attachErrorMessage(new Error('Debugger is not attached to the tab with id: 4.')), /no longer attached/)
    assert.match(detachMessage('canceled_by_user'), /Cancel/)
    assert.match(detachMessage('target_closed'), /tab closed/)
  })
})

/** A stand-in for chrome.debugger and the page's DOM agent. */
function fakeDebugger(page: { tokens: string[] }) {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
  const state = { attached: false, root: 1, documentVersion: 1, staleOnce: false, failEnable: false }
  const forced = new Map<string, string[]>()
  const api: DebuggerApi = {
    async attach() {
      if (state.attached) throw new Error('Another debugger is already attached to the tab with id: 1.')
      state.attached = true
    },
    async detach() {
      if (!state.attached) throw new Error('Debugger is not attached to the tab with id: 1.')
      state.attached = false
    },
    async send(_tabId, method, params) {
      calls.push({ method, params })
      if (!state.attached) throw new Error('Debugger is not attached to the tab with id: 1.')
      switch (method) {
        case 'DOM.enable':
          if (state.failEnable) throw new Error('DOM agent failed')
          return {}
        case 'CSS.enable':
          return {}
        case 'DOM.getDocument':
          return { root: { nodeId: state.root } }
        case 'DOM.querySelector': {
          if (params?.nodeId !== state.root) throw new Error('Could not find node with given id')
          const match = /^\[data-ann-force="([a-z0-9]+)"\]$/.exec(String(params?.selector))
          const index = match ? page.tokens.indexOf(match[1]!) : -1
          return { nodeId: index === -1 ? 0 : 100 + index }
        }
        case 'CSS.forcePseudoState':
          forced.set(page.tokens[(params?.nodeId as number) - 100]!, params?.forcedPseudoClasses as string[])
          return {}
      }
      throw new Error(`unexpected ${method}`)
    },
  }
  return { api, calls, state, forced }
}

describe('state forcer over the DevTools Protocol', () => {
  test('starting attaches and turns on the DOM and CSS domains', async () => {
    const fake = fakeDebugger({ tokens: [] })
    await new StateForcer(fake.api).start(1)
    assert.equal(fake.state.attached, true)
    assert.deepEqual(fake.calls.map((c) => c.method), ['DOM.enable', 'CSS.enable'])
  })

  test('a failed start detaches again, so no warning bar is left behind', async () => {
    const fake = fakeDebugger({ tokens: [] })
    fake.state.failEnable = true
    await assert.rejects(new StateForcer(fake.api).start(1), /DOM agent failed/)
    assert.equal(fake.state.attached, false)
  })

  test('elements are found by their token and get their states without the leading colon', async () => {
    const fake = fakeDebugger({ tokens: ['eeeeeeeeeeeeeeee', 'ffffffffffffffff'] })
    const forcer = new StateForcer(fake.api)
    await forcer.start(1)
    const result = await forcer.apply(1, [el('ffffffffffffffff', 1, [':hover', ':focus-visible'])])
    assert.deepEqual(result, { applied: ['ffffffffffffffff'], missing: [] })
    assert.deepEqual(fake.forced.get('ffffffffffffffff'), ['hover', 'focus-visible'])
    const query = fake.calls.find((c) => c.method === 'DOM.querySelector')
    assert.equal(query?.params?.selector, `[${FORCE_ATTR}="ffffffffffffffff"]`)
  })

  test('cleared elements get an empty state list, and gone elements are reported missing', async () => {
    const fake = fakeDebugger({ tokens: ['gggggggggggggggg'] })
    const forcer = new StateForcer(fake.api)
    await forcer.start(1)
    await forcer.apply(1, [el('gggggggggggggggg', 1, [':hover'])])
    const result = await forcer.apply(1, [el('hhhhhhhhhhhhhhhh', 2, [':active'])], ['gggggggggggggggg'])
    assert.deepEqual(fake.forced.get('gggggggggggggggg'), [])
    assert.deepEqual(result.missing, ['hhhhhhhhhhhhhhhh'])
  })

  test('the document is read once, and again when its node ids went stale', async () => {
    const fake = fakeDebugger({ tokens: ['iiiiiiiiiiiiiiii'] })
    const forcer = new StateForcer(fake.api)
    await forcer.start(1)
    await forcer.apply(1, [el('iiiiiiiiiiiiiiii', 1, [':hover'])])
    await forcer.apply(1, [el('iiiiiiiiiiiiiiii', 1, [':hover'])])
    assert.equal(fake.calls.filter((c) => c.method === 'DOM.getDocument').length, 1)
    fake.state.root = 9 // the page loaded a new document
    const result = await forcer.apply(1, [el('iiiiiiiiiiiiiiii', 1, [':focus'])])
    assert.deepEqual(result.applied, ['iiiiiiiiiiiiiiii'])
    assert.equal(fake.calls.filter((c) => c.method === 'DOM.getDocument').length, 2)
    assert.deepEqual(fake.forced.get('iiiiiiiiiiiiiiii'), ['focus'])
  })

  test('nothing to apply sends nothing, and malformed tokens never reach a selector', async () => {
    const fake = fakeDebugger({ tokens: [] })
    const forcer = new StateForcer(fake.api)
    await forcer.start(1)
    const before = fake.calls.length
    await forcer.apply(1, [{ ...el('x"], *[y', 1, [':hover']) }], ['also bad'])
    assert.equal(fake.calls.length, before)
  })

  test('stopping a tab that Chrome already detached is not an error', async () => {
    const fake = fakeDebugger({ tokens: [] })
    const forcer = new StateForcer(fake.api)
    await forcer.stop(1)
    await forcer.start(1)
    await forcer.stop(1)
    assert.equal(fake.state.attached, false)
  })

  test('a call after Chrome detached fails, so the worker can turn the mode off', async () => {
    const fake = fakeDebugger({ tokens: ['jjjjjjjjjjjjjjjj'] })
    const forcer = new StateForcer(fake.api)
    await forcer.start(1)
    fake.state.attached = false
    forcer.forget(1)
    await assert.rejects(forcer.apply(1, [el('jjjjjjjjjjjjjjjj', 1, [':hover'])]), /not attached/)
  })
})
