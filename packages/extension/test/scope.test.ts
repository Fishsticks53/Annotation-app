// Milestone 9: the scope picker's choices, and how a draft on the element's
// classes becomes a write at the usage site or a theme token change.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { ClassAttrInfo } from '../src/edit/model.ts'
import {
  defaultScope,
  scopeOptions,
  tokenChange,
  tokenRows,
  usageChips,
  usagePlan,
  type ScopeInput,
} from '../src/edit/scope.ts'
import type { TokenLookup, UsageTarget } from '../src/helper-client.ts'

const forwarded: ClassAttrInfo = {
  kind: 'call',
  callee: 'cn',
  staticParts: [],
  editable: [],
  conditional: [],
  dynamic: true,
  canAdd: false,
  addRefusal: 'computed',
  spreadAfter: false,
  forwardsClassName: true,
  mergesClassName: true,
}

const target = (classes: string[] = [], text: string | null = 'Subscribe'): UsageTarget => ({
  file: 'src/components/newsletter.tsx',
  line: 22,
  column: 13,
  name: 'Button',
  component: 'Newsletter',
  fileHash: 'a'.repeat(64),
  classAttr: {
    ...forwarded,
    kind: classes.length ? 'string' : 'none',
    callee: null,
    staticParts: classes.length ? [classes.join(' ')] : [],
    editable: classes,
    dynamic: false,
    canAdd: true,
    addRefusal: null,
    forwardsClassName: false,
    mergesClassName: false,
  },
  text: text === null ? { editable: false, value: null, reason: 'No plain text here.' } : { editable: true, value: text, reason: null },
})

const site = { file: 'src/components/newsletter.tsx', line: 22, column: 13, name: 'Button', component: 'Newsletter', grade: 'likely' as const }

function input(overrides: Partial<ScopeInput> = {}): ScopeInput {
  return {
    location: {
      file: 'src/components/ui/button.tsx',
      line: 31,
      tag: 'button',
      component: 'Button',
      sharedUse: { component: 'Button', count: 4, sites: [], truncated: false, partial: false },
      classAttr: forwarded,
    },
    instances: 4,
    site,
    target: { value: target(), error: null, loading: false },
    tokens: [{ name: '--color-brand-600', defined: true, file: 'src/index.css', line: 12, value: 'oklch(0.51 0.22 270)', inline: false }],
    ...overrides,
  }
}

const byScope = (options: ReturnType<typeof scopeOptions>) => Object.fromEntries(options.map((o) => [o.scope, o]))

describe('scope options', () => {
  test('offers this use, the component and the token for a shared component with a readable usage site', () => {
    const options = byScope(scopeOptions(input()))
    assert.equal(options.usage.available, true)
    assert.match(options.usage.detail, /<Button> in src\/components\/newsletter\.tsx:22/)
    assert.match(options.definition.detail, /changes every Button \(4 places\)/)
    assert.equal(options.token.available, true)
    assert.match(options.token.detail, /src\/index\.css/)
    assert.equal(defaultScope(scopeOptions(input()), 4), 'usage')
  })

  test('says why this use or the token is not available, and then starts on the component', () => {
    const notInComponent = byScope(scopeOptions(input({ location: { ...input().location, component: null, sharedUse: null } })))
    assert.match(notInComponent.usage.reason!, /not inside a component/)
    assert.match(byScope(scopeOptions(input({ site: null }))).usage.reason!, /did not say where/)
    assert.match(byScope(scopeOptions(input({ site: { ...site, grade: 'guess' } }))).usage.reason!, /only a guess/)
    assert.match(byScope(scopeOptions(input({ target: { value: null, error: null, loading: true } }))).usage.reason!, /Checking/)
    assert.equal(byScope(scopeOptions(input({ target: { value: null, error: 'Not tied to Button', loading: false } }))).usage.reason, 'Not tied to Button')
    const missing: TokenLookup[] = [{ name: '--color-blue-500', defined: false, reason: 'default', places: [] }]
    assert.match(byScope(scopeOptions(input({ tokens: missing }))).token.reason!, /Tailwind's own/)
    assert.match(byScope(scopeOptions(input({ tokens: [] }))).token.reason!, /No style/)
    assert.equal(defaultScope(scopeOptions(input({ site: null })), 4), 'definition')
    // Not shared: the component is the default even when the usage site can be written.
    assert.equal(defaultScope(scopeOptions(input()), 1), 'definition')
  })
})

describe('this use', () => {
  test('chips mark the classes the usage site writes; the rest are overrides', () => {
    assert.deepEqual(usageChips(['inline-flex', 'px-4', 'w-full', 'px-4'], target(['w-full', 'mt-2'])), [
      { name: 'inline-flex', kind: 'override' },
      { name: 'px-4', kind: 'override' },
      { name: 'w-full', kind: 'usage' },
      { name: 'mt-2', kind: 'usage' },
    ])
  })

  test('a swap of a class set inside the component becomes an addition at the usage site', () => {
    const plan = usagePlan({
      draft: { changes: { 'px-4': { kind: 'replace', to: 'px-8' }, 'bg-brand-600': { kind: 'replace', to: 'bg-emerald-600' } }, added: ['shadow-md'], text: null },
      definition: forwarded,
      tag: 'button',
      component: 'Button',
      target: target(),
    })
    assert.deepEqual(plan.change, {
      type: 'element',
      ops: [
        { op: 'add', class: 'px-8' },
        { op: 'add', class: 'bg-emerald-600' },
        { op: 'add', class: 'shadow-md' },
      ],
      text: null,
    })
    // tailwind-merge drops the old class, so the page preview swaps it.
    assert.deepEqual(plan.preview, [
      { op: 'replace', from: 'px-4', to: 'px-8' },
      { op: 'replace', from: 'bg-brand-600', to: 'bg-emerald-600' },
      { op: 'add', class: 'shadow-md' },
    ])
    assert.deepEqual(plan.refusals, [])
    assert.deepEqual(plan.notes, [])
  })

  test('classes the usage site writes are changed there, and its text is edited there', () => {
    const plan = usagePlan({
      draft: { changes: { 'w-full': { kind: 'replace', to: 'w-1/2' }, 'mt-2': { kind: 'remove' } }, added: [], text: 'Sign up' },
      definition: forwarded,
      tag: 'button',
      component: 'Button',
      target: target(['w-full', 'mt-2']),
    })
    assert.deepEqual(plan.change, {
      type: 'element',
      ops: [
        { op: 'replace', from: 'w-full', to: 'w-1/2' },
        { op: 'remove', class: 'mt-2' },
      ],
      text: { from: 'Subscribe', to: 'Sign up' },
    })
  })

  test('refuses removing a class set inside the component, classes on an element that does not forward className, and text that is not plain', () => {
    const removing = usagePlan({ draft: { changes: { 'px-4': { kind: 'remove' } }, added: [], text: null }, definition: forwarded, tag: 'button', component: 'Button', target: target() })
    assert.equal(removing.change, null)
    assert.match(removing.refusals[0]!, /px-4 is set inside Button, so it cannot be removed for this use only/)

    const closed = usagePlan({
      draft: { changes: {}, added: ['px-8'], text: null },
      definition: { ...forwarded, forwardsClassName: false, mergesClassName: false },
      tag: 'button',
      component: 'Button',
      target: target(),
    })
    assert.equal(closed.change, null)
    assert.match(closed.refusals[0]!, /does not pass its className prop to this <button>/)

    const noText = usagePlan({ draft: { changes: {}, added: [], text: 'Hi' }, definition: forwarded, tag: 'button', component: 'Button', target: target([], null) })
    assert.deepEqual(noText.refusals, ['No plain text here.'])
  })

  test('without tailwind-merge, a swap adds the class and says both apply', () => {
    const plan = usagePlan({
      draft: { changes: { 'px-4': { kind: 'replace', to: 'px-8' } }, added: [], text: null },
      definition: { ...forwarded, callee: 'clsx', mergesClassName: false },
      tag: 'button',
      component: 'Button',
      target: target(),
    })
    assert.deepEqual(plan.preview, [{ op: 'add', class: 'px-8' }])
    assert.match(plan.notes[0]!, /without tailwind-merge, so px-4 and px-8 both apply/)
    assert.ok(plan.change)
  })
})

describe('the token', () => {
  const properties = [
    { property: 'background-color', tokens: ['--color-brand-600'], winner: { source: { className: 'bg-brand-600' } } },
    { property: 'outline-color', tokens: ['--color-brand-500'], winner: { source: { className: 'focus-visible:outline-brand-500' } } },
    { property: 'color', tokens: [], winner: { source: { className: 'text-white' } } },
  ]
  const lookups: TokenLookup[] = [
    { name: '--color-brand-600', defined: true, file: 'src/index.css', line: 12, value: 'oklch(0.51 0.22 270)', inline: false },
    { name: '--color-brand-500', defined: true, file: 'src/theme.css', line: 3, value: 'oklch(0.58 0.2 270)', inline: true },
    { name: '--color-white', defined: false, reason: 'default', places: [] },
  ]

  test('rows list the project tokens behind the element, with the classes that use them', () => {
    const rows = tokenRows(properties, lookups)
    assert.deepEqual(
      rows.map((r) => [r.name, r.usedBy, r.properties, r.inline]),
      [
        ['--color-brand-600', ['bg-brand-600'], ['background-color'], false],
        ['--color-brand-500', ['focus-visible:outline-brand-500'], ['outline-color'], true],
      ],
    )
  })

  test('a token change is sent one stylesheet at a time, and only for values that changed', () => {
    const rows = tokenRows(properties, lookups)
    assert.equal(tokenChange(rows, {}), null)
    assert.equal(tokenChange(rows, { '--color-brand-600': ' oklch(0.51 0.22 270) ' }), null)
    assert.deepEqual(tokenChange(rows, { '--color-brand-600': '#2563eb ' }), {
      file: 'src/index.css',
      changes: [{ name: '--color-brand-600', from: 'oklch(0.51 0.22 270)', to: '#2563eb' }],
    })
    const both = tokenChange(rows, { '--color-brand-600': '#2563eb', '--color-brand-500': '#3b82f6' })
    assert.ok(both && 'error' in both)
    assert.match(both.error, /src\/index\.css and src\/theme\.css/)
  })
})
