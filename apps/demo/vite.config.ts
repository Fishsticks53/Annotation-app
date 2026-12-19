import annotate from '@annotate/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  // annotate() stamps host elements with data-ann-loc. Dev-only (apply: 'serve'), so `vite build` output has none.
  plugins: [annotate(), react(), tailwindcss()],
})
