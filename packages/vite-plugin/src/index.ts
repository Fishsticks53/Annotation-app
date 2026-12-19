import type { Plugin } from 'vite'

export interface AnnotatePluginOptions {
  /** Attribute written on host elements. Defaults to `data-ann-loc`. */
  attribute?: string
}

export const DEFAULT_ATTRIBUTE = 'data-ann-loc'

/**
 * Dev-only plugin. It never runs during `vite build`, so nothing it adds can
 * reach production output.
 *
 * Milestone 0: registers the plugin and does nothing else.
 * Milestone 1: parse .jsx/.tsx and stamp host elements with file:line:col.
 */
export function annotate(options: AnnotatePluginOptions = {}): Plugin {
  const attribute = options.attribute ?? DEFAULT_ATTRIBUTE

  return {
    name: 'annotate',
    apply: 'serve',
    enforce: 'pre',
    configResolved(config) {
      config.logger.info(`[annotate] plugin loaded (attribute: ${attribute}, stamping not implemented yet)`, {
        timestamp: true,
      })
    },
  }
}

export default annotate
