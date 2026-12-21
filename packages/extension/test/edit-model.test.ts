import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  EMPTY_DRAFT,
  draftChange,
  draftOps,
  draftedName,
  isRawValue,
  isValidClass,
  pageOnlyClasses,
  previewClasses,
  withVariant,
  type ClassAttrInfo,
  type TextInfo,
} from '../src/edit/model.ts'

const info: ClassAttrInfo = {
  kind: 'call',
  callee: 'cn',
  staticParts: ['p-4 rounded'],
  editable: ['p-4', 'rounded'],
  conditional: ['bg-blue-500'],
  dynamic: true,
  canAdd: true,
  addRefusal: null,
  spreadAfter: false,
  forwardsClassName: false,
  mergesClassName: false,
}
const text: TextInfo = { editable: true, value: 'Pricing', reason: null }
const noText: TextInfo = { editable: false, value: null, reason: 'no text' }

describe('drafting an edit', () => {
  test('turns staged swaps, removals and additions into helper ops in source order', () => {
    const draft = { changes: { rounded: { kind: 'remove' as const }, 'p-4': { kind: 'replace' as const, to: 'p-6' } }, added: ['md:p-8'], text: null }
    assert.deepEqual(draftOps(draft, info), [
      { op: 'replace', from: 'p-4', to: 'p-6' },
      { op: 'remove', class: 'rounded' },
      { op: 'add', class: 'md:p-8' },
    ])
    assert.equal(draftedName(draft, 'rounded'), null)
    assert.equal(draftedName(draft, 'p-4'), 'p-6')
  })

  test('a draft that changes nothing saves nothing', () => {
    assert.equal(draftChange(EMPTY_DRAFT, info, text), null)
    assert.equal(draftChange({ ...EMPTY_DRAFT, text: ' Pricing ' }, info, text), null)
    assert.equal(draftChange({ ...EMPTY_DRAFT, changes: { 'p-4': { kind: 'replace', to: 'p-4' } } }, info, text), null)
    assert.equal(draftChange({ ...EMPTY_DRAFT, text: 'Plans' }, info, noText), null)
  })

  test('a text edit carries the text the panel showed, for the helper to check', () => {
    assert.deepEqual(draftChange({ ...EMPTY_DRAFT, text: ' Plans ' }, info, text), {
      type: 'element',
      ops: [],
      text: { from: 'Pricing', to: 'Plans' },
    })
  })
})

describe('the page preview', () => {
  test('applies ops to the classes on the page', () => {
    assert.deepEqual(previewClasses(['p-4', 'rounded', 'bg-white'], [{ op: 'replace', from: 'p-4', to: 'p-6' }]), ['p-6', 'rounded', 'bg-white'])
    assert.deepEqual(previewClasses(['p-4', 'rounded'], [{ op: 'remove', class: 'rounded' }, { op: 'add', class: 'shadow' }]), ['p-4', 'shadow'])
    // twMerge may have dropped a class from the page; the swap still shows the new one.
    assert.deepEqual(previewClasses(['rounded'], [{ op: 'replace', from: 'p-4', to: 'p-6' }]), ['rounded', 'p-6'])
    assert.deepEqual(previewClasses(['p-4', 'p-6'], [{ op: 'replace', from: 'p-4', to: 'p-6' }]), ['p-6'])
    assert.deepEqual(previewClasses(['p-4'], [{ op: 'add', class: 'p-4' }]), ['p-4'])
  })

  test('lists page classes the source does not write', () => {
    assert.deepEqual(pageOnlyClasses(['p-4', 'rounded', 'bg-blue-500', 'h-10', 'px-4'], info), ['h-10', 'px-4'])
  })
})

describe('typed classes', () => {
  test('accepts one class with variants and arbitrary values, refuses the rest', () => {
    for (const ok of ['p-4', 'md:hover:bg-brand-600', 'p-[17px]', '[&>*]:mt-2', 'w-1/2']) assert.equal(isValidClass(ok), true, ok)
    for (const bad of ['', 'p-4 m-2', 'a"b', "a'b", 'a`b', 'a\\b', '${x}', 'a&amp;b']) assert.equal(isValidClass(bad), false, bad)
  })

  test('spots raw values that skip the theme', () => {
    assert.equal(isRawValue('p-[17px]'), true)
    assert.equal(isRawValue('md:bg-[#123456]'), true)
    assert.equal(isRawValue('[&>*]:mt-2'), false)
    assert.equal(isRawValue('p-4'), false)
  })

  test('puts the chosen variant in front once', () => {
    assert.equal(withVariant('hover:', 'bg-brand-700'), 'hover:bg-brand-700')
    assert.equal(withVariant('hover:', 'hover:bg-brand-700'), 'hover:bg-brand-700')
    assert.equal(withVariant('', ' shadow '), 'shadow')
  })
})
