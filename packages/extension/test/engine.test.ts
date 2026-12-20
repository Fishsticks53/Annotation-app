import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { ProvenanceEngine } from '../src/styles/engine.ts'
import { conditionLabel, isBaseOnly, looksLikeColor, sourceName, waitingOn } from '../src/styles/labels.ts'
import { buildModel, compareLayerKeys, resolveNesting, type EvaluateCondition } from '../src/styles/model.ts'
import { shorthandsFor, toPhysical } from '../src/styles/properties.ts'
import type { PropertyReport } from '../src/styles/report.ts'
import { parseCss } from './support/css.ts'
import { parseHtml, viewFactory } from './support/dom.ts'

const always: EvaluateCondition = (kind, text) => (kind === 'media' ? !text.includes('48rem') : true)

/** Builds the page from CSS and markup, and returns the report for the element with id="t". */
function run(css: string, markup: string, options: { evaluate?: EvaluateCondition; hover?: boolean } = {}) {
  const dom = parseHtml(markup)
  const target = dom.all().find((el) => el.attributes.get('id') === 't')!
  if (options.hover) target.states.add(':hover')
  const engine = new ProvenanceEngine(buildModel([{ id: null, rules: parseCss(css) }], options.evaluate ?? always))
  const { properties, styledClasses } = engine.report(viewFactory()(target))
  const get = (name: string): PropertyReport => {
    const found = properties.find((p) => p.property === name)
    assert.ok(found, `no ${name}`)
    return found
  }
  return { get, properties, styledClasses }
}

const winner = (p: PropertyReport) => p.winner && sourceName(p.winner.source)

describe('cascade order', () => {
  test('specificity, then order', () => {
    const { get } = run('#t { color: red } .a { color: blue } div { color: green }', '<div id="t" class="a"></div>')
    assert.equal(winner(get('color')), '#t')
    assert.deepEqual(get('color').overridden.map((e) => e.source.selector), ['.a', 'div'])
    const later = run('.a { color: red } .b { color: blue }', '<div id="t" class="a b"></div>')
    assert.equal(later.get('color').winner?.source.selector, '.b')
  })

  test('unlayered beats layered, later layers beat earlier ones, whatever the specificity', () => {
    const css = '@layer base, utilities; @layer utilities { .a { color: blue } } @layer base { #t { color: red } } div { color: green }'
    assert.equal(winner(run(css, '<div id="t" class="a"></div>').get('color')), 'div')
    const layered = '@layer base, utilities; @layer utilities { .a { color: blue } } @layer base { #t { color: red } }'
    assert.equal(run(layered, '<div id="t" class="a"></div>').get('color').winner?.source.selector, '.a')
  })

  test('!important reverses layer order and beats the style attribute', () => {
    const css = '@layer base, utilities; @layer utilities { .a { color: blue !important } } @layer base { div { color: red !important } }'
    const { get } = run(css, '<div id="t" class="a" style="color: green"></div>')
    assert.equal(get('color').winner?.source.selector, 'div')
    assert.equal(get('color').winner?.important, true)
  })

  test('the style attribute beats normal rules', () => {
    const { get } = run('#t { color: red }', '<div id="t" style="color: green"></div>')
    assert.equal(get('color').winner?.source.kind, 'inline')
    assert.equal(get('color').winner?.source.sheet, -1)
  })

  test('nested layers: unlayered rules in a layer beat its sub-layers', () => {
    const css = '@layer a { @layer b { #t { color: red } } .x { color: blue } }'
    assert.equal(run(css, '<div id="t" class="x"></div>').get('color').winner?.source.selector, '.x')
    assert.ok(compareLayerKeys([0, Infinity], [0, 0, Infinity]) > 0)
    assert.ok(compareLayerKeys([Infinity], [3, Infinity]) > 0)
  })
})

describe('states and conditions', () => {
  const css = '@layer utilities { .bg-a { background-color: red } .hover\\:bg-b:hover { background-color: blue } .hidden { display: none } @media (width >= 48rem) { .md\\:flex { display: flex } } }'
  const markup = '<div id="t" class="bg-a hover:bg-b hidden md:flex"></div>'

  test('a hover: rule waits on :hover', () => {
    const p = run(css, markup).get('background-color')
    assert.equal(winner(p), 'bg-a')
    assert.equal(p.inactive.length, 1)
    assert.deepEqual(p.inactive[0]!.states, [':hover'])
    assert.deepEqual(p.inactive[0]!.source.variants, ['hover'])
    assert.deepEqual(waitingOn(p.inactive[0]!), ['on hover'])
  })

  test('while hovered, the hover: rule wins', () => {
    const p = run(css, markup, { hover: true }).get('background-color')
    assert.equal(winner(p), 'hover:bg-b')
    assert.deepEqual(p.overridden.map((e) => e.source.className), ['bg-a'])
  })

  test('a breakpoint rule waits on its media query', () => {
    const p = run(css, markup).get('display')
    assert.equal(winner(p), 'hidden')
    assert.equal(p.inactive[0]?.source.className, 'md:flex')
    assert.deepEqual(waitingOn(p.inactive[0]!), ['at 48rem (768px) and up'])
    const wide = run(css, markup, { evaluate: () => true }).get('display')
    assert.equal(winner(wide), 'md:flex')
  })

  test('container queries cannot be checked and stay inactive', () => {
    const p = run('@container (width > 20rem) { #t { color: red } }', '<div id="t"></div>', { evaluate: () => null }).get('color')
    assert.equal(p.winner, null)
    assert.deepEqual(waitingOn(p.inactive[0]!), ['in a container (width > 20rem) (not checked)'])
  })

  test('pseudo-element rules are left out', () => {
    const { properties } = run('.x::placeholder { color: red } .x::before { content: "a" }', '<input id="t" class="x">')
    assert.equal(properties.find((p) => p.property === 'color'), undefined)
  })
})

describe('tokens, variables and inheritance', () => {
  const theme = ':root, :host { --color-brand-500: oklch(0.5 0.2 270); --spacing: 0.25rem; --font-sans: system-ui; --default-font: var(--font-sans) } '

  test('a theme variable in the value is a token', () => {
    const p = run(`${theme} .bg-brand-500 { background-color: var(--color-brand-500) }`, '<div id="t" class="bg-brand-500"></div>').get('background-color')
    assert.deepEqual(p.tokens, ['--color-brand-500'])
  })

  test('theme variables that point at other theme variables list both', () => {
    const p = run(`${theme} html { font-family: var(--default-font, serif) }`, '<html><body><p id="t"></p></body></html>').get('font-family')
    assert.equal(p.inheritedFrom?.tag, 'html')
    assert.deepEqual(p.tokens, ['--default-font', '--font-sans'])
  })

  test('internal variables are traced to the class that set them', () => {
    const css = `${theme} @property --tw-ring-color { syntax: "*"; inherits: false } @layer utilities { .ring-2 { --tw-ring-shadow: 0 0 0 2px var(--tw-ring-color, currentcolor); box-shadow: var(--tw-ring-shadow) } .ring-brand-500 { --tw-ring-color: var(--color-brand-500) } }`
    const p = run(css, '<div id="t" class="ring-2 ring-brand-500"></div>').get('box-shadow')
    assert.equal(winner(p), 'ring-2')
    assert.deepEqual(p.via.map((v) => [v.variable, v.source.className]), [['--tw-ring-shadow', 'ring-2'], ['--tw-ring-color', 'ring-brand-500']])
    assert.deepEqual(p.tokens, ['--color-brand-500'])
  })

  test('non-inheriting registered variables are not taken from ancestors', () => {
    const css = '@property --tw-c { syntax: "*"; inherits: false } .p { --tw-c: var(--color-x) } :root { --color-x: red } #t { color: var(--tw-c) }'
    const p = run(css, '<div class="p"><span id="t"></span></div>').get('color')
    assert.deepEqual(p.tokens, [])
    assert.deepEqual(p.via, [])
  })

  test('inherited text styles name the ancestor and its class', () => {
    const css = `${theme} @layer utilities { .text-red { color: red } }`
    const p = run(css, '<div class="text-red"><p><span id="t"></span></p></div>').get('color')
    assert.equal(p.winner, null)
    assert.equal(p.inheritedFrom?.tag, 'div')
    assert.equal(p.inheritedFrom?.entry.source.className, 'text-red')
  })

  test('"inherit" in a reset still names where the value comes from', () => {
    const css = '@layer base { button { color: inherit } } @layer utilities { .text-red { color: red } }'
    const p = run(css, '<div class="text-red"><button id="t"></button></div>').get('color')
    assert.equal(p.winner?.source.selector, 'button')
    assert.equal(p.inheritedFrom?.entry.source.className, 'text-red')
  })

  test('a class on a parent that styles children names the parent', () => {
    const css = '@layer utilities { :where(.space-y-2 > :not(:last-child)) { margin-block-end: 8px } }'
    const p = run(css, '<ul class="space-y-2"><li id="t"></li><li></li></ul>').get('margin-bottom')
    assert.equal(p.winner?.source.className, 'space-y-2')
    assert.equal(p.winner?.source.classOwner, 'ul')
  })

  test('classes with no rule of their own are reported as unstyled', () => {
    const { styledClasses } = run('.a { color: red }', '<div id="t" class="a group"></div>')
    assert.deepEqual([...styledClasses], ['a'])
  })

  test('non-Tailwind class rules are plain rules', () => {
    const p = run('.card { color: red }', '<div id="t" class="card"></div>').get('color')
    assert.equal(p.winner?.source.kind, 'rule')
    assert.equal(p.winner?.source.className, null)
  })
})

describe('shorthands and logical properties', () => {
  test('logical properties land on the physical side for the writing direction', () => {
    const ltr = { direction: 'ltr', writingMode: 'horizontal-tb' } as const
    const rtl = { direction: 'rtl', writingMode: 'horizontal-tb' } as const
    const vertical = { direction: 'ltr', writingMode: 'vertical-rl' } as const
    assert.equal(toPhysical('padding-inline-start', ltr), 'padding-left')
    assert.equal(toPhysical('padding-inline-start', rtl), 'padding-right')
    assert.equal(toPhysical('margin-block-end', ltr), 'margin-bottom')
    assert.equal(toPhysical('margin-block-end', vertical), 'margin-left')
    assert.equal(toPhysical('inline-size', vertical), 'height')
    assert.equal(toPhysical('border-start-end-radius', ltr), 'border-top-right-radius')
    assert.equal(toPhysical('inset-inline-end', rtl), 'left')
    assert.equal(toPhysical('--x', rtl), '--x')
    assert.equal(toPhysical('color', rtl), 'color')
  })

  test('px-4 (padding-inline with var) shows on padding-left and padding-right', () => {
    const { get } = run(':root { --spacing: 4px } @layer utilities { .px-4 { padding-inline: calc(var(--spacing) * 4) } }', '<div id="t" class="px-4"></div>')
    assert.equal(get('padding-left').winner?.viaShorthand, 'padding-inline')
    assert.deepEqual(get('padding-right').tokens, ['--spacing'])
  })

  test('a longhand finds the shorthands that could have set it', () => {
    assert.deepEqual(shorthandsFor('padding-inline-start'), ['padding-inline', 'padding'])
    assert.deepEqual(shorthandsFor('border-top-width'), ['border-top', 'border-width', 'border'])
    assert.deepEqual(shorthandsFor('border-inline-start-color'), ['border-inline-color', 'border-inline', 'border-inline-start', 'border-color', 'border'])
    assert.deepEqual(shorthandsFor('border-top-left-radius'), ['border-radius'])
    assert.ok(shorthandsFor('row-gap').includes('gap'))
    assert.ok(shorthandsFor('top').includes('inset'))
  })
})

describe('model building', () => {
  test('nested rules resolve against their parent', () => {
    assert.equal(resolveNesting('&:hover', '.a, .b'), ':is(.a, .b):hover')
    assert.equal(resolveNesting('p', '.a'), ':is(.a) p')
    assert.equal(resolveNesting('.x\\&y', '.a'), ':is(.a) .x\\&y')
    const { get } = run('.a { color: red; &:hover { color: blue } }', '<div id="t" class="a"></div>', { hover: true })
    assert.equal(get('color').winner?.source.selector, ':is(.a):hover')
  })

  test('theme variables come from :root and :host, not --tw-*', () => {
    const model = buildModel([{ id: null, rules: parseCss(':root, :host { --color-a: red; --tw-x: 1 } .a { --color-b: blue }') }], always)
    assert.deepEqual([...model.themeVariables], ['--color-a'])
  })

  test('@property records whether a variable inherits', () => {
    const model = buildModel([{ id: null, rules: parseCss('@property --tw-a { syntax: "*"; inherits: false; initial-value: 0 }') }], always)
    assert.equal(model.registered.get('--tw-a'), false)
  })
})

describe('labels', () => {
  test('media queries in plain words', () => {
    assert.equal(conditionLabel({ kind: 'media', text: '(width >= 64rem)', active: false }), 'at 64rem (1024px) and up')
    assert.equal(conditionLabel({ kind: 'media', text: '(prefers-color-scheme: dark)', active: false }), 'in dark mode')
    assert.equal(conditionLabel({ kind: 'media', text: '(max-width: 600px)', active: false }), 'below 600px')
  })

  test('rows set only by base styles can be hidden', () => {
    const css = '@layer base { * { margin: 0 } h2 { font-weight: inherit } } @layer utilities { .mt-2 { margin-top: 8px } .font-bold { font-weight: 700 } }'
    const { get } = run(css, '<div class="font-bold"><h2 id="t" class="mt-2"></h2></div>')
    assert.ok(isBaseOnly(get('margin-left')))
    assert.ok(!isBaseOnly(get('margin-top')))
    assert.ok(!isBaseOnly(get('font-weight')))
  })

  test('colors get a swatch, other values do not', () => {
    assert.ok(looksLikeColor('oklch(0.5 0.2 270)'))
    assert.ok(looksLikeColor('#fff'))
    assert.ok(!looksLikeColor('16px'))
    assert.ok(!looksLikeColor('url(x)'))
  })
})
