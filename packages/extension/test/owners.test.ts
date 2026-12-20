// Milestone 8: reading React's owner stack in the page and mapping it to
// project files. The stacks here are shaped like Chrome's for React 19.

import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import {
  appFrame,
  clearSourceMapCache,
  closestStamped,
  mapOwners,
  parseStack,
  projectPath,
  sanitizeProbe,
  viteBase,
  type StampSearchElement,
} from '../src/content/owners.ts'
import { decodeMappings, findSourceMap, SourceMapLookup } from '../src/content/sourcemap.ts'

const ORIGIN = 'http://localhost:5173'

function reactStack(...frames: string[]): string {
  return [
    'Error: react-stack-top-frame',
    `    at exports.jsxDEV (${ORIGIN}/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=a950f0fb:250:30)`,
    ...frames.map((f) => `    at ${f}`),
    `    at Object.react_stack_bottom_frame (${ORIGIN}/node_modules/.vite/deps/react-dom_client.js?v=a950f0fb:18509:20)`,
  ].join('\n')
}

describe('parseStack and appFrame', () => {
  test('reads named and anonymous frames and skips ones without a URL', () => {
    const frames = parseStack(
      reactStack(`${ORIGIN}/src/components/pricing-section.tsx?t=1734700000000:107:46`, 'Array.map (<anonymous>)', `PricingSection (${ORIGIN}/src/components/pricing-section.tsx:103:3)`),
    )
    assert.deepEqual(frames.slice(1, 3), [
      { fn: null, url: `${ORIGIN}/src/components/pricing-section.tsx?t=1734700000000`, line: 107, column: 46 },
      { fn: 'PricingSection', url: `${ORIGIN}/src/components/pricing-section.tsx`, line: 103, column: 3 },
    ])
    assert.equal(frames.length, 4)
  })

  test('the app frame is the first one in the project: not a dependency, Vite module or other origin', () => {
    const frames = parseStack(
      reactStack(
        `Other (http://localhost:9999/src/a.tsx:1:1)`,
        `Lib (${ORIGIN}/@fs/home/me/shared/ui.tsx:1:1)`,
        `Lib (${ORIGIN}/node_modules/.vite/deps/radix.js:1:1)`,
        `Page (${ORIGIN}/src/pages/page.tsx:12:9)`,
      ),
    )
    assert.deepEqual(appFrame(frames, ORIGIN, '/'), { fn: 'Page', url: `${ORIGIN}/src/pages/page.tsx`, line: 12, column: 9 })
    assert.equal(appFrame(parseStack(reactStack()), ORIGIN, '/'), null)
  })
})

describe('projectPath and viteBase', () => {
  test('turns a module URL into a project path only for the app’s own .jsx and .tsx files', () => {
    assert.equal(projectPath(`${ORIGIN}/src/App.tsx?t=1`, ORIGIN, '/'), 'src/App.tsx')
    assert.equal(projectPath(`${ORIGIN}/app/src/App.tsx`, ORIGIN, '/app/'), 'src/App.tsx')
    assert.equal(projectPath(`${ORIGIN}/src/My%20File.tsx`, ORIGIN, '/'), 'src/My File.tsx')
    // URL parsing resolves dot segments before the path is read, so they cannot climb out of the base.
    assert.equal(projectPath(`${ORIGIN}/app/%2e%2e/x.tsx`, ORIGIN, '/app/'), null)
    for (const url of [
      `${ORIGIN}/src/utils.ts`,
      `${ORIGIN}/@fs/etc/x.tsx`,
      `${ORIGIN}/@id/x.tsx`,
      `${ORIGIN}/node_modules/lib/x.jsx`,
      `${ORIGIN}/src/node_modules/x.tsx`,
      `http://evil.test/src/App.tsx`,
      `${ORIGIN}/other/src/App.tsx`,
      'not a url',
    ]) {
      assert.equal(projectPath(url, ORIGIN, url.includes('/other/') ? '/app/' : '/'), null, url)
    }
  })

  test('finds the base from the Vite client script', () => {
    assert.equal(viteBase(['/@vite/client', '/src/main.tsx'], ORIGIN), '/')
    assert.equal(viteBase(['/app/@vite/client'], ORIGIN), '/app/')
    assert.equal(viteBase(['https://cdn.test/@vite/client'], ORIGIN), '/')
    assert.equal(viteBase([], ORIGIN), '/')
  })
})

describe('sanitizeProbe', () => {
  test('keeps a well-formed answer and drops anything odd', () => {
    const answer = sanitizeProbe(JSON.stringify({ stamp: 'src/a.tsx:1:1', stampTag: 'div', owners: [{ name: 'Button', stack: 'x' }, { name: 'bad name!', stack: 7 }, 'junk'] }))
    assert.deepEqual(answer, { stamp: 'src/a.tsx:1:1', stampTag: 'div', owners: [{ name: 'Button', stack: 'x' }, { name: null, stack: null }] })
    assert.equal(sanitizeProbe(null), null)
    assert.equal(sanitizeProbe('{'), null)
    assert.equal(sanitizeProbe('"text"'), null)
    assert.equal(sanitizeProbe('x'.repeat(300_000)), null)
    const long = sanitizeProbe(JSON.stringify({ stamp: 'a'.repeat(2000), stampTag: '<script>', owners: Array(20).fill({ name: 'A', stack: 's'.repeat(5000) }) }))
    assert.equal(long?.stamp, null)
    assert.equal(long?.stampTag, null)
    assert.equal(long?.owners.length, 12)
    assert.equal(long?.owners[0]!.stack!.length, 4000)
  })
})

describe('source maps', () => {
  test('decodes VLQ mappings and finds the original position', () => {
    // Line 1: column 0 -> source 0 line 0 col 0; column 4 -> line 1 col 2. Line 2: column 2 -> line 2 col 4.
    const lines = decodeMappings('AAAA,IACE;EACE')
    assert.deepEqual(lines, [
      [
        [0, 0, 0, 0],
        [4, 0, 1, 2],
      ],
      [[2, 0, 2, 4]],
    ])
    const lookup = new SourceMapLookup({ version: 3, sources: ['App.tsx'], mappings: 'AAAA,IACE;EACE' })
    assert.deepEqual(lookup.originalPositionFor(1, 7), { source: 'App.tsx', line: 2, column: 3 })
    assert.deepEqual(lookup.originalPositionFor(2, 3), { source: 'App.tsx', line: 3, column: 5 })
    assert.equal(lookup.originalPositionFor(2, 1), null)
    assert.equal(lookup.originalPositionFor(9, 1), null)
    assert.throws(() => new SourceMapLookup({ version: 2, sources: [], mappings: '' }))
  })

  test('finds an inline map or a linked one at the end of a module', () => {
    const map = { version: 3, sources: ['a.tsx'], mappings: 'AAAA' }
    const inline = `code()\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}\n`
    assert.deepEqual(findSourceMap(inline), { map })
    assert.deepEqual(findSourceMap('code()\n//# sourceMappingURL=a.js.map'), { url: 'a.js.map' })
    assert.equal(findSourceMap('code()'), null)
    assert.equal(findSourceMap('code()\n//# sourceMappingURL=data:application/json;base64,@@@'), null)
  })
})

describe('mapOwners', () => {
  beforeEach(() => clearSourceMapCache())

  const map = { version: 3, sources: ['page.tsx'], mappings: ';;AAEA,UAAM' } // line 3 col 0 -> line 3 col 0; col 10 -> line 3 col 6
  const module = `a\nb\n_jsxDEV(Button)\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`

  test('maps each owner’s creation frame through the module’s source map', async () => {
    const fetched: string[] = []
    const owners = await mapOwners(
      [
        { name: 'Button', stack: reactStack(`Page (${ORIGIN}/src/pages/page.tsx?t=5:3:11)`) },
        { name: 'Page', stack: reactStack(`App (${ORIGIN}/src/App.tsx:9:1)`) },
        { name: 'Inner', stack: reactStack(`Lib (${ORIGIN}/node_modules/.vite/deps/lib.js:1:1)`) },
        { name: 'NoStack', stack: null },
      ],
      {
        origin: ORIGIN,
        base: '/',
        fetchText: async (url) => {
          fetched.push(url)
          return url.includes('page.tsx') ? module : null
        },
      },
    )
    assert.deepEqual(owners, [
      { file: 'src/pages/page.tsx', line: 3, column: 7, name: 'Button' },
      // No map for App.tsx: the served position is kept and the helper looks near it by name.
      { file: 'src/App.tsx', line: 9, column: 1, name: 'Page' },
    ])
    assert.deepEqual(fetched, [`${ORIGIN}/src/pages/page.tsx?t=5`, `${ORIGIN}/src/App.tsx`])
  })

  test('a map that names a file outside the project keeps the served path', async () => {
    const outside = { version: 3, sources: ['/@fs/etc/x.tsx'], mappings: 'AAAA' }
    const text = `x\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(outside)).toString('base64')}`
    const owners = await mapOwners([{ name: 'A', stack: reactStack(`B (${ORIGIN}/src/b.tsx:1:1)`) }], {
      origin: ORIGIN,
      base: '/',
      fetchText: async () => text,
    })
    assert.deepEqual(owners, [{ file: 'src/b.tsx', line: 1, column: 1, name: 'A' }])
  })

  test('a linked map on another origin is never fetched', async () => {
    const fetched: string[] = []
    await mapOwners([{ name: 'A', stack: reactStack(`B (${ORIGIN}/src/b.tsx:1:1)`) }], {
      origin: ORIGIN,
      base: '/',
      fetchText: async (url) => {
        fetched.push(url)
        return 'x\n//# sourceMappingURL=http://evil.test/b.map'
      },
    })
    assert.deepEqual(fetched, [`${ORIGIN}/src/b.tsx`])
  })
})

describe('closestStamped', () => {
  class El implements StampSearchElement {
    stamped: boolean
    parent: El | null
    root: { host?: El | null }
    constructor(stamped: boolean, parent: El | null, root: { host?: El | null } = {}) {
      this.stamped = stamped
      this.parent = parent
      this.root = root
    }
    closest(): El | null {
      return this.stamped ? this : (this.parent?.closest() ?? null)
    }
    getRootNode() {
      return this.root
    }
  }

  test('finds the element itself, a DOM ancestor, or the host of the shadow root it sits in', () => {
    const section = new El(true, null)
    const host = new El(false, section)
    const inShadow = new El(false, null, { host })
    const own = new El(true, section)
    assert.equal(closestStamped(own, 'data-ann-loc'), own)
    assert.equal(closestStamped(new El(false, section), 'data-ann-loc'), section)
    assert.equal(closestStamped(inShadow, 'data-ann-loc'), section)
    assert.equal(closestStamped(new El(false, null), 'data-ann-loc'), null)
  })
})
