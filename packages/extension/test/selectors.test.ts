import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  compareSpecificity,
  cssUnescape,
  parseClassVariants,
  selectorClasses,
  specificity,
  splitSelectorList,
  stripStatePseudos,
  targetsPseudoElement,
} from '../src/styles/selectors.ts'

describe('selector lists', () => {
  test('split at top-level commas only', () => {
    assert.deepEqual(splitSelectorList('a, b > c,:is(d, e) f,[x="1,2"]'), ['a', 'b > c', ':is(d, e) f', '[x="1,2"]'])
    assert.deepEqual(splitSelectorList('.a\\,b, .c'), ['.a\\,b', '.c'])
  })
})

describe('specificity', () => {
  const cases: Array<[string, [number, number, number]]> = [
    ['*', [0, 0, 0]],
    ['li', [0, 0, 1]],
    ['ul li', [0, 0, 2]],
    ['.p-4', [0, 1, 0]],
    ['.hover\\:bg-x:hover', [0, 2, 0]],
    ['#id .a b', [1, 1, 1]],
    ['a[href]', [0, 1, 1]],
    [':where(.space-y-2 > :not(:last-child))', [0, 0, 0]],
    [':is(.a, #b) c', [1, 0, 1]],
    [':not(.a, .b.c)', [0, 2, 0]],
    ['abbr:where([title])', [0, 0, 1]],
    ['li:nth-child(2n of .x)', [0, 2, 1]],
    ['p::before', [0, 0, 2]],
    ['p:first-line', [0, 0, 2]],
    ['.group-hover\\:underline:is(:where(.group):hover *)', [0, 2, 0]],
    ['.size-1\\.5', [0, 1, 0]],
  ]
  for (const [selector, expected] of cases) {
    test(selector, () => assert.deepEqual(specificity(selector), expected))
  }

  test('compares a, then b, then c', () => {
    assert.ok(compareSpecificity([0, 1, 0], [0, 0, 9]) > 0)
    assert.ok(compareSpecificity([1, 0, 0], [0, 9, 9]) > 0)
    assert.equal(compareSpecificity([0, 1, 1], [0, 1, 1]), 0)
  })
})

describe('state pseudo-classes', () => {
  test('removes :hover and friends and lists them', () => {
    assert.deepEqual(stripStatePseudos('.hover\\:bg-x:hover'), { selector: '.hover\\:bg-x', removed: [':hover'] })
    assert.deepEqual(stripStatePseudos('.focus-visible\\:o:focus-visible'), { selector: '.focus-visible\\:o', removed: [':focus-visible'] })
  })

  test('leaves structural pseudo-classes and selectors without states alone', () => {
    assert.deepEqual(stripStatePseudos('li:first-child'), { selector: 'li:first-child', removed: [] })
    assert.deepEqual(stripStatePseudos('.p-4'), { selector: '.p-4', removed: [] })
  })

  test('strips inside :is() and :where() but not :not()', () => {
    assert.equal(stripStatePseudos('.x:is(:where(.group):hover *)').selector, '.x:is(:where(.group) *)')
    assert.equal(stripStatePseudos('a:not(:hover)').selector, 'a:not(:hover)')
  })

  test('an emptied compound becomes *', () => {
    assert.deepEqual(stripStatePseudos('.peer:checked ~ :hover'), { selector: '.peer ~ *', removed: [':checked', ':hover'] })
  })
})

describe('pseudo-elements', () => {
  test('selectors for ::before, ::placeholder and :after target pseudo-elements', () => {
    assert.ok(targetsPseudoElement('.placeholder\\:text-x::placeholder'))
    assert.ok(targetsPseudoElement('p:after'))
    assert.ok(!targetsPseudoElement('*'))
    assert.ok(!targetsPseudoElement('.a:hover'))
  })

  test('a pseudo-element inside an argument does not count', () => {
    assert.ok(!targetsPseudoElement(':not([data-x="::a"])'))
  })
})

describe('class names in selectors', () => {
  test('unescapes Tailwind class names', () => {
    assert.equal(cssUnescape('hover\\:bg-brand-700'), 'hover:bg-brand-700')
    assert.equal(cssUnescape('size-1\\.5'), 'size-1.5')
    assert.equal(cssUnescape('\\31 0'), '10')
    assert.equal(cssUnescape('w-\\[17px\\]'), 'w-[17px]')
  })

  test('finds every class, including inside :where()', () => {
    assert.deepEqual(selectorClasses('.md\\:hover\\:bg-x:hover'), ['md:hover:bg-x'])
    assert.deepEqual(selectorClasses(':where(.space-y-2 > :not(:last-child))'), ['space-y-2'])
    assert.deepEqual(selectorClasses('a[class=".nope"].yes'), ['yes'])
  })

  test('reads Tailwind variants and the important modifier', () => {
    assert.deepEqual(parseClassVariants('md:hover:bg-brand-700'), { variants: ['md', 'hover'], utility: 'bg-brand-700', important: false })
    assert.deepEqual(parseClassVariants('[&>*]:p-2'), { variants: ['[&>*]'], utility: 'p-2', important: false })
    assert.deepEqual(parseClassVariants('bg-[url(a:b)]'), { variants: [], utility: 'bg-[url(a:b)]', important: false })
    assert.deepEqual(parseClassVariants('!p-4'), { variants: [], utility: 'p-4', important: true })
    assert.deepEqual(parseClassVariants('md:p-4!'), { variants: ['md'], utility: 'p-4', important: true })
  })
})
