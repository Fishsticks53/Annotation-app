// Milestone 8: usage sites from the owner stack, and counting where a
// component is rendered so the panel can say a shared component is shared.

import assert from 'node:assert/strict'
import { utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { QueueStore } from '../src/queue.ts'
import { resolveWithSharedUse } from '../src/resolve.ts'
import { startHelper, type RunningHelper } from '../src/server.ts'
import { findUsages, importsFile, parseOwnerCandidates, verifyOwners } from '../src/usage.ts'
import { EXTENSION_ORIGIN, connect, makeProject } from './util.ts'

const BUTTON = [
  'export function Button({ children }: { children?: React.ReactNode }) {',
  '  return <button className="px-4 py-2">{children}</button>',
  '}',
  '',
  'export function ButtonGroup() {',
  '  return (',
  '    <div>',
  '      <Button>One</Button>',
  '    </div>',
  '  )',
  '}',
  '',
].join('\n')

const PAGE = [
  "import { Button } from '@/components/ui/button'",
  "import { Card } from '../components/card'",
  '',
  'export function Page() {',
  '  return (',
  '    <main>',
  '      <Button>Save</Button>',
  '      <Card><Button>Inside</Button></Card>',
  '    </main>',
  '  )',
  '}',
  '',
].join('\n')

const SETTINGS = [
  "import { Button as Btn } from '../components/ui/button'",
  "import * as UI from '../components/ui/button'",
  "import { Button } from 'some-library'",
  '',
  'export function Settings() {',
  '  return (',
  '    <section>',
  '      <Btn>Apply</Btn>',
  '      <UI.Button>Reset</UI.Button>',
  '      <Button>Not ours</Button>',
  '    </section>',
  '  )',
  '}',
  '',
].join('\n')

const UNRELATED = [
  "import type { Button } from './components/ui/button'",
  '',
  'function Button() {',
  '  return <i />',
  '}',
  '',
  'export function Other() {',
  '  return <Button />',
  '}',
  '',
].join('\n')

const CARD = 'export function Card({ children }: { children?: React.ReactNode }) {\n  return <div className="card">{children}</div>\n}\n'

function project() {
  return makeProject({
    'src/components/ui/button.tsx': BUTTON,
    'src/components/card.tsx': CARD,
    'src/pages/page.tsx': PAGE,
    'src/pages/settings.tsx': SETTINGS,
    'src/other.tsx': UNRELATED,
    // Never scanned: dependencies, build output and dot folders.
    'node_modules/pkg/index.jsx': "import { Button } from '../../src/components/ui/button'\nexport const X = () => <Button />\n",
    'dist/page.jsx': "import { Button } from '@/components/ui/button'\nexport const Y = () => <Button />\n",
    '.storybook/preview.tsx': "import { Button } from '@/components/ui/button'\nexport const Z = () => <Button />\n",
  })
}

describe('findUsages', () => {
  test('counts the component in its own file and in files that import it by alias, relative path, rename or namespace', async () => {
    const root = await project()
    const shared = await findUsages(root, 'src/components/ui/button.tsx', 'Button')
    assert.deepEqual(shared, {
      component: 'Button',
      count: 5,
      sites: [
        { file: 'src/components/ui/button.tsx', line: 8, column: 7 },
        { file: 'src/pages/page.tsx', line: 7, column: 7 },
        { file: 'src/pages/page.tsx', line: 8, column: 13 },
        { file: 'src/pages/settings.tsx', line: 8, column: 7 },
        { file: 'src/pages/settings.tsx', line: 9, column: 7 },
      ],
      truncated: false,
      partial: false,
    })
  })

  test('a component rendered once is counted once, and the count follows edits', async () => {
    const root = await project()
    assert.equal((await findUsages(root, 'src/components/card.tsx', 'Card')).count, 1)
    const file = path.join(root, 'src/pages/settings.tsx')
    await writeFile(file, SETTINGS.replace("import * as UI from '../components/ui/button'", "import * as UI from '../components/ui/button'\nimport { Card } from '../components/card'").replace('<section>', '<section><Card />'))
    // Make sure the change is seen even on file systems with coarse timestamps.
    const later = new Date(Date.now() + 5000)
    await utimes(file, later, later)
    assert.equal((await findUsages(root, 'src/components/card.tsx', 'Card')).count, 2)
  })

  test('lists at most 20 sites and says when there are more', async () => {
    const many = Array.from({ length: 25 }, (_, i) => `      <Card key="${i}" />`).join('\n')
    const root = await makeProject({
      'src/card.tsx': CARD,
      'src/grid.tsx': `import { Card } from './card'\nexport function Grid() {\n  return (\n    <div>\n${many}\n    </div>\n  )\n}\n`,
    })
    const shared = await findUsages(root, 'src/card.tsx', 'Card')
    assert.equal(shared.count, 25)
    assert.equal(shared.sites.length, 20)
    assert.equal(shared.truncated, true)
  })
})

describe('importsFile', () => {
  test('matches relative paths, index files and common aliases, and nothing else', () => {
    const target = 'src/components/ui/button'
    assert.equal(importsFile('./button', 'src/components/ui/group.tsx', target), true)
    assert.equal(importsFile('../ui/button.tsx', 'src/components/form/x.tsx', target), true)
    assert.equal(importsFile('@/components/ui/button', 'src/a.tsx', target), true)
    assert.equal(importsFile('~/components/ui/button', 'src/a.tsx', target), true)
    assert.equal(importsFile('src/components/ui/button', 'src/a.tsx', target), true)
    assert.equal(importsFile('@/components/ui/button-group', 'src/a.tsx', target), false)
    assert.equal(importsFile('button', 'src/a.tsx', target), false)
    assert.equal(importsFile('@acme/button', 'src/a.tsx', target), false)
    assert.equal(importsFile('./ui', 'src/components/a.tsx', 'src/components/ui/index'), true)
    assert.equal(importsFile('../button', 'src/components/ui/group.tsx', target), false)
  })
})

describe('verifyOwners', () => {
  test('keeps frames that land on a component element, nearest owner first', async () => {
    const root = await project()
    const sites = await verifyOwners(root, [
      { file: 'src/pages/page.tsx', line: 7, column: 7, name: 'Button' },
      { file: 'src/pages/settings.tsx', line: 8, column: 7, name: 'Btn' },
    ])
    assert.deepEqual(sites, [
      { file: 'src/pages/page.tsx', line: 7, column: 7, name: 'Button', component: 'Page', grade: 'likely' },
      { file: 'src/pages/settings.tsx', line: 8, column: 7, name: 'Btn', component: 'Settings', grade: 'likely' },
    ])
  })

  test('a column that is a little off still finds the only element on that line; a line that is off finds it by name as a guess', async () => {
    const root = await project()
    assert.deepEqual(await verifyOwners(root, [{ file: 'src/pages/page.tsx', line: 7, column: 12, name: null }]), [
      { file: 'src/pages/page.tsx', line: 7, column: 7, name: 'Button', component: 'Page', grade: 'likely' },
    ])
    assert.deepEqual(await verifyOwners(root, [{ file: 'src/pages/page.tsx', line: 5, column: 3, name: 'Button' }]), [
      { file: 'src/pages/page.tsx', line: 7, column: 7, name: 'Button', component: 'Page', grade: 'guess' },
    ])
    // Two elements on line 8 and no name: no way to tell which, so nothing is kept.
    assert.deepEqual(await verifyOwners(root, [{ file: 'src/pages/page.tsx', line: 8, column: 40, name: null }]), [])
  })

  test('drops frames the page could have forged to point elsewhere', async () => {
    const root = await project()
    const sites = await verifyOwners(root, [
      { file: '../../etc/passwd.tsx', line: 1, column: 1, name: 'X' },
      { file: '/etc/hosts.tsx', line: 1, column: 1, name: 'X' },
      { file: 'node_modules/pkg/index.jsx', line: 2, column: 23, name: 'Button' },
      { file: 'src/components/card.tsx', line: 2, column: 10, name: null }, // a host element, not a component
      { file: 'src/missing.tsx', line: 1, column: 1, name: 'X' },
      { file: 'src/pages/page.tsx', line: 99, column: 1, name: 'Button' },
      { file: 'src/pages/page.tsx', line: 0, column: 1, name: 'Button' },
      { file: 42, line: 1, column: 1 },
      'src/pages/page.tsx:7:7',
    ])
    assert.deepEqual(sites, [])
  })

  test('takes at most 8 candidates and repeats a site only once', () => {
    const many = Array.from({ length: 20 }, () => ({ file: 'src/a.tsx', line: 1, column: 1, name: 'A' }))
    assert.equal(parseOwnerCandidates(many).length, 8)
    assert.deepEqual(parseOwnerCandidates({}), [])
    assert.deepEqual(parseOwnerCandidates([{ file: 'src/a.tsx', line: 1, column: 1, name: 'not a name!' }]), [
      { file: 'src/a.tsx', line: 1, column: 1, name: null },
    ])
  })

  test('the same site twice in a row is listed once', async () => {
    const root = await project()
    const site = { file: 'src/pages/page.tsx', line: 7, column: 7, name: 'Button' }
    assert.equal((await verifyOwners(root, [site, site])).length, 1)
  })
})

describe('resolve and the queue', () => {
  test('resolve says where the element’s component is rendered', async () => {
    const root = await project()
    const location = await resolveWithSharedUse(root, 'src/components/ui/button.tsx:2:10')
    assert.equal(location.component, 'Button')
    assert.equal(location.sharedUse?.count, 5)
    const card = await resolveWithSharedUse(root, 'src/components/card.tsx:2:10')
    assert.equal(card.sharedUse?.count, 1)
  })

  test('an annotation carries the checked usage site and the shared count; forged owners are dropped', async () => {
    const root = await project()
    const queue = new QueueStore(root, { git: async () => null })
    const target = (owners: unknown) => ({
      tag: 'button',
      text: 'Save',
      anchor: { stamp: 'src/components/ui/button.tsx:2:10', own: true, nth: 0, selector: 'main > button', fingerprint: 'button|Save' },
      owners,
      state: { pseudo: [], breakpoint: null, disabled: false },
      styles: [],
      proposed: [],
    })
    const page = { url: 'http://localhost:5173/', route: '/', viewport: { width: 1280, height: 800 }, theme: null }
    const good = await queue.add({
      id: 'ann_01JF8Z2K4M0000000000000001',
      request: { text: 'Make it blue' },
      page,
      targets: [target([{ file: 'src/pages/page.tsx', line: 7, column: 7, name: 'Button' }])],
    })
    const source = good.annotation.targets[0]!.source!
    assert.deepEqual(source.usage, { file: 'src/pages/page.tsx', line: 7, column: 7, name: 'Button', component: 'Page', grade: 'likely' })
    assert.equal(source.sharedUse?.count, 5)
    assert.equal(source.grade, 'exact')

    const forged = await queue.add({
      id: 'ann_01JF8Z2K4M0000000000000002',
      request: { text: 'Make it blue' },
      page,
      targets: [target([{ file: '../outside.tsx', line: 1, column: 1, name: 'X' }])],
    })
    assert.equal(forged.annotation.targets[0]!.source!.usage, null)
    // Older extensions send no owners at all.
    const none = await queue.add({ id: 'ann_01JF8Z2K4M0000000000000003', request: { text: 'x' }, page, targets: [target(undefined)] })
    assert.equal(none.annotation.targets[0]!.source!.usage, null)
  })
})

describe('the usage call', () => {
  const running: RunningHelper[] = []
  after(async () => {
    await Promise.all(running.map((helper) => helper.close()))
  })

  test('answers only a paired extension, with the checked chain', async () => {
    const helper = await startHelper({ root: await project(), portRange: { first: 0, last: 0 } })
    running.push(helper)
    const client = await connect(helper.port, { origin: EXTENSION_ORIGIN })
    const owners = [
      { file: 'src/pages/page.tsx', line: 8, column: 13, name: 'Button' },
      { file: 'src/secret.tsx', line: 1, column: 1, name: 'X' },
    ]
    const early = await client.call('usage', { owners })
    assert.ok(early.error)
    const { code } = helper.pairing.newCode()
    await client.call('pair', { code })
    const answer = await client.call('usage', { owners })
    assert.deepEqual(answer.result, {
      chain: [{ file: 'src/pages/page.tsx', line: 8, column: 13, name: 'Button', component: 'Page', grade: 'likely' }],
    })
    assert.deepEqual((await client.call('usage', {})).result, { chain: [] })
    client.socket.close()
  })
})
