#!/usr/bin/env node
import { argv, exit, stderr, stdout } from 'node:process'
import { HELPER_VERSION } from './index.js'

// Commands from the v1 spec, with the milestone that implements each one.
const COMMANDS: Record<string, { summary: string; milestone: number }> = {
  init: { summary: 'Add the Vite plugin and skill file, print a pairing code', milestone: 7 },
  dev: { summary: 'Start the helper on 127.0.0.1', milestone: 2 },
  unpair: { summary: 'Revoke the extension token', milestone: 2 },
  list: { summary: 'List annotations, newest first', milestone: 6 },
  next: { summary: 'Claim the oldest open annotation and print it', milestone: 7 },
  show: { summary: 'Print one annotation without claiming it', milestone: 7 },
  done: { summary: 'Close an annotation as done', milestone: 7 },
  fail: { summary: 'Close an annotation as failed', milestone: 7 },
  watch: { summary: 'Print new annotations as JSON lines', milestone: 7 },
}

function printHelp(): void {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length))
  const lines = Object.entries(COMMANDS).map(
    ([name, { summary }]) => `  ${name.padEnd(width)}  ${summary}`,
  )
  stdout.write(`annotate ${HELPER_VERSION}\n\nUsage: annotate <command> [options]\n\nCommands:\n${lines.join('\n')}\n`)
}

const [command] = argv.slice(2)

if (!command || command === 'help' || command === '--help' || command === '-h') {
  printHelp()
} else if (command === '--version' || command === '-v') {
  stdout.write(`${HELPER_VERSION}\n`)
} else if (command in COMMANDS) {
  stderr.write(`annotate ${command}: not implemented yet (planned for milestone ${COMMANDS[command].milestone})\n`)
  exit(2)
} else {
  stderr.write(`annotate: unknown command "${command}". Run "annotate help".\n`)
  exit(1)
}
