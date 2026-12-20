#!/usr/bin/env node
import path from 'node:path'
import { argv, cwd, exit, stderr, stdout } from 'node:process'
import { HELPER_HOST, HELPER_VERSION } from './constants.ts'
import { PairingManager } from './pairing.ts'
import { HelperStartError, formatCode, startHelper } from './server.ts'
import { isProcessAlive, readStateJson, readStateText, type HelperInfo } from './state.ts'

// Commands from the v1 spec, with the milestone that implements each one.
const COMMANDS: Record<string, { summary: string; milestone: number }> = {
  init: { summary: 'Add the Vite plugin and skill file, print a pairing code', milestone: 7 },
  dev: { summary: 'Start the helper on 127.0.0.1', milestone: 2 },
  pair: { summary: 'Print a new pairing code from the running helper', milestone: 2 },
  unpair: { summary: 'Revoke the extension token', milestone: 2 },
  list: { summary: 'List annotations, newest first', milestone: 6 },
  next: { summary: 'Claim the oldest open annotation and print it', milestone: 7 },
  show: { summary: 'Print one annotation without claiming it', milestone: 7 },
  done: { summary: 'Close an annotation as done', milestone: 7 },
  fail: { summary: 'Close an annotation as failed', milestone: 7 },
  watch: { summary: 'Print new annotations as JSON lines', milestone: 7 },
}
const IMPLEMENTED = new Set(['dev', 'pair', 'unpair'])

class CliError extends Error {}

function printHelp(): void {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length))
  const lines = Object.entries(COMMANDS).map(([name, { summary }]) => `  ${name.padEnd(width)}  ${summary}`)
  stdout.write(
    `annotate ${HELPER_VERSION}\n\nUsage: annotate <command> [--root <dir>]\n\nCommands:\n${lines.join('\n')}\n\n` +
      '--root defaults to the current folder and must be the folder Vite runs in.\n',
  )
}

/** Reads `--root <dir>` or `--root=<dir>`; anything else is an error. */
function parseRoot(args: string[]): string {
  let root = cwd()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--root' && args[i + 1]) root = args[++i]!
    else if (arg.startsWith('--root=')) root = arg.slice('--root='.length)
    else throw new CliError(`unknown option "${arg}"`)
  }
  return path.resolve(root)
}

async function dev(root: string): Promise<void> {
  const helper = await startHelper({ root, log: (line) => stdout.write(`[annotate] ${line}\n`) })
  stdout.write(`[annotate] Helper ${HELPER_VERSION} running on http://${HELPER_HOST}:${helper.port} for ${helper.realRoot}\n`)
  const paired = helper.pairing.paired
  if (paired) {
    stdout.write(`[annotate] Paired with ${paired.extensionOrigin}. Run "annotate unpair" to pair a different browser.\n`)
  } else {
    const { code } = helper.pairing.newCode()
    stdout.write(`[annotate] Pairing code: ${formatCode(code)} (expires in 5 minutes; "annotate pair" prints a new one)\n`)
  }

  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    helper.close().then(
      () => exit(0),
      (error: unknown) => {
        stderr.write(`[annotate] error while stopping: ${String(error)}\n`)
        exit(1)
      },
    )
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

/** Calls the running helper's /cli endpoint, or returns null when no helper is running for this project. */
async function callHelper(root: string, method: string): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const info = await readStateJson<HelperInfo>(root, 'helper.json')
  const token = await readStateText(root, 'cli-token')
  if (!info || !token || !isProcessAlive(info.pid)) return null
  let response: Response
  try {
    response = await fetch(`http://${HELPER_HOST}:${info.port}/cli`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ method }),
      signal: AbortSignal.timeout(5000),
    })
  } catch {
    return null
  }
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

async function pair(root: string): Promise<void> {
  const reply = await callHelper(root, 'pair')
  if (!reply) throw new CliError('no helper is running for this project. Start it with "annotate dev".')
  if (reply.status !== 200) throw new CliError(String(reply.body.error ?? `helper answered ${reply.status}`))
  const { code } = reply.body.result as { code: string }
  stdout.write(`Pairing code: ${formatCode(code)} (expires in 5 minutes)\n`)
}

async function unpair(root: string): Promise<void> {
  const reply = await callHelper(root, 'unpair')
  if (reply) {
    if (reply.status !== 200) throw new CliError(String(reply.body.error ?? `helper answered ${reply.status}`))
    const { wasPaired, code } = reply.body.result as { wasPaired: boolean; code: string }
    stdout.write(`${wasPaired ? 'Pairing revoked.' : 'No extension was paired.'} New pairing code: ${formatCode(code)}\n`)
    return
  }
  // No helper running: remove the stored pairing directly.
  const wasPaired = await new PairingManager(root).unpair()
  stdout.write(wasPaired ? 'Pairing revoked.\n' : 'No extension was paired.\n')
}

async function main(): Promise<void> {
  const [command, ...rest] = argv.slice(2)
  if (!command || command === 'help' || command === '--help' || command === '-h') return printHelp()
  if (command === '--version' || command === '-v') return void stdout.write(`${HELPER_VERSION}\n`)
  if (!(command in COMMANDS)) throw new CliError(`unknown command "${command}". Run "annotate help".`)
  if (!IMPLEMENTED.has(command)) {
    stderr.write(`annotate ${command}: not implemented yet (planned for milestone ${COMMANDS[command]!.milestone})\n`)
    exit(2)
  }
  const root = parseRoot(rest)
  if (command === 'dev') return dev(root)
  if (command === 'pair') return pair(root)
  return unpair(root)
}

main().catch((error: unknown) => {
  stderr.write(`annotate: ${error instanceof CliError || error instanceof HelperStartError ? error.message : ((error as Error)?.stack ?? String(error))}\n`)
  exit(1)
})
