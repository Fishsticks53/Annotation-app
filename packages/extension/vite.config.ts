import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { build, defineConfig, type Plugin } from 'vite'

const contentDir = resolve(import.meta.dirname, 'src/content')
const mainWorldDir = resolve(import.meta.dirname, 'src/main-world')

/** Classic scripts built on their own: the content script, and the reader that runs in the page's main world. */
const classicScripts = [
  { entry: resolve(contentDir, 'index.ts'), name: 'annotateContent', file: 'content.js' },
  { entry: resolve(mainWorldDir, 'index.ts'), name: 'annotateMainWorld', file: 'main-world.js' },
]

/**
 * Chrome loads content scripts as classic scripts, not ES modules, so the
 * content script cannot share chunks with the other entries. After each main
 * build this builds src/content/index.ts and src/main-world/index.ts again on
 * their own, as IIFE files at dist/content.js and dist/main-world.js. Their
 * sources are added to the watch list, so `vite build --watch` rebuilds them
 * when they change.
 */
function contentScript(): Plugin {
  let outDir = 'dist'
  let minify: boolean | 'oxc' | 'terser' | 'esbuild' = 'oxc'
  return {
    name: 'annotate-content-script',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
      minify = config.build.minify
    },
    buildStart() {
      for (const dir of [contentDir, mainWorldDir]) {
        for (const file of readdirSync(dir)) this.addWatchFile(resolve(dir, file))
      }
    },
    async writeBundle() {
      for (const script of classicScripts) {
        await build({
          configFile: false,
          logLevel: 'warn',
          publicDir: false,
          build: {
            outDir,
            emptyOutDir: false,
            minify,
            lib: { entry: script.entry, formats: ['iife'], name: script.name, fileName: () => script.file },
          },
        })
      }
    },
  }
}

// Builds an unpacked extension into dist/. public/manifest.json is copied as is.
export default defineConfig({
  plugins: [react(), tailwindcss(), contentScript()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        sidepanel: resolve(import.meta.dirname, 'sidepanel.html'),
        background: resolve(import.meta.dirname, 'src/background.ts'),
      },
      output: {
        // The manifest points at fixed file names, so entries keep their names.
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
})
