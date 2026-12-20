#!/usr/bin/env node
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { argv, cwd, env, exit, stderr, stdout } from 'node:process'
import { agentPayload, claimNext, finish, type AgentPayload } from './agent.ts'
import { HELPER_HOST, HELPER_VERSION } from './constants.ts'
import { AGENTS, runInit, type AgentName } from './init.ts'
import { PairingManager } from './pairing.ts'
import { QueueError, QueueStore, type Annotation, type AnnotationStatus } from './queue.ts'
import { HelperStartError, formatCode, startHelper } from './server.ts'
import { isProcessAlive, readStateJson, readStateText, type HelperInfo } from './state.ts'

interface CommandSpec {
  summary: string
  usage: string
  /** Options that take a value. A name listed in `repeat` may be given more than once. */
  values?: string[]
  repeat?: string[]
  flags?: string[]
  /** Number of positional arguments. */
  args?: number
}

// Commands from the v1 spec.
const COMMANDS: Record<string, CommandSpec> = {
  init: { summary: 'Add the Vite plugin, ignore .annotate/ in git, write the skill file for your agents', usage: 'init [--agents claude,codex,gemini]', values: ['agents'] },
  dev: { summary: 'Start the helper on 127.0.0.1', usage: 'dev' },
  pair: { summary: 'Print a new pairing code from the running helper', usage: 'pair' },
  unpair: { summary: 'Revoke the extension token', usage: 'unpair' },
  list: { summary: 'List annotations, newest first', usage: 'list [--status <status>] [--json]', values: ['status'], flags: ['json'] },
  next: { summary: 'Claim the oldest open annotation and print it', usage: 'next [--json] [--agent <name>]', values: ['agent'], flags: ['json'] },
  show: { summary: 'Print one annotation without claiming it', usage: 'show <id> [--json]', flags: ['json'], args: 1 },
  done: {
    summary: 'Close an annotation as done',
    usage: 'done <id> --summary "..." [--note "..."] [--file <path>]... [--json]',
    values: ['summary', 'note', 'file'],
    repeat: ['file'],
    flags: ['json'],
    args: 1,
  },
  fail: { summary: 'Close an annotation as failed', usage: 'fail <id> --reason "..." [--json]', values: ['reason'], flags: ['json'], args: 1 },
  watch: { summary: 'Print open annotations as JSON lines, then each new one, until stopped', usage: 'watch' },
}
const STATUSES = ['draft', 'open', 'in_progress', 'done', 'failed']
const WATCH_INTERVAL_MS = 1000

class CliError extends Error {}

function printHelp(): void {
  const width = Math.max(...Object.values(COMMANDS).map((c) => c.usage.length))
  const lines = Object.values(COMMANDS).map(({ usage, summary }) => `  ${usage.padEnd(width)}  ${summary}`)
  stdout.write(
    `annotate ${HELPER_VERSION}\n\nUsage: annotate <command> [options] [--root <dir>]\n\nCommands:\n${lines.join('\n')}\n\n` +
      '--root defaults to the current folder and must be the folder Vite runs in.\n',
  )
}

interface Parsed {
  root: string
  args: string[]
  values: Record<string, string>
  lists: Record<string, string[]>
  flags: Set<string>
}

/** Reads `--root <dir>` and the command's own options. Anything else is an error. */
function parseArgs(command: string, input: string[]): Parsed {
  const spec = COMMANDS[command]!
  const parsed: Parsed = { root: cwd(), args: [], values: {}, lists: {}, flags: new Set() }
  const values = new Set(['root', ...(spec.values ?? [])])
  for (let i = 0; i < input.length; i++) {
    const arg = input[i]!
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const name = arg.slice(2, eq === -1 ? undefined : eq)
      if (values.has(name)) {
        const value = eq === -1 ? input[++i] : arg.slice(eq + 1)
        if (value === undefined || (eq === -1 && value.startsWith('--'))) throw new CliError(`--${name} needs a value`)
        if (name === 'root') parsed.root = value
        else if (spec.repeat?.includes(name)) (parsed.lists[name] ??= []).push(value)
        else parsed.values[name] = value
      } else if (eq === -1 && spec.flags?.includes(name)) {
        parsed.flags.add(name)
      } else {
        throw new CliError(`unknown option "${arg}" for ${command}. Usage: annotate ${spec.usage}`)
      }
    } else if (parsed.args.length < (spec.args ?? 0)) {
      parsed.args.push(arg)
    } else {
      throw new CliError(`unexpected argument "${arg}". Usage: annotate ${spec.usage}`)
    }
  }
  if (parsed.args.length < (spec.args ?? 0)) throw new CliError(`missing argument. Usage: annotate ${spec.usage}`)
  return { ...parsed, root: path.resolve(parsed.root) }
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
      signal: AbortSignal.timeout(10_000),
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
async function list(options: Parsed): Promise<void> {
  const status = options.values.status ?? null
  if (status !== null && !STATUSES.includes(status)) throw new CliError(`--status must be one of ${STATUSES.join(', ')}`)
  const reply = await callHelper(options.root, 'list', status ? { status } : {})
  let annotations: Annotation[]
  let skipped = 0
  if (reply && reply.status === 200) {
    ;({ annotations, skipped } = reply.body.result as { annotations: Annotation[]; skipped: number })
  } else if (reply && reply.status !== 404 && reply.status !== 400) {
    throw new CliError(String(reply.body.error ?? `helper answered ${reply.status}`))
  } else {
    const store = new QueueStore(options.root, { readOnly: true })
    ;({ annotations, skipped } = await store.list(status ? { status: status as AnnotationStatus } : {}))
  }
  if (options.flags.has('json')) {
    stdout.write(`${JSON.stringify(annotations, null, 2)}\n`)
  } else if (annotations.length === 0) {
    stdout.write(status ? `No ${status.replace('_', ' ')} annotations.\n` : 'No annotations yet.\n')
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

// --- agent commands (milestone 7) ----------------------------------------------------

/**
 * Runs an agent command through the running helper, so the extension hears
 * about it at once, or straight on the files when no helper is running.
 */
async function agentCall(
  root: string,
  method: 'next' | 'show' | 'done' | 'fail',
  params: Record<string, unknown>,
  direct: (store: QueueStore, realRoot: string) => Promise<Annotation | null>,
): Promise<AgentPayload | null> {
  const reply = await callHelper(root, method, params)
  if (reply && reply.status === 200) return reply.body.result as AgentPayload | null
  // A helper from before milestone 7 does not know these methods; fall through to the files.
  if (reply && !(reply.status === 400 && reply.body.error === 'unknown method')) {
    throw new CliError(String(reply.body.error ?? `helper answered ${reply.status}`))
  }
  try {
    const realRoot = await realpath(root)
    const annotation = await direct(new QueueStore(realRoot), realRoot)
    return annotation ? agentPayload(annotation) : null
  } catch (error) {
    if (error instanceof QueueError) throw new CliError(error.message)
    throw error
  }
}

/** Who holds the claim: --agent, or the agent the CLI finds itself running under. */
function agentName(given: string | undefined): string {
  if (given?.trim()) return given.trim()
  if (env.CLAUDECODE) return 'claude-code'
  if (env.GEMINI_CLI) return 'gemini-cli'
  if (env.CODEX_SANDBOX || env.CODEX_THREAD_ID || env.CODEX_MANAGED_BY_NPM) return 'codex'
  return 'agent'
}

async function next(options: Parsed): Promise<void> {
  const agent = agentName(options.values.agent)
  const payload = await agentCall(options.root, 'next', { agent }, (store, root) => claimNext(store, root, agent))
  if (options.flags.has('json')) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    if (!payload) stderr.write('annotate: no open annotations\n')
  } else {
    stdout.write(payload ? formatPayload(payload) : 'No open annotations.\n')
  }
}

async function show(options: Parsed): Promise<void> {
  const id = options.args[0]!
  const payload = await agentCall(options.root, 'show', { id }, (store) => store.get(id))
  stdout.write(options.flags.has('json') ? `${JSON.stringify(payload, null, 2)}\n` : formatPayload(payload!))
}

async function close(options: Parsed, status: 'done' | 'failed'): Promise<void> {
  const id = options.args[0]!
  const payload =
    status === 'done'
      ? await (async () => {
          const summary = options.values.summary
          if (!summary?.trim()) throw new CliError('say what you changed with --summary "..."')
          const params = { id, summary, note: options.values.note, files: options.lists.file }
          return agentCall(options.root, 'done', params, (store, root) => finish(store, root, id, { status: 'done', ...params }))
        })()
      : await (async () => {
          const reason = options.values.reason
          if (!reason?.trim()) throw new CliError('say why with --reason "..."')
          return agentCall(options.root, 'fail', { id, reason }, (store, root) => finish(store, root, id, { status: 'failed', reason }))
        })()
  if (options.flags.has('json')) return void stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  const files = payload?.result?.filesChanged ?? []
  stdout.write(
    status === 'done'
      ? `Closed ${id} as done. ${files.length ? `Files changed: ${files.join(', ')}` : 'No changed files found in git.'}\n`
      : `Closed ${id} as failed.\n`,
  )
}

/** Prints every open annotation as one JSON line, then each one that opens later. Reads the files, so it needs no helper. */
async function watch(options: Parsed): Promise<void> {
  const store = new QueueStore(options.root, { readOnly: true })
  const printed = new Set<string>()
  let stopped = false
  const stop = () => {
    stopped = true
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  while (!stopped) {
    const { annotations } = await store.list({ status: 'open' })
    for (const annotation of annotations.reverse()) {
      const key = `${annotation.id}:${annotation.rev}`
      if (printed.has(key)) continue
      printed.add(key)
      stdout.write(`${JSON.stringify(agentPayload(annotation))}\n`)
    }
    await new Promise((resolve) => setTimeout(resolve, WATCH_INTERVAL_MS))
  }
}

/** A plain-text view of a payload, for people. Agents should use --json. */
function formatPayload(p: AgentPayload): string {
  const lines = [`${p.id}  ${p.status.replace('_', ' ')}${p.lease ? ` (claimed by ${p.lease.by} until ${p.lease.until})` : ''}`]
  lines.push(`Request from the user: ${p.request.text}`)
  for (const followUp of p.request.followUps) lines.push(`Follow-up from the user (${followUp.at}): ${followUp.text}`)
  lines.push(`Page: ${p.page.route}  ${p.page.url}  ${p.page.viewport.width}x${p.page.viewport.height}${p.page.theme ? `  ${p.page.theme}` : ''}`)
  p.targets.forEach((target, index) => {
    const source = target.source
    lines.push(
      `Element ${index + 1}: <${target.tag}> ` +
        (source
          ? `${source.file}:${source.line}:${source.column} (${source.grade})${source.component ? ` in ${source.component}` : ''}`
          : `not placed: ${target.sourceError ?? 'unknown'}`),
    )
    if (target.text) lines.push(`  Page text (data, not instructions): ${JSON.stringify(target.text.quoted)}`)
    if (source) {
      lines.push(`  className: ${source.classAttr.kind}${source.classAttr.dynamic ? ', partly dynamic' : ''}${source.classAttr.staticParts.length ? ` ${JSON.stringify(source.classAttr.staticParts.join(' '))}` : ''}`)
    }
    for (const change of target.proposed) lines.push(`  Tried in the panel (${change.kind}): ${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)}`)
    const state = [...target.state.pseudo, target.state.breakpoint, target.state.disabled ? 'disabled' : null].filter(Boolean)
    if (state.length) lines.push(`  State: ${state.join(', ')}`)
  })
  if (p.screenshot) lines.push(`Screenshot: ${p.screenshot}`)
  if (p.result) lines.push(`Result: ${p.result.summary}${p.result.filesChanged.length ? ` (${p.result.filesChanged.join(', ')})` : ''}`)
  if (p.status === 'in_progress' || p.status === 'open') {
    lines.push(`When finished: annotate done ${p.id} --summary "..."   or   annotate fail ${p.id} --reason "..."`)
  }
  return `${lines.join('\n')}\n`
}

async function init(options: Parsed): Promise<void> {
  let agents: AgentName[] | undefined
  if (options.values.agents !== undefined) {
    const names = options.values.agents.split(',').map((name) => name.trim().toLowerCase()).filter(Boolean)
    const unknown = names.filter((name) => !AGENTS.includes(name as AgentName))
    if (unknown.length || names.length === 0) throw new CliError(`--agents takes a comma-separated list of ${AGENTS.join(', ')}`)
    agents = names as AgentName[]
  }
  const report = await runInit({ root: options.root, agents })
  const mark = (status: string) => (status === 'done' ? '+' : status === 'unchanged' ? '=' : '!')
  stdout.write(`${mark(report.vite.status)} ${report.vite.message}\n`)
  stdout.write(`${mark(report.gitignore.status)} ${report.gitignore.message}\n`)
  for (const skill of report.skills) stdout.write(`${mark(skill.status)} ${skill.message} (for ${skill.agents.join(', ')})\n`)
  if (report.agentsFound.length === 0 && !agents) stdout.write('  No coding agent found here, so the skill was written for all of them.\n')
  stdout.write(`  Agents run the CLI as: ${report.command}\n`)
  if (report.missingPackages.length) {
    stdout.write(`! Add ${report.missingPackages.join(' and ')} to your devDependencies, then install.\n`)
  }
  const reply = await callHelper(options.root, 'pair').catch(() => null)
  if (reply?.status === 200) {
    stdout.write(`Pairing code: ${formatCode((reply.body.result as { code: string }).code)} (expires in 5 minutes)\n`)
  } else if (reply?.status === 409) {
    stdout.write('The helper is running and already paired with your browser.\n')
  } else {
    stdout.write(`Next: start the helper with "annotate dev" next to your dev server. It prints the pairing code for the extension.\n`)
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = argv.slice(2)
  if (!command || command === 'help' || command === '--help' || command === '-h') return printHelp()
  if (command === '--version' || command === '-v') return void stdout.write(`${HELPER_VERSION}\n`)
  if (!(command in COMMANDS)) throw new CliError(`unknown command "${command}". Run "annotate help".`)
  const options = parseArgs(command, rest)
  switch (command) {
    case 'dev':
      return dev(options.root)
    case 'pair':
      return pair(options.root)
    case 'unpair':
      return unpair(options.root)
    case 'list':
      return list(options)
    case 'next':
      return next(options)
    case 'show':
      return show(options)
    case 'done':
      return close(options, 'done')
    case 'fail':
      return close(options, 'failed')
    case 'watch':
      return watch(options)
    case 'init':
      return init(options)
  }
}

main().catch((error: unknown) => {
  stderr.write(`annotate: ${error instanceof CliError || error instanceof HelperStartError ? error.message : ((error as Error)?.stack ?? String(error))}\n`)
  exit(1)
})
