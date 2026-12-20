import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { build, createServer, normalizePath, type InlineConfig, type Plugin, type ResolvedConfig } from 'vite'
import { annotate } from '../src/index.ts'

const APP_TSX = [
  'const h = (tag: unknown, props: unknown, ...children: unknown[]) => ({ tag, props, children })',
  'function Card({ title }: { title: string }) {',
  '  return <section className="p-4"><h2>{title}</h2></section>',
  '}',
  'export const app = <main><Card title="Pro" /></main>',
  'console.log(app, h)',
  '',
].join('\n')

const INDEX_HTML = '<!doctype html><html><head></head><body><script type="module" src="/src/App.tsx"></script></body></html>'

let root = ''

/** Classic JSX runtime with a local `h`, so the fixture needs no React install. */
function config(extra: InlineConfig = {}): InlineConfig {
  return {
    root,
    configFile: false,
    logLevel: 'silent',
    oxc: { jsx: { runtime: 'classic', pragma: 'h' } },
    ...extra,
  }
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'annotate-plugin-'))
  await mkdir(path.join(root, 'src'))
  await writeFile(path.join(root, 'index.html'), INDEX_HTML)
  await writeFile(path.join(root, 'src/App.tsx'), APP_TSX)
})

after(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('vite dev', () => {
  test('served modules carry the stamp after JSX is compiled', async () => {
    const server = await createServer(config({ plugins: [annotate()], server: { middlewareMode: true, ws: false } }))
    try {
      const result = await server.transformRequest('/src/App.tsx')
      assert.ok(result)
      const stamps = [...result.code.matchAll(/"data-ann-loc": "([^"]+)"/g)].map((m) => m[1])
      assert.deepEqual(stamps, ['src/App.tsx:3:10', 'src/App.tsx:3:35', 'src/App.tsx:5:20'])
      // The component usage <Card /> is not a host element.
      assert.doesNotMatch(result.code, /h\(Card, \{[^}]*data-ann-loc/)
    } finally {
      await server.close()
    }
  })

  test('index.html gets the Alt+click logger, unless turned off', async () => {
    const on = await createServer(config({ plugins: [annotate()], server: { middlewareMode: true, ws: false } }))
    const off = await createServer(
      config({ plugins: [annotate({ altClickLog: false })], server: { middlewareMode: true, ws: false } }),
    )
    try {
      const withLogger = await on.transformIndexHtml('/', INDEX_HTML)
      assert.match(withLogger, /data-annotate="alt-click-log"/)
      assert.match(withLogger, /event\.altKey/)
      // Steps aside while the extension's picker owns Alt+click.
      assert.match(withLogger, /data-annotate-inspecting/)
      const withoutLogger = await off.transformIndexHtml('/', INDEX_HTML)
      assert.doesNotMatch(withoutLogger, /alt-click-log/)
    } finally {
      await on.close()
      await off.close()
    }
  })
})

describe('vite build', () => {
  test('production output has no stamps and no logger', async () => {
    const output = await build(config({ plugins: [annotate()], build: { write: false, minify: false } }))
    const outputs = Array.isArray(output) ? output : [output]
    const files = outputs.flatMap((o) => ('output' in o ? o.output : []))
    assert.ok(files.length >= 2, 'expected a JS chunk and index.html')
    const js = files.find((f) => f.type === 'chunk')
    assert.ok(js && js.type === 'chunk')
    assert.match(js.code, /className: "p-4"/, 'the fixture really was bundled')
    for (const file of files) {
      const text = file.type === 'chunk' ? file.code : String(file.source)
      assert.doesNotMatch(text, /data-ann-loc|alt-click-log/, file.fileName)
    }
  })
})

describe('file selection', () => {
  /** Runs the plugin's transform hook directly, as Vite would after the filter matched. */
  function transformWith(plugin: Plugin, projectRoot: string) {
    const resolved = { root: projectRoot, logger: { info() {} } } as unknown as ResolvedConfig
    ;(plugin.configResolved as (c: ResolvedConfig) => void)(resolved)
    const hook = plugin.transform as { handler: (code: string, id: string) => { code: string } | null }
    return (code: string, id: string) => hook.handler.call({}, code, id)
  }

  const code = 'export const A = () => <div />'
  const projectRoot = normalizePath(path.resolve('/work/app'))

  test('stamps project files with a root-relative path and ignores query strings', () => {
    const run = transformWith(annotate(), projectRoot)
    assert.match(run(code, `${projectRoot}/src/A.tsx?v=123`)!.code, /data-ann-loc="src\/A.tsx:1:24"/)
  })

  test('skips files outside the root, virtual modules and non-JSX files', () => {
    const run = transformWith(annotate(), projectRoot)
    assert.equal(run(code, normalizePath(path.resolve('/work/shared/A.tsx'))), null)
    assert.equal(run(code, '\0virtual:A.tsx'), null)
    assert.equal(run('export const a = 1', `${projectRoot}/src/a.ts`), null)
  })

  test('declares a filter that excludes node_modules', () => {
    const hook = annotate().transform as { filter: { id: { include: RegExp; exclude: RegExp } } }
    assert.ok(hook.filter.id.include.test('/x/src/A.tsx'))
    assert.ok(hook.filter.id.include.test('/x/src/A.jsx?import'))
    assert.ok(!hook.filter.id.include.test('/x/src/A.ts'))
    assert.ok(hook.filter.id.exclude.test('/x/node_modules/lib/A.tsx'))
  })

  test('honors include and exclude options', () => {
    const run = transformWith(annotate({ exclude: /\.stories\.tsx$/ }), projectRoot)
    assert.equal(run(code, `${projectRoot}/src/A.stories.tsx`), null)
    assert.ok(run(code, `${projectRoot}/src/A.tsx`))
  })

  test('only runs under vite dev', () => {
    assert.equal(annotate().apply, 'serve')
    assert.equal(annotate().enforce, 'pre')
  })

  test('rejects attribute names that are not safe to inject', () => {
    assert.throws(() => annotate({ attribute: 'data ann' }), /invalid attribute name/)
    assert.throws(() => annotate({ attribute: 'Data-X' }), /invalid attribute name/)
    assert.doesNotThrow(() => annotate({ attribute: 'data-src' }))
  })
})
