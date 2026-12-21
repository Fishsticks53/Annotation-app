import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { build } from 'vite'

const root = path.resolve(import.meta.dirname, '..')
let outDir = ''

before(async () => {
  outDir = await mkdtemp(path.join(tmpdir(), 'annotate-ext-build-'))
  await build({ root, configFile: path.join(root, 'vite.config.ts'), logLevel: 'silent', build: { outDir } })
})

after(async () => {
  if (outDir) await rm(outDir, { recursive: true, force: true })
})

describe('extension build', () => {
  test('every file the manifest names is in the build', async () => {
    const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8'))
    const files = [
      manifest.background.service_worker,
      manifest.side_panel.default_path,
      ...manifest.content_scripts.flatMap((script: { js: string[] }) => script.js),
    ]
    for (const file of files) assert.ok(existsSync(path.join(outDir, file)), `${file} is missing`)
  })

  test('the content script is one classic script, with no imports or exports', async () => {
    const code = await readFile(path.join(outDir, 'content.js'), 'utf8')
    assert.doesNotMatch(code, /^\s*(import|export)\b/m)
    assert.doesNotMatch(code, /import\(|import\.meta/)
    assert.match(code, /data-ann-loc/)
  })

  test('the main-world reader is a classic script too, and reads React fibers', async () => {
    const code = await readFile(path.join(outDir, 'main-world.js'), 'utf8')
    assert.doesNotMatch(code, /^\s*(import|export)\b/m)
    assert.doesNotMatch(code, /import\(|import\.meta|chrome\./)
    assert.match(code, /__reactFiber\$/)
    assert.match(code, /annotate:probe/)
  })

  test('the content script and the main-world reader run at document_start on localhost pages only', async () => {
    const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8'))
    assert.deepEqual(manifest.content_scripts, [
      { matches: ['http://localhost/*', 'http://127.0.0.1/*'], js: ['main-world.js'], run_at: 'document_start', world: 'MAIN' },
      { matches: ['http://localhost/*', 'http://127.0.0.1/*'], js: ['content.js'], run_at: 'document_start' },
    ])
    assert.deepEqual(Object.keys(manifest.commands).sort(), ['toggle-freeze', 'toggle-inspect'])
  })

  test('the permissions are the ones the extension uses, with debugger for state preview (milestone 10)', async () => {
    const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8'))
    assert.deepEqual(manifest.permissions, ['sidePanel', 'storage', 'scripting', 'debugger'])
    // Chrome does not allow debugger as an optional permission, so it must not sit there.
    assert.equal(manifest.optional_permissions, undefined)
    assert.deepEqual(manifest.host_permissions, ['http://localhost/*', 'http://127.0.0.1/*'])
  })
})
