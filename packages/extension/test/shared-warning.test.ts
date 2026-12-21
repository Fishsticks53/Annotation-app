// Milestone 8: what the edit panel says before an edit inside a shared component.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { saveWarning } from '../src/edit/shared.ts'
import { sanitizeOwners, sanitizePicked } from '../src/picked.ts'

const location = { file: 'src/components/ui/button.tsx', line: 14, component: 'Button' }
const shared = (count: number, extra: Partial<{ truncated: boolean; partial: boolean }> = {}) => ({
  component: 'Button',
  count,
  sites: [],
  truncated: false,
  partial: false,
  ...extra,
})

describe('saveWarning', () => {
  test('a component rendered in several places warns that the edit changes every one', () => {
    const warning = saveWarning({ ...location, sharedUse: shared(4) }, 1)
    assert.ok(warning)
    assert.match(warning.notice, /^This edit changes every Button\. It is rendered in 4 places in your code/)
    assert.match(warning.confirm, /choose This use above to change only this one/)
    assert.equal(warning.saveLabel, 'Save to every Button')
    assert.match(saveWarning({ ...location, sharedUse: shared(21, { truncated: true }) }, 3)!.notice, /21 or more places.*This page alone shows 3/)
  })

  test('falls back to the page count, and says nothing for an element used once', () => {
    assert.equal(saveWarning({ ...location, sharedUse: shared(1) }, 3)?.saveLabel, 'Save to all 3')
    assert.equal(saveWarning({ ...location, sharedUse: null }, 1), null)
    assert.equal(saveWarning({ ...location, sharedUse: shared(1) }, 1), null)
  })
})

describe('sanitizing what the page reports', () => {
  test('stampVia says where the stamp came from and cannot claim an own stamp it lacks', () => {
    const base = { pickId: 1, tag: 'div', width: 10, height: 10, instances: 0 }
    assert.equal(sanitizePicked({ ...base, stamp: 'src/a.tsx:1:1', ownStamp: false, stampVia: 'react', stampedTag: 'div' })?.stampVia, 'react')
    assert.equal(sanitizePicked({ ...base, stamp: 'src/a.tsx:1:1', ownStamp: false, stampVia: 'element' })?.stampVia, 'ancestor')
    assert.equal(sanitizePicked({ ...base, stamp: 'src/a.tsx:1:1', ownStamp: true, stampVia: 'react' })?.stampVia, 'element')
    assert.equal(sanitizePicked({ ...base, stamp: null, ownStamp: false, stampVia: 'react' })?.stampVia, null)
  })

  test('owner frames are typed and capped', () => {
    const owners = sanitizeOwners([
      { file: 'src/a.tsx', line: 3, column: 7, name: 'Button' },
      { file: 'src/a.tsx', line: -1, column: 7, name: 'Button' },
      { file: '', line: 1, column: 1, name: 'A' },
      { file: 'src/b.tsx', line: 1, column: 1, name: 'a b' },
      ...Array(10).fill({ file: 'src/c.tsx', line: 1, column: 1, name: 'C' }),
    ])
    // At most 8 entries are looked at, so later good ones past a bad start are cut.
    assert.equal(owners.length, 6)
    assert.deepEqual(owners[0], { file: 'src/a.tsx', line: 3, column: 7, name: 'Button' })
    assert.deepEqual(owners[1], { file: 'src/b.tsx', line: 1, column: 1, name: null })
    assert.deepEqual(sanitizeOwners('nope'), [])
  })
})
