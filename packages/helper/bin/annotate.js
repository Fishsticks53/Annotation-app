#!/usr/bin/env node
// Committed launcher for the annotate CLI. It exists before the first build,
// so package managers can link the `annotate` command on a fresh install.
import('../dist/cli.js').catch((error) => {
  if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error.message).includes('dist/cli.js')) {
    process.stderr.write('annotate: the helper is not built yet. Run "pnpm build" (or "pnpm helper") in the annotation-app repo first.\n')
    process.exit(1)
  }
  throw error
})
