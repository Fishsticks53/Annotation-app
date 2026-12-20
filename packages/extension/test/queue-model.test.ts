import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { isAnnotationId, isOpId } from '@annotate/helper'
import { ANNOTATION_ID, newAnnotationId, newOpId, ulid } from '../src/queue/ids.ts'
import { buildAddParams, proposedFromDraft, sanitizeDescribed, stylesForPayload, summarize } from '../src/queue/payload.ts'
import { routeOf, sameApp, samePage } from '../src/queue/route.ts'
import { applyOutbox } from '../src/queue/sync.ts'
import type { AnnotationSummary, OutboxOp } from '../src/queue/types.ts'
import type { StyleReport } from '../src/styles/report.ts'

describe('queue ids', () => {
  test('ULIDs sort by time and are accepted by the helper', () => {
    const zeros = (b: Uint8Array) => b.fill(0)
    assert.equal(ulid(0, zeros), '0'.repeat(26))
    assert.equal(ulid(Date.parse('2026-12-20T00:00:00Z'), zeros).length, 26)
    assert.ok(ulid(1000, zeros) < ulid(2000, zeros))
    const id = newAnnotationId()
    assert.match(id, ANNOTATION_ID)
    assert.ok(isAnnotationId(id))
    assert.ok(isOpId(newOpId()))
    assert.notEqual(newAnnotationId(), newAnnotationId())
  })
})

describe('routes', () => {
  test('a route is the path without a trailing slash or query, plus a hash-router path', () => {
    assert.equal(routeOf('http://localhost:5173/'), '/')
    assert.equal(routeOf('http://localhost:5173'), '/')
    assert.equal(routeOf('http://localhost:5173/pricing/?plan=pro#faq'), '/pricing')
    assert.equal(routeOf('http://localhost:5173/#/settings/'), '/#/settings')
    assert.equal(routeOf('not a url'), null)
    assert.equal(routeOf(undefined), null)
  })

  test('same page means same app and route', () => {
    assert.ok(samePage('http://localhost:5173/pricing?a=1', 'http://localhost:5173/pricing/'))
    assert.ok(!samePage('http://localhost:5173/pricing', 'http://localhost:3000/pricing'))
    assert.ok(!samePage('http://localhost:5173/pricing', 'http://localhost:5173/about'))
    assert.ok(sameApp('http://localhost:5173/a', 'http://localhost:5173/b'))
    assert.ok(!sameApp('http://127.0.0.1:5173/a', 'http://localhost:5173/a'))
  })
})

const REPORT = {
  properties: [
    {
      property: 'background-color',
      group: 'fill',
      computed: 'oklch(0.62 0.19 260)',
      winner: {
        source: { kind: 'tailwind', className: 'hover:bg-brand-600', utility: 'bg-brand-600', variants: ['hover'], classOwner: null, selector: '.hover\\:bg-brand-600:hover', sheet: 0, layer: 'utilities' },
        value: 'var(--color-brand-600)',
        important: false,
        viaShorthand: null,
        states: [],
        conditions: [],
      },
      inheritedFrom: null,
      overridden: [],
      inactive: [],
      tokens: ['--color-brand-600'],
      via: [],
    },
    {
      property: 'color',
      group: 'typography',
      computed: 'rgb(0, 0, 0)',
      winner: null,
      inheritedFrom: {
        tag: 'body',
        stamp: null,
        entry: {
          source: { kind: 'rule', className: null, utility: null, variants: [], classOwner: null, selector: 'body', sheet: 0, layer: 'base' },
          value: 'black',
          important: false,
          viaShorthand: null,
          states: [],
          conditions: [],
        },
      },
      overridden: [],
      inactive: [],
      tokens: [],
      via: [],
    },
    { property: 'margin-top', group: 'layout', computed: '0px', winner: null, inheritedFrom: null, overridden: [], inactive: [], tokens: [], via: [] },
  ],
  sheets: [{ id: null, label: 'src/index.css' }],
  classes: [],
  tokens: {},
  viewport: { width: 1280, breakpoint: 'lg' },
  state: { active: [':hover'], colorScheme: 'dark' },
  skippedSheets: 0,
  readAt: 0,
} as unknown as StyleReport

describe('annotation payload', () => {
  test('styles keep each value with its class, variant, token and sheet; browser defaults are left out', () => {
    assert.deepEqual(stylesForPayload(REPORT), [
      {
        prop: 'background-color',
        value: 'oklch(0.62 0.19 260)',
        from: { type: 'tailwind', class: 'hover:bg-brand-600', variant: 'hover', token: '--color-brand-600', selector: '.hover\\:bg-brand-600:hover', sheet: 'src/index.css' },
      },
      { prop: 'color', value: 'rgb(0, 0, 0)', from: { type: 'inherited', class: null, variant: null, token: null, selector: 'body', sheet: 'src/index.css' } },
    ])
    assert.deepEqual(stylesForPayload(null), [])
  })

  test('drafted edits become proposed changes', () => {
    assert.deepEqual(
      proposedFromDraft(
        [
          { op: 'replace', from: 'bg-indigo-500', to: 'bg-blue-600' },
          { op: 'add', class: 'hover:underline' },
          { op: 'remove', class: 'shadow' },
        ],
        { from: 'Start', to: 'Start free trial' },
      ),
      [
        { kind: 'class', before: 'bg-indigo-500', after: 'bg-blue-600' },
        { kind: 'class', before: null, after: 'hover:underline' },
        { kind: 'class', before: 'shadow', after: null },
        { kind: 'text', before: 'Start', after: 'Start free trial' },
      ],
    )
  })

  test('builds queue.add params from what the page described, checked and cut to size', () => {
    const described = sanitizeDescribed({
      pickId: 3,
      url: 'http://localhost:5173/pricing',
      viewport: { width: 1280.4, height: 800 },
      tag: 'button',
      text: '  Choose\n plan  ',
      disabled: false,
      anchor: { stamp: 'src/plan-card.tsx:9:7', own: true, nth: 1, selector: '#pricing > div:nth-of-type(2) > button', fingerprint: 'button|Choose plan' },
    })
    assert.ok(described)
    const params = buildAddParams({ id: 'ann_X', text: '  Make it blue ', route: '/pricing', described, styles: REPORT, proposed: [] })
    assert.deepEqual(params.page, { url: 'http://localhost:5173/pricing', route: '/pricing', viewport: { width: 1280, height: 800 }, theme: 'dark' })
    assert.equal(params.request.text, 'Make it blue')
    assert.deepEqual(params.targets[0]!.state, { pseudo: [':hover'], breakpoint: 'lg', disabled: false })
    assert.equal(params.targets[0]!.text, 'Choose plan')
    assert.equal(params.targets[0]!.styles.length, 2)

    assert.equal(sanitizeDescribed({ ...described, tag: '<script>' }), null)
    assert.equal(sanitizeDescribed(null), null)
    assert.equal(sanitizeDescribed({ ...described, anchor: { ...described.anchor, stamp: 7, own: true } })!.anchor.own, false)
  })

  test('summaries keep what the panel shows and drop the rest', () => {
    const summary = summarize({
      id: 'ann_1',
      status: 'done',
      createdAt: 'a',
      updatedAt: 'b',
      rev: 3,
      page: { url: 'http://localhost:5173/', route: '/', viewport: { width: 1, height: 1 } },
      request: { text: 'x', followUps: [{ text: 'y', at: 'c' }] },
      targets: [{ tag: 'h1', text: { quoted: 'Hi' }, source: { file: 'src/App.tsx', line: 2, column: 3, grade: 'exact', component: 'App' }, anchor: { stamp: null, selector: 'body > h1', fingerprint: 'h1|Hi' }, styles: [{}] }],
      result: { summary: 'Done it', filesChanged: ['src/App.tsx'], note: null },
      history: [{}],
    })
    assert.deepEqual(summary?.targets[0], {
      tag: 'h1',
      text: 'Hi',
      source: { file: 'src/App.tsx', line: 2, column: 3, grade: 'exact', component: 'App' },
      anchor: { stamp: null, own: false, nth: 0, selector: 'body > h1', fingerprint: 'h1|Hi' },
    })
    assert.equal(summary?.result?.summary, 'Done it')
    assert.equal(summarize({ id: 'ann_2', status: 'weird', request: { text: 'x' }, targets: [] }), null)
  })
})

describe('waiting changes on top of the cached list', () => {
  const item = (id: string, status: AnnotationSummary['status'] = 'open'): AnnotationSummary => ({
    id,
    status,
    createdAt: '',
    updatedAt: '',
    rev: 1,
    page: { url: 'http://localhost:5173/', route: '/' },
    request: { text: id, followUps: [] },
    targets: [],
    lease: null,
    result: null,
  })
  const addOp = (id: string): OutboxOp => ({
    kind: 'add',
    id,
    at: 1,
    params: {
      id,
      status: 'open',
      request: { text: `new ${id}` },
      page: { url: 'http://localhost:5173/a', route: '/a', viewport: { width: 1, height: 1 }, theme: null },
      targets: [],
    },
  })

  test('adds show first, removes hide, reopens show as open with the follow-up', () => {
    const items = applyOutbox(
      [item('b'), item('c', 'done')],
      [addOp('a'), { kind: 'update', id: 'c', at: 2, update: { opId: 'op_1', action: 'reopen', text: 'still off' } }, { kind: 'remove', id: 'b', at: 3 }],
      'now',
    )
    assert.deepEqual(
      items.map((i) => [i.annotation.id, i.annotation.status, i.pending]),
      [
        ['a', 'open', 'add'],
        ['c', 'open', 'update'],
      ],
    )
    assert.deepEqual(items[1]!.annotation.request.followUps, [{ text: 'still off', at: 'now' }])
  })

  test('an add whose annotation is already in the list is a retry and adds nothing', () => {
    const items = applyOutbox([item('a')], [addOp('a')], 'now')
    assert.equal(items.length, 1)
    assert.equal(items[0]!.pending, null)
  })
})
