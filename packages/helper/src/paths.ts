import path from 'node:path'

const MAX_PATHS = 64
const MAX_PATH_LENGTH = 2048

/**
 * Turns absolute file paths into project-relative ones with forward slashes,
 * for showing stylesheet names. The extension reads them from the page (Vite
 * dev ids such as "/home/me/app/src/index.css?direct"), so each one is only
 * compared as text: nothing is read from disk, and anything outside the
 * project, relative, or not a string comes back as null.
 *
 * `roots` holds the project folder as given and with symlinks resolved, since
 * Vite may report either.
 */
export function relativizePaths(roots: readonly string[], paths: unknown, platform: typeof path.posix = path): Array<string | null> {
  if (!Array.isArray(paths) || paths.length > MAX_PATHS) {
    throw new TypeError(`params.paths must be an array of at most ${MAX_PATHS} strings`)
  }
  return paths.map((value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH || value.includes('\0')) return null
    const file = value.replace(/[?#].*$/, '')
    if (!platform.isAbsolute(file)) return null
    for (const root of roots) {
      const relative = platform.relative(root, file)
      if (relative && !relative.startsWith('..') && !platform.isAbsolute(relative)) {
        return relative.split(platform.sep).join('/')
      }
    }
    return null
  })
}
