#!/usr/bin/env node
import path from 'node:path'
import { argv, cwd, exit, stderr, stdout } from 'node:process'
import { HELPER_HOST, HELPER_VERSION } from './constants.ts'
import { PairingManager } from './pairing.ts'
import { QueueStore, type Annotation, type AnnotationStatus } from './queue.ts'
import { HelperStartError, formatCode, startHelper } from './server.ts'
import { isProcessAlive, readStateJson, readStateText, type HelperInfo } from './state.ts'

// Commands from the v1 spec, with the milestone that implements each one.
const COMMANDS: Record<string, { summary: string; milestone: number }> = {
  init: { summary: 'Add the Vite plugin and skill file, print a pairing code', milestone: 7 },
  dev: { summary: 'Start the helper on 127.0.0.1', milestone: 2 },
  pair: { summary: 'Print a new pairing code from the running helper', milestone: 2 },
  unpair: { summary: 'Revoke the extension token', milestone: 2 },
  list: { summary: 'List annotations, newest first (--status <status>, --json)', milestone: 6 },
  next: { summary: 'Claim the oldest open annotation and print it', milestone: 7 },
  show: { summary: 'Print one annotation without claiming it', milestone: 7 },
  done: { summary: 'Close an annotation as done', milestone: 7 },
  fail: { summary: 'Close an annotation as failed', milestone: 7 },
  watch: { summary: 'Print new annotations as JSON lines', milestone: 7 },
}
const IMPLEMENTED = new Set(['dev', 'pair', 'unpair', 'list'])
const STATUSES = ['draft', 'open', 'in_progress', 'done', 'failed']

class CliError extends Error {}

function printHelp(): void {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length))
  const lines = Object.entries(COMMANDS).map(([name, { summary }]) => `  ${name.padEnd(width)}  ${summary}`)
  stdout.write(
    `annotate ${HELPER_VERSION}\n\nUsage: annotate <command> [--root <dir>]\n\nCommands:\n${lines.join('\n')}\n\n` +
      '--root defaults to the current folder and must be the folder Vite runs in.\n',
  )
}

interface Options {
  root: string
  status: string | null
  json: boolean
}

/** Reads `--root <dir>`, and for `list` also `--status <status>` and `--json`. Anything else is an error. */
function parseOptions(args: string[], allowed: { list: boolean }): Options {
  const options: Options = { root: cwd(), status: null, json: false }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--root' && args[i + 1]) options.root = args[++i]!
    else if (arg.startsWith('--root=')) options.root = arg.slice('--root='.length)
    else if (allowed.list && arg === '--status' && args[i + 1]) options.status = args[++i]!
    else if (allowed.list && arg.startsWith('--status=')) options.status = arg.slice('--status='.length)
    else if (allowed.list && arg === '--json') options.json = true
    else throw new CliError(`unknown option "${arg}"`)
  }
  if (options.status !== null && !STATUSES.includes(options.status)) {
    throw new CliError(`--status must be one of ${STATUSES.join(', ')}`)
  }
  return { ...options, root: path.resolve(options.root) }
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
async function callHelper(
  root: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const info = await readStateJson<HelperInfo>(root, 'helper.json')
  const token = await readStateText(root, 'cli-token')
  if (!info || !token || !isProcessAlive(info.pid)) return null
  let response: Response
  try {
    response = await fetch(`http://${HELPER_HOST}:${info.port}/cli`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...params, method }),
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

/**
 * Lists annotations, newest first. Asks the running helper when there is one,
 * so a lapsed lease is returned to open on disk; otherwise reads the files.
 */
async function list(options: Options): Promise<void> {
  const params = options.status ? { status: options.status } : {}
  const reply = await callHelper(options.root, 'list', params)
  let annotations: Annotation[]
  let skipped = 0
  if (reply && reply.status === 200) {
    ;({ annotations, skipped } = reply.body.result as { annotations: Annotation[]; skipped: number })
  } else if (reply && reply.status !== 404 && reply.status !== 400) {
    throw new CliError(String(reply.body.error ?? `helper answered ${reply.status}`))
  } else {
    const store = new QueueStore(options.root, { readOnly: true })
    ;({ annotations, skipped } = await store.list(options.status ? { status: options.status as AnnotationStatus } : {}))
  }
  if (options.json) {
    stdout.write(`${JSON.stringify(annotations, null, 2)}\n`)
  } else if (annotations.length === 0) {
    stdout.write(options.status ? `No ${options.status.replace('_', ' ')} annotations.\n` : 'No annotations yet.\n')
  } else {
    for (const a of annotations) stdout.write(`${formatLine(a)}\n`)
  }
  if (skipped > 0) stderr.write(`annotate: skipped ${skipped} unreadable file(s) in .annotate/annotations\n`)
}

function formatLine(a: Annotation): string {
  const target = a.targets[0]
  const where = target?.source ? `${target.source.file}:${target.source.line}` : (target ? `<${target.tag}>` : '')
  const text = a.request.text.replace(/\s+/g, ' ')
  return `${a.id}  ${a.status.replace('_', ' ').padEnd(11)}  ${a.page.route}  ${where}  ${text.length > 70 ? `${text.slice(0, 69)}…` : text}`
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
  const options = parseOptions(rest, { list: command === 'list' })
  if (command === 'dev') return dev(options.root)
  if (command === 'pair') return pair(options.root)
  if (command === 'list') return list(options)
  return unpair(options.root)
}

main().catch((error: unknown) => {
  stderr.write(`annotate: ${error instanceof CliError || error instanceof HelperStartError ? error.message : ((error as Error)?.stack ?? String(error))}\n`)
  exit(1)
})
