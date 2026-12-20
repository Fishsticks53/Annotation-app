import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { anchorFor, fingerprintOf, locate, resolveSelector, selectorFor, type DomAdapter } from '../src/queue/anchors.ts'
import { FakeElement, matches, parseHtml } from './support/dom.ts'

/** The stand-in DOM behind the same adapter the content script gives the real one. */
function adapter(root: FakeElement): DomAdapter<FakeElement> {
  const all = () => root.all()
  const text = (node: FakeElement): string => node.text + node.children.map(text).join('')
  return {
    body: () => all().find((n) => n.tag === 'body') ?? null,
    tag: (n) => n.tag,
    parent: (n) => n.parent,
    children: (n) => n.children,
    attr: (n, name) => n.attributes.get(name) ?? null,
    text,
    byStamp: (stamp) => all().filter((n) => n.attributes.get('data-ann-loc') === stamp),
    byId: (id) => all().filter((n) => n.attributes.get('id') === id),
    byTag: (tag) => all().filter((n) => n.tag === tag),
  }
}

const PAGE = `
<header data-ann-loc="src/App.tsx:3:5"><a href="/">Home</a></header>
<main data-ann-loc="src/App.tsx:4:5">
  <section id="pricing" data-ann-loc="src/pricing.tsx:2:3">
    <div data-ann-loc="src/plan-card.tsx:5:5"><h3 data-ann-loc="src/plan-card.tsx:6:7">Starter</h3><button data-ann-loc="src/plan-card.tsx:9:7">Choose plan</button></div>
    <div data-ann-loc="src/plan-card.tsx:5:5"><h3 data-ann-loc="src/plan-card.tsx:6:7">Pro</h3><button data-ann-loc="src/plan-card.tsx:9:7">Choose plan</button></div>
    <div data-ann-loc="src/plan-card.tsx:5:5"><h3 data-ann-loc="src/plan-card.tsx:6:7">Team</h3><button data-ann-loc="src/plan-card.tsx:9:7">Choose plan</button><span>Most popular</span></div>
  </section>
  <p><em>Prices in USD</em></p>
</main>`

function setup(markup = PAGE) {
  const root = parseHtml(markup)
  const dom = adapter(root)
  const find = (predicate: (n: FakeElement) => boolean, index = 0) => root.all().filter(predicate)[index]!
  return { root, dom, find }
}

describe('annotation anchors', () => {
  test('selectors are tag paths from body or a unique id, and match exactly the element they were made for', () => {
    const { root, dom, find } = setup()
    const proButton = find((n) => n.tag === 'button', 1)
    assert.equal(selectorFor(dom, proButton), '#pricing > div:nth-of-type(2) > button')
    const em = find((n) => n.tag === 'em')
    assert.equal(selectorFor(dom, em), 'body > main > p > em')
    for (const node of root.all().filter((n) => n.tag !== 'html' && n.tag !== 'body')) {
      const selector = selectorFor(dom, node)
      // Checked with the test DOM's own selector engine, written apart from the code under test.
      assert.deepEqual(root.all().filter((n) => matches(n, selector)), [node], selector)
      assert.equal(resolveSelector(dom, selector), node, selector)
    }
  })

  test('resolveSelector only follows the paths it makes', () => {
    const { dom } = setup()
    assert.equal(resolveSelector(dom, 'div.card > button'), null)
    assert.equal(resolveSelector(dom, '#pricing > div:nth-of-type(9)'), null)
    assert.equal(resolveSelector(dom, '#nope > div'), null)
  })

  test('an anchor keeps the own stamp, which of its repeats it is, the path and a text fingerprint', () => {
    const { dom, find } = setup()
    const teamTitle = find((n) => n.tag === 'h3', 2)
    assert.deepEqual(anchorFor(dom, teamTitle), {
      stamp: 'src/plan-card.tsx:6:7',
      own: true,
      nth: 2,
      selector: '#pricing > div:nth-of-type(3) > h3',
      fingerprint: 'h3|Team',
    })
    const popular = find((n) => n.tag === 'span')
    const anchor = anchorFor(dom, popular)
    assert.equal(anchor.stamp, 'src/plan-card.tsx:5:5')
    assert.equal(anchor.own, false)
    assert.equal(fingerprintOf(dom, find((n) => n.tag === 'p')), 'p|Prices in USD')
  })

  test('after a reload the stamp finds the same repeat', () => {
    const before = setup()
    const anchor = anchorFor(before.dom, before.find((n) => n.tag === 'button', 1))
    const after = setup()
    const found = locate(after.dom, anchor)
    assert.equal(found.state, 'found')
    assert.equal(found.node, after.find((n) => n.tag === 'button', 1))
  })

  test('when lines shift after an edit, the old stamp misses and the path finds it', () => {
    const before = setup()
    const anchor = anchorFor(before.dom, before.find((n) => n.tag === 'h3', 1))
    const after = setup(PAGE.replaceAll('plan-card.tsx:6:7', 'plan-card.tsx:8:7'))
    const found = locate(after.dom, anchor)
    assert.equal(found.state, 'found')
    assert.equal(after.dom.text(found.node!), 'Pro')
  })

  test('a stamp that now lands on another element with other text is not trusted', () => {
    const before = setup()
    const anchor = anchorFor(before.dom, before.find((n) => n.tag === 'h3', 1))
    // The plans were reordered: the stamp and the path now land on Starter, so only the text finds Pro.
    const reordered = PAGE.replace('>Starter<', '>@@<').replace('>Pro<', '>Starter<').replace('>@@<', '>Pro<')
    const after = setup(reordered)
    const found = locate(after.dom, anchor)
    assert.equal(found.state, 'moved', 'only the text matched')
    assert.equal(after.dom.text(found.node!), 'Pro')
    assert.equal(found.node, after.find((n) => n.tag === 'h3', 0))
  })

  test('a text edit keeps it found when the stamp and the path still agree', () => {
    const before = setup()
    const anchor = anchorFor(before.dom, before.find((n) => n.tag === 'h3', 1))
    const after = setup(PAGE.replace('>Pro<', '>Professional<'))
    const found = locate(after.dom, anchor)
    assert.equal(found.state, 'found')
    assert.equal(after.dom.text(found.node!), 'Professional')
  })

  test('lost when nothing matches, as on another route', () => {
    const before = setup()
    const anchor = anchorFor(before.dom, before.find((n) => n.tag === 'span'))
    const other = setup('<main data-ann-loc="src/App.tsx:4:5"><h1 data-ann-loc="src/settings.tsx:3:5">Settings</h1></main>')
    assert.deepEqual(locate(other.dom, anchor), { state: 'lost', node: null })
  })
})
