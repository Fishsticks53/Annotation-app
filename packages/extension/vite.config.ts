import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { build, defineConfig, type Plugin } from 'vite'

const contentDir = resolve(import.meta.dirname, 'src/content')

/**
 * Chrome loads content scripts as classic scripts, not ES modules, so the
 * content script cannot share chunks with the other entries. After each main
 * build this builds src/content/index.ts again on its own, as one IIFE file at
 * dist/content.js. Its sources are added to the watch list, so
 * `vite build --watch` rebuilds it when they change.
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
      for (const file of readdirSync(contentDir)) this.addWatchFile(resolve(contentDir, file))
    },
    async writeBundle() {
      await build({
        configFile: false,
        logLevel: 'warn',
        publicDir: false,
        build: {
          outDir,
          emptyOutDir: false,
          minify,
          lib: {
            entry: resolve(contentDir, 'index.ts'),
            formats: ['iife'],
            name: 'annotateContent',
            fileName: () => 'content.js',
          },
        },
      })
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
