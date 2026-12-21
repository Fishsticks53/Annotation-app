// Milestone 4's done-when check: style provenance on the demo app, 20+
// elements, no wrong answers.
//
// It renders the demo and its Tailwind CSS through the demo's own Vite dev
// pipeline, so the CSS is exactly what the browser gets. A real browser is not
// available in CI here, so the CSS is parsed by test/support/css.ts and
// selectors are matched by test/support/dom.ts, both written independently of
// the code under test. The expectations below were written by hand from the
// components' class names and Tailwind's documentation, not copied from output.

import assert from 'node:assert/strict'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import { ProvenanceEngine } from '../src/styles/engine.ts'
import { buildModel, type EvaluateCondition } from '../src/styles/model.ts'
import type { PropertyReport, StyleEntry } from '../src/styles/report.ts'
import { parseCss } from './support/css.ts'
import { parseHtml, unsupported, viewFactory, type FakeElement } from './support/dom.ts'

const demoRoot = path.resolve(import.meta.dirname, '../../../apps/demo')

let html = ''
let css = ''

before(async () => {
  const server = await createServer({ root: demoRoot, logLevel: 'error', server: { middlewareMode: true, ws: false } })
  try {
    const { App } = (await server.ssrLoadModule('/src/App.tsx')) as { App: ComponentType }
    html = renderToStaticMarkup(createElement(App))
    const result = await server.transformRequest('/src/index.css?direct')
    css = result?.code ?? ''
  } finally {
    await server.close()
  }
})

/** Chrome-like answers for the demo's conditions at a given viewport width (16px rem). */
function chromeAt(width: number, options: { dark?: boolean } = {}): EvaluateCondition {
  return (kind, text) => {
    if (kind === 'supports') {
      // Tailwind's fallback block for browsers without @property; Chrome has it.
      return !text.includes('-webkit-hyphens')
    }
    if (kind !== 'media') return null
    const min = /^\(width >= ([\d.]+)rem\)$/.exec(text)
    if (min) return width >= Number(min[1]) * 16
    if (text === '(hover: hover)') return true
    if (text.includes('prefers-color-scheme: dark')) return options.dark === true
    return false
  }
}

function setup(width = 1280) {
  const dom = parseHtml(html)
  const model = buildModel([{ id: '/project/src/index.css', rules: parseCss(css) }], chromeAt(width))
  const engine = new ProvenanceEngine(model)
  const view = viewFactory()
  const stamped = dom.all().filter((el) => el.attributes.has('data-ann-loc'))
  /** The element rendered from `stamp` (file:line). `nth` picks among repeats; `has` filters by class. */
  const find = (stamp: string, options: { nth?: number; has?: string; lacks?: string; lastChild?: boolean } = {}): FakeElement => {
    const list = stamped.filter(
      (el) =>
        el.attributes.get('data-ann-loc')!.startsWith(`${stamp}:`) &&
        (!options.has || el.classes.includes(options.has)) &&
        (!options.lacks || !el.classes.includes(options.lacks)) &&
        (!options.lastChild || el.parent?.children.at(-1) === el),
    )
    const element = list[options.nth ?? 0]
    assert.ok(element, `no element rendered from ${stamp} ${JSON.stringify(options)}`)
    return element
  }
  const report = (element: FakeElement) => {
    const result = engine.report(view(element))
    return (name: string): PropertyReport | null => result.properties.find((p) => p.property === name) ?? null
  }
  return { find, report, stamped, engine, view, model }
}

interface Expect {
  /** Nothing sets the property here or on an ancestor, so the panel shows no row. */
  absent?: true
  /** The Tailwind class that sets the value. */
  tw?: string
  /** For a non-Tailwind winner, the selector of the rule. */
  rule?: string
  layer?: string
  tokens?: string[]
  /** Tag of the ancestor carrying the class (space-y-2). */
  owner?: string
  /** The value comes from this ancestor and its class or selector. */
  inherited?: { tag: string; tw?: string; rule?: string }
  overridden?: string[]
  /** Classes waiting on a state or breakpoint, with what they wait on. */
  inactive?: Array<{ tw: string; states?: string[]; media?: string }>
  via?: Array<[variable: string, cls: string]>
}

function name(entry: StyleEntry): string {
  return entry.source.className ?? entry.source.selector ?? 'style attribute'
}

function check(found: PropertyReport | null, expected: Expect, where: string, propertyName = ''): void {
  if (expected.absent) {
    assert.equal(found, null, `${where} ${propertyName}: expected no row`)
    return
  }
  assert.ok(found, `${where} ${propertyName}: expected a row`)
  const property = found
  const label = `${where} ${property.property}`
  if (expected.inherited) {
    const from = property.inheritedFrom
    assert.ok(from, `${label}: expected the value to be inherited`)
    assert.equal(from.tag, expected.inherited.tag, `${label}: inherited from`)
    if (expected.inherited.tw) {
      assert.equal(from.entry.source.kind, 'tailwind', `${label}: inherited source kind`)
      assert.equal(from.entry.source.className, expected.inherited.tw, `${label}: inherited class`)
    }
    if (expected.inherited.rule) assert.equal(from.entry.source.selector, expected.inherited.rule, `${label}: inherited rule`)
  } else {
    assert.equal(property.inheritedFrom, null, `${label}: not inherited`)
  }
  if (expected.tw) {
    assert.ok(property.winner, `${label}: has a winner`)
    assert.equal(property.winner.source.kind, 'tailwind', `${label}: winner kind (${name(property.winner)})`)
    assert.equal(property.winner.source.className, expected.tw, `${label}: winning class`)
    assert.equal(property.winner.source.classOwner, expected.owner ?? null, `${label}: class owner`)
    assert.equal(property.winner.source.layer, 'utilities', `${label}: layer`)
  }
  if (expected.rule) {
    assert.ok(property.winner, `${label}: has a winner`)
    assert.equal(property.winner.source.kind, 'rule', `${label}: winner kind`)
    assert.equal(property.winner.source.selector, expected.rule, `${label}: winning selector`)
    if (expected.layer) assert.equal(property.winner.source.layer, expected.layer, `${label}: layer`)
  }
  if (expected.tokens) assert.deepEqual(property.tokens, expected.tokens, `${label}: tokens`)
  if (expected.overridden) assert.deepEqual(property.overridden.map(name), expected.overridden, `${label}: overridden`)
  if (expected.inactive) {
    const actual = property.inactive.map((e) => ({
      tw: e.source.className ?? e.source.selector ?? '',
      states: e.states,
      media: e.conditions.filter((c) => c.active !== true).map((c) => c.text).join(' and ') || undefined,
    }))
    const wanted = expected.inactive.map((e) => ({ tw: e.tw, states: e.states ?? [], media: e.media }))
    assert.deepEqual(actual, wanted, `${label}: inactive`)
  }
  if (expected.via) {
    assert.deepEqual(
      property.via.map((v) => [v.variable, v.source.className ?? v.source.selector]),
      expected.via,
      `${label}: via`,
    )
  }
}

/** One demo element and what each listed property must show. */
interface Case {
  title: string
  stamp: string
  nth?: number
  has?: string
  lacks?: string
  lastChild?: boolean
  /** Viewport width in px. Defaults to 1280, which is lg. */
  width?: number
  props: Record<string, Expect>
}

const CASES: Case[] = [
  {
    title: 'page root',
    stamp: 'src/App.tsx:7',
    props: {
      'background-color': { tw: 'bg-zinc-50', tokens: ['--color-zinc-50'] },
      'font-family': { tw: 'font-sans', tokens: ['--font-sans'] },
      color: { tw: 'text-zinc-900', tokens: ['--color-zinc-900'] },
      'min-height': { tw: 'min-h-screen', tokens: [] },
      'line-height': { inherited: { tag: 'html', rule: 'html' } },
    },
  },
  {
    title: 'site header',
    stamp: 'src/components/site-header.tsx:7',
    props: {
      'border-bottom-width': { tw: 'border-b', overridden: ['*'] },
      'border-bottom-color': { tw: 'border-zinc-200', tokens: ['--color-zinc-200'] },
      'border-top-width': { rule: '*', layer: 'base' },
      'background-color': { tw: 'bg-white', tokens: ['--color-white'] },
    },
  },
  {
    title: 'header bar',
    stamp: 'src/components/site-header.tsx:8',
    props: {
      height: { tw: 'h-16', tokens: ['--spacing'] },
      'max-width': { tw: 'max-w-5xl', tokens: ['--container-5xl'] },
      'padding-left': { tw: 'px-6', tokens: ['--spacing'] },
      'padding-right': { tw: 'px-6', tokens: ['--spacing'] },
      'padding-top': { rule: '*', layer: 'base' },
      'margin-left': { tw: 'mx-auto' },
      'justify-content': { tw: 'justify-between' },
    },
  },
  {
    title: 'logo link',
    stamp: 'src/components/site-header.tsx:9',
    props: {
      'font-size': { tw: 'text-lg', tokens: ['--text-lg'] },
      'line-height': { tw: 'text-lg', tokens: ['--text-lg--line-height'] },
      'font-weight': { tw: 'font-bold', tokens: ['--font-weight-bold'] },
      'letter-spacing': { tw: 'tracking-tight', tokens: ['--tracking-tight'] },
      color: { tw: 'text-zinc-900', overridden: ['a'] },
    },
  },
  {
    title: 'desktop nav, below md',
    stamp: 'src/components/site-header.tsx:12',
    width: 640,
    props: {
      display: { tw: 'hidden', inactive: [{ tw: 'md:flex', media: '(width >= 48rem)' }] },
      'column-gap': { tw: 'gap-6', tokens: ['--spacing'] },
      'font-size': { tw: 'text-sm', tokens: ['--text-sm'] },
      color: { tw: 'text-zinc-600', tokens: ['--color-zinc-600'] },
    },
  },
  {
    title: 'nav link',
    stamp: 'src/components/site-header.tsx:14',
    nth: 1,
    props: {
      color: {
        rule: 'a',
        layer: 'base',
        inherited: { tag: 'nav', tw: 'text-zinc-600' },
        tokens: ['--color-zinc-600'],
        inactive: [{ tw: 'hover:text-zinc-900', states: [':hover'] }],
      },
      'font-size': { inherited: { tag: 'nav', tw: 'text-sm' }, tokens: ['--text-sm'] },
    },
  },
  {
    title: 'pricing section',
    stamp: 'src/components/pricing-section.tsx:31',
    props: {
      'padding-top': { tw: 'py-16', tokens: ['--spacing'] },
      'padding-bottom': { tw: 'py-16', tokens: ['--spacing'] },
      'max-width': { tw: 'max-w-5xl', tokens: ['--container-5xl'] },
      'margin-right': { tw: 'mx-auto' },
    },
  },
  {
    title: 'pricing heading',
    stamp: 'src/components/pricing-section.tsx:33',
    props: {
      'font-size': { tw: 'text-3xl', tokens: ['--text-3xl'] },
      'font-weight': { tw: 'font-bold', tokens: ['--font-weight-bold'], overridden: ['h2'] },
      'letter-spacing': { tw: 'tracking-tight', tokens: ['--tracking-tight'] },
      'text-align': { inherited: { tag: 'div', tw: 'text-center' } },
    },
  },
  {
    title: 'pricing subtitle',
    stamp: 'src/components/pricing-section.tsx:34',
    props: {
      'margin-top': { tw: 'mt-2', tokens: ['--spacing'], overridden: ['*'] },
      color: { tw: 'text-zinc-600' },
      // Tailwind's base styles set no font size, so the browser default applies: no row.
      'font-size': { absent: true },
    },
  },
  {
    title: 'billing toggle',
    stamp: 'src/components/pricing-section.tsx:38',
    props: {
      display: { tw: 'inline-flex' },
      'border-top-left-radius': { tw: 'rounded-lg', tokens: ['--radius-lg'] },
      'background-color': { tw: 'bg-zinc-100', tokens: ['--color-zinc-100'] },
      'padding-top': { tw: 'p-1', tokens: ['--spacing'] },
      'padding-left': { tw: 'p-1', tokens: ['--spacing'] },
    },
  },
  {
    title: 'active billing button',
    stamp: 'src/components/pricing-section.tsx:42',
    has: 'bg-white',
    props: {
      'background-color': { tw: 'bg-white', overridden: ['button'] },
      'box-shadow': { tw: 'shadow-sm', via: [['--tw-shadow', 'shadow-sm']] },
      'padding-top': { tw: 'py-1.5', tokens: ['--spacing'] },
      'padding-left': { tw: 'px-4', tokens: ['--spacing'] },
      color: { tw: 'text-zinc-900' },
    },
  },
  {
    title: 'inactive billing button',
    stamp: 'src/components/pricing-section.tsx:42',
    lacks: 'bg-white',
    props: {
      color: { tw: 'text-zinc-500', inactive: [{ tw: 'hover:text-zinc-900', states: [':hover'] }] },
      'background-color': { rule: 'button', layer: 'base' },
      'font-weight': { tw: 'font-medium', tokens: ['--font-weight-medium'] },
      'transition-property': { tw: 'transition-colors' },
    },
  },
  {
    title: 'plan grid, below md',
    stamp: 'src/components/pricing-section.tsx:58',
    width: 640,
    props: {
      display: { tw: 'grid' },
      'row-gap': { tw: 'gap-6', tokens: ['--spacing'] },
      'margin-top': { tw: 'mt-10', tokens: ['--spacing'] },
      'grid-template-columns': { inactive: [{ tw: 'md:grid-cols-3', media: '(width >= 48rem)' }] },
    },
  },
  {
    title: 'plain plan card',
    stamp: 'src/components/ui/card.tsx:6',
    lacks: 'ring-2',
    props: {
      'border-top-left-radius': { tw: 'rounded-card', tokens: ['--radius-card'] },
      'border-top-width': { tw: 'border' },
      'border-top-color': { tw: 'border-zinc-200', tokens: ['--color-zinc-200'] },
      'box-shadow': { tw: 'shadow-sm', via: [['--tw-shadow', 'shadow-sm']] },
      position: { tw: 'relative' },
      'flex-direction': { tw: 'flex-col' },
    },
  },
  {
    title: 'popular plan card',
    stamp: 'src/components/ui/card.tsx:6',
    has: 'ring-2',
    props: {
      'border-top-color': { tw: 'border-brand-500', tokens: ['--color-brand-500'] },
      'box-shadow': {
        tw: 'ring-2',
        tokens: ['--color-brand-500'],
        via: [
          ['--tw-ring-shadow', 'ring-2'],
          ['--tw-ring-color', 'ring-brand-500'],
          ['--tw-shadow', 'shadow-sm'],
        ],
        overridden: ['shadow-sm'],
      },
    },
  },
  {
    title: 'card header',
    stamp: 'src/components/ui/card.tsx:14',
    props: {
      'padding-top': { tw: 'p-6', tokens: ['--spacing'] },
      'padding-right': { tw: 'p-6', tokens: ['--spacing'] },
      'row-gap': { tw: 'gap-1.5', tokens: ['--spacing'] },
      'flex-direction': { tw: 'flex-col' },
    },
  },
  {
    title: 'card title',
    stamp: 'src/components/ui/card.tsx:18',
    props: {
      'font-size': { tw: 'text-lg', tokens: ['--text-lg'], overridden: ['h3'] },
      'font-weight': { tw: 'font-semibold', tokens: ['--font-weight-semibold'] },
      color: { tw: 'text-zinc-900' },
    },
  },
  {
    title: 'card description',
    stamp: 'src/components/ui/card.tsx:22',
    props: {
      'font-size': { tw: 'text-sm', tokens: ['--text-sm'] },
      color: { tw: 'text-zinc-500', tokens: ['--color-zinc-500'] },
    },
  },
  {
    title: 'card content and footer padding',
    stamp: 'src/components/ui/card.tsx:30',
    props: {
      'margin-top': { tw: 'mt-auto', overridden: ['*'] },
      'padding-bottom': { tw: 'pb-6', tokens: ['--spacing'] },
      'padding-left': { tw: 'px-6', tokens: ['--spacing'] },
      'align-items': { tw: 'items-center' },
    },
  },
  {
    title: 'price',
    stamp: 'src/components/plan-card.tsx:34',
    props: {
      'font-size': { tw: 'text-4xl', tokens: ['--text-4xl'] },
      'line-height': { tw: 'text-4xl', tokens: ['--text-4xl--line-height'] },
      'font-weight': { tw: 'font-bold', tokens: ['--font-weight-bold'] },
    },
  },
  {
    title: 'feature list',
    stamp: 'src/components/plan-card.tsx:37',
    props: {
      'margin-top': { tw: 'mt-6', tokens: ['--spacing'] },
      'list-style-type': { rule: 'ul', layer: 'base' },
      color: { tw: 'text-zinc-600' },
    },
  },
  {
    title: 'first feature (space-y-2 from its parent)',
    stamp: 'src/components/plan-card.tsx:39',
    nth: 0,
    props: {
      'margin-bottom': { tw: 'space-y-2', owner: 'ul', tokens: ['--spacing'], via: [['--tw-space-y-reverse', 'space-y-2']], overridden: ['*'] },
      'margin-top': { tw: 'space-y-2', owner: 'ul', tokens: ['--spacing'] },
      'font-size': { inherited: { tag: 'ul', tw: 'text-sm' }, tokens: ['--text-sm'] },
      color: { inherited: { tag: 'ul', tw: 'text-zinc-600' } },
      'column-gap': { tw: 'gap-2' },
    },
  },
  {
    title: 'last feature (space-y-2 skips it)',
    stamp: 'src/components/plan-card.tsx:39',
    lastChild: true,
    props: {
      'margin-bottom': { rule: '*', layer: 'base' },
    },
  },
  {
    title: 'feature dot',
    stamp: 'src/components/plan-card.tsx:40',
    props: {
      width: { tw: 'size-1.5', tokens: ['--spacing'] },
      height: { tw: 'size-1.5', tokens: ['--spacing'] },
      'background-color': { tw: 'bg-brand-500', tokens: ['--color-brand-500'] },
      'border-top-left-radius': { tw: 'rounded-full' },
    },
  },
  {
    title: 'primary plan button',
    stamp: 'src/components/ui/button.tsx:30',
    has: 'bg-brand-600',
    props: {
      'background-color': {
        tw: 'bg-brand-600',
        tokens: ['--color-brand-600'],
        inactive: [{ tw: 'hover:bg-brand-700', states: [':hover'] }],
      },
      color: { tw: 'text-white', tokens: ['--color-white'] },
      height: { tw: 'h-10', tokens: ['--spacing'] },
      width: { tw: 'w-full' },
      opacity: { rule: 'button', inactive: [{ tw: 'disabled:opacity-50', states: [':disabled'] }] },
      'outline-color': { inactive: [{ tw: 'focus-visible:outline-brand-500', states: [':focus-visible'] }] },
      'font-family': { rule: 'button', inherited: { tag: 'div', tw: 'font-sans' }, tokens: ['--font-sans'] },
    },
  },
  {
    title: 'popular badge',
    stamp: 'src/components/ui/badge.tsx:20',
    props: {
      'background-color': { tw: 'bg-brand-100', tokens: ['--color-brand-100'] },
      color: { tw: 'text-brand-700', tokens: ['--color-brand-700'] },
      'padding-left': { tw: 'px-2.5', tokens: ['--spacing'] },
      'padding-top': { tw: 'py-0.5', tokens: ['--spacing'] },
      'font-size': { tw: 'text-xs', tokens: ['--text-xs'] },
      'border-top-left-radius': { tw: 'rounded-full' },
    },
  },
  {
    title: 'newsletter section',
    stamp: 'src/components/newsletter.tsx:14',
    props: {
      'background-color': { tw: 'bg-brand-50', tokens: ['--color-brand-50'] },
    },
  },
  {
    title: 'newsletter heading',
    stamp: 'src/components/newsletter.tsx:16',
    props: {
      'font-size': { tw: 'text-xl', tokens: ['--text-xl'] },
      'font-weight': { tw: 'font-semibold' },
      'text-align': { inherited: { tag: 'div', tw: 'text-center' } },
    },
  },
  {
    title: 'email input',
    stamp: 'src/components/ui/input.tsx:6',
    props: {
      height: { tw: 'h-10' },
      'border-top-color': { tw: 'border-zinc-300', tokens: ['--color-zinc-300'] },
      'padding-left': { tw: 'px-3', tokens: ['--spacing'] },
      'outline-width': { inactive: [{ tw: 'focus-visible:outline-2', states: [':focus-visible'] }] },
      'font-size': { tw: 'text-sm', overridden: ['input'] },
    },
  },
  {
    title: 'footer',
    stamp: 'src/App.tsx:13',
    props: {
      'padding-top': { tw: 'py-8', tokens: ['--spacing'] },
      'text-align': { tw: 'text-center' },
      'font-size': { tw: 'text-xs', tokens: ['--text-xs'] },
      color: { tw: 'text-zinc-500' },
    },
  },
]

describe('style provenance on the demo app (milestone 4 check)', () => {
  test('the demo rendered and its CSS is Tailwind v4 output', () => {
    assert.ok(html.includes('data-ann-loc'), 'demo markup has stamps')
    assert.match(css, /tailwindcss v4/)
  })

  test(`checks at least 20 elements`, () => {
    assert.ok(CASES.length >= 20, `${CASES.length} cases`)
  })

  for (const c of CASES) {
    test(`${c.title} (${c.stamp})`, () => {
      const { find, report } = setup(c.width)
      const element = find(c.stamp, c)
      const get = report(element)
      for (const [property, expected] of Object.entries(c.props)) check(get(property), expected, c.title, property)
    })
  }

  test('at md and up, md: classes win and the hidden nav shows', () => {
    const { find, report } = setup(1024)
    check(report(find('src/components/site-header.tsx:12'))('display'), { tw: 'md:flex', overridden: ['hidden'] }, 'nav at md')
    check(
      report(find('src/components/pricing-section.tsx:58'))('grid-template-columns'),
      { tw: 'md:grid-cols-3' },
      'grid at md',
    )
  })

  test('while hovered, hover: classes win and the base class is overridden', () => {
    const { find, report } = setup()
    const button = find('src/components/ui/button.tsx:30', { has: 'bg-brand-600' })
    button.states.add(':hover')
    check(report(button)('background-color'), { tw: 'hover:bg-brand-700', tokens: ['--color-brand-700'], overridden: ['bg-brand-600', 'button'] }, 'hovered button')
  })

  test('with keyboard focus forced by state preview, focus-visible: classes win on the input', () => {
    const { find, report } = setup()
    const input = find('src/components/ui/input.tsx:6')
    input.states.add(':focus-visible')
    input.states.add(':focus')
    check(report(input)('outline-width'), { tw: 'focus-visible:outline-2' }, 'focused input')
  })

  test('every Tailwind winner on every stamped element names a class the element (or its ancestor) has', () => {
    const { stamped, engine, view } = setup()
    let checked = 0
    for (const element of stamped) {
      for (const property of engine.report(view(element)).properties) {
        const source = property.winner?.source
        if (!source || source.kind !== 'tailwind') continue
        checked++
        let owner: FakeElement | null = element
        if (source.classOwner) {
          owner = element.parent
          while (owner && !(owner.tag === source.classOwner && owner.classes.includes(source.className!))) owner = owner.parent
        }
        assert.ok(owner?.classes.includes(source.className!), `${source.className} is not on <${element.tag}> or its ${source.classOwner}`)
      }
    }
    assert.ok(checked > 200, `checked ${checked} winners`)
  })

  test('only Firefox-only selectors were beyond the stand-in DOM', () => {
    for (const entry of unsupported) assert.match(entry, /:-moz-/, entry)
  })
})

after(() => {
  // Vite may leave handles open briefly; nothing else to clean.
})
