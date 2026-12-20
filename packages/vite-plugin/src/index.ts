import path from 'node:path'
import { createFilter, normalizePath, type FilterPattern, type Plugin } from 'vite'
import { altClickLoggerSource } from './client.ts'
import { stampJsx } from './stamp.ts'

export { scanComponents, type ComponentElement, type ComponentScan, type ImportBinding } from './components.ts'
export { findHostElements, isHostTag, stampJsx, type HostElement, type StampOptions, type StampResult } from './stamp.ts'

export interface AnnotatePluginOptions {
  /** Attribute written on host elements. Defaults to `data-ann-loc`. */
  attribute?: string
  /** Files to stamp. Defaults to every `.jsx` and `.tsx` file. */
  include?: FilterPattern
  /** Files to skip. `node_modules` and files outside the Vite root are always skipped. */
  exclude?: FilterPattern
  /**
   * Inject a dev-only script that logs an element's source location on
   * Alt+click. Defaults to `true`.
   */
  altClickLog?: boolean
}

export const DEFAULT_ATTRIBUTE = 'data-ann-loc'

const JSX_FILE = /\.[jt]sx$/i

/**
 * Dev-only plugin that stamps every host JSX element with
 * `data-ann-loc="src/path/File.tsx:line:column"`.
 *
 * React 19 removed `_debugSource`, so the location is added at compile time
 * instead. It runs only under `vite dev` (`apply: 'serve'`), so nothing it adds
 * can reach `vite build` output, and it never writes to source files.
 */
export function annotate(options: AnnotatePluginOptions = {}): Plugin {
  const attribute = options.attribute ?? DEFAULT_ATTRIBUTE
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(attribute)) {
    throw new Error(`[annotate] invalid attribute name ${JSON.stringify(attribute)}; use lowercase letters, digits and dashes`)
  }
  const userFilter = createFilter(options.include ?? JSX_FILE, options.exclude)
  let root = ''

  return {
    name: 'annotate',
    apply: 'serve',
    enforce: 'pre',

    configResolved(config) {
      root = normalizePath(config.root)
      config.logger.info(`[annotate] stamping host JSX elements with ${attribute}`, { timestamp: true })
    },

    transform: {
      filter: { id: { include: /\.[jt]sx(?:$|\?)/i, exclude: /node_modules/ } },
      handler(code, id) {
        const file = normalizePath(id.split('?', 1)[0]!)
        if (file.startsWith('\0') || !JSX_FILE.test(file) || !userFilter(file)) return null

        const relativePath = path.posix.relative(root, file)
        if (!relativePath || relativePath.startsWith('..') || path.posix.isAbsolute(relativePath)) return null

        const result = stampJsx(code, { filename: file, relativePath, attribute })
        if (!result) return null
        return { code: result.code, map: result.map }
      },
    },

    transformIndexHtml() {
      if (options.altClickLog === false) return []
      return [
        {
          tag: 'script',
          attrs: { type: 'module', 'data-annotate': 'alt-click-log' },
          children: altClickLoggerSource(attribute),
          injectTo: 'head',
        },
      ]
    },
  }
}

export default annotate
