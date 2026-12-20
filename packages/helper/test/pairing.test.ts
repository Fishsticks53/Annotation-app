import assert from 'node:assert/strict'
import { stat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, test } from 'node:test'
import { MAX_CODE_ATTEMPTS, PAIRING_CODE_TTL_MS, PairingManager } from '../src/pairing.ts'
import { EXTENSION_ORIGIN, OTHER_EXTENSION_ORIGIN, makeProject } from './util.ts'

function clock(start = 1_000_000) {
  let now = start
  return { now: () => now, advance: (ms: number) => void (now += ms) }
}

describe('PairingManager', () => {
  test('issues a 6-digit code and trades it once for a token tied to the origin', async () => {
    const root = await makeProject({})
    const pairing = new PairingManager(root)
    const { code } = pairing.newCode()
    assert.match(code, /^\d{6}$/)

    const first = await pairing.trade(`${code.slice(0, 3)} ${code.slice(3)}`, EXTENSION_ORIGIN)
    assert.ok(first.ok)
    assert.match(first.token, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(pairing.verify(first.token, EXTENSION_ORIGIN), true)
    assert.equal(pairing.verify(first.token, OTHER_EXTENSION_ORIGIN), false)
    assert.equal(pairing.verify(`${first.token}x`, EXTENSION_ORIGIN), false)
    assert.equal(pairing.verify('', EXTENSION_ORIGIN), false)

    assert.deepEqual(await pairing.trade(code, EXTENSION_ORIGIN), { ok: false, reason: 'already-paired' })
  })

  test('stores only a hash of the token, with owner-only file mode', async () => {
    const root = await makeProject({})
    const pairing = new PairingManager(root)
    const result = await pairing.trade(pairing.newCode().code, EXTENSION_ORIGIN)
    assert.ok(result.ok)
    const file = path.join(root, '.annotate', 'pairing.json')
    const text = await readFile(file, 'utf8')
    assert.ok(!text.includes(result.token))
    assert.equal(JSON.parse(text).extensionOrigin, EXTENSION_ORIGIN)
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)

    const reloaded = new PairingManager(root)
    await reloaded.load()
    assert.equal(reloaded.verify(result.token, EXTENSION_ORIGIN), true)
  })

  test('a code expires after 5 minutes', async () => {
    const root = await makeProject({})
    const time = clock()
    const pairing = new PairingManager(root, { now: time.now })
    const { code, expiresAt } = pairing.newCode()
    assert.equal(expiresAt, time.now() + PAIRING_CODE_TTL_MS)
    time.advance(PAIRING_CODE_TTL_MS)
    assert.equal(pairing.activeCode(), null)
    assert.deepEqual(await pairing.trade(code, EXTENSION_ORIGIN), { ok: false, reason: 'expired' })
    assert.deepEqual(await pairing.trade(code, EXTENSION_ORIGIN), { ok: false, reason: 'no-code' })
  })

  test(`throws a code away after ${MAX_CODE_ATTEMPTS} wrong guesses`, async () => {
    const root = await makeProject({})
    const pairing = new PairingManager(root)
    const { code } = pairing.newCode()
    const wrong = code === '000000' ? '000001' : '000000'
    for (let i = 1; i < MAX_CODE_ATTEMPTS; i++) {
      assert.deepEqual(await pairing.trade(wrong, EXTENSION_ORIGIN), { ok: false, reason: 'wrong-code' })
    }
    assert.deepEqual(await pairing.trade(wrong, EXTENSION_ORIGIN), { ok: false, reason: 'too-many-attempts' })
    assert.deepEqual(await pairing.trade(code, EXTENSION_ORIGIN), { ok: false, reason: 'no-code' })
  })

  test('unpair revokes the token and removes the file', async () => {
    const root = await makeProject({})
    const pairing = new PairingManager(root)
    const result = await pairing.trade(pairing.newCode().code, EXTENSION_ORIGIN)
    assert.ok(result.ok)
    assert.equal(await pairing.unpair(), true)
    assert.equal(pairing.verify(result.token, EXTENSION_ORIGIN), false)
    const reloaded = new PairingManager(root)
    await reloaded.load()
    assert.equal(reloaded.paired, null)
    assert.equal(await pairing.unpair(), false)
  })

  test('ignores a malformed pairing file', async () => {
    const root = await makeProject({ '.annotate/pairing.json': '{"extensionOrigin": 1}' })
    const pairing = new PairingManager(root)
    await pairing.load()
    assert.equal(pairing.paired, null)
  })
})
