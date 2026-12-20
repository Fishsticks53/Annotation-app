import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, test } from 'node:test'
import { relativizePaths } from '../src/paths.ts'

describe('stylesheet paths', () => {
  test('turns paths inside the project into project-relative ones', () => {
    assert.deepEqual(relativizePaths(['/home/me/app'], ['/home/me/app/src/index.css?direct', '/home/me/app/node_modules/x/a.css'], path.posix), [
      'src/index.css',
      'node_modules/x/a.css',
    ])
  })

  test('refuses paths outside the project, relative paths and non-strings', () => {
    assert.deepEqual(relativizePaths(['/home/me/app'], ['/home/me/other/a.css', '/home/me/app', 'src/a.css', '../a.css', 5, '', 'http://x/a.css'], path.posix), [
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ])
  })

  test('tries each root, for a project reached through a symlink', () => {
    assert.deepEqual(relativizePaths(['/real/app', '/link/app'], ['/link/app/src/a.css'], path.posix), ['src/a.css'])
  })

  test('handles Windows paths with forward slashes, as Vite writes them', () => {
    assert.deepEqual(relativizePaths(['C:\\Users\\me\\app'], ['C:/Users/me/app/src/index.css', 'D:/app/src/index.css'], path.win32), ['src/index.css', null])
  })

  test('refuses more than 64 paths', () => {
    assert.throws(() => relativizePaths(['/a'], Array.from({ length: 65 }, () => '/a/b.css'), path.posix), TypeError)
    assert.throws(() => relativizePaths(['/a'], 'x', path.posix), TypeError)
  })
})
