import annotate from '@annotate/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  // annotate() is dev-only (apply: 'serve'); it never touches `vite build`.
  plugins: [annotate(), react(), tailwindcss()],
})
