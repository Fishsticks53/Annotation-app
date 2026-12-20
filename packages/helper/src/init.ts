import { execFile } from 'node:child_process'
import { access, mkdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { Visitor, parseSync } from 'vite'
import { STATE_DIR } from './constants.ts'
import { writeAtomic } from './edits.ts'
import { SKILL_MARKER, SKILL_NAME, skillMarkdown } from './skill.ts'
import { isNotFound } from './state.ts'

// `annotate init` (spec: Setup). It adds the Vite plugin to the project's
// Vite config, keeps .annotate/ out of git, and writes the skill file for each
// coding agent it finds. It installs nothing and never touches package.json.
//
// Skill folders, checked against each agent's docs on Dec 20, 2026:
// - Claude Code reads .claude/skills/<name>/SKILL.md.
// - Codex reads .agents/skills/<name>/SKILL.md, from the folder it starts in up to the repository root.
// - Gemini CLI reads .gemini/skills/ or its alias .agents/skills/ (the alias wins), so the Codex copy serves it too.

export type AgentName = 'claude' | 'codex' | 'gemini'
export const AGENTS: readonly AgentName[] = ['claude', 'codex', 'gemini']

const SKILL_DIRS: Record<AgentName, string> = {
  claude: '.claude/skills',
  codex: '.agents/skills',
  gemini: '.agents/skills',
}

/** Signs an agent is used here: a folder or instructions file in the repository, or its command on PATH. */
const AGENT_SIGNS: Record<AgentName, { files: string[]; command: string }> = {
  claude: { files: ['.claude', 'CLAUDE.md'], command: 'claude' },
  codex: { files: ['.codex', '.agents', 'AGENTS.md'], command: 'codex' },
  gemini: { files: ['.gemini', 'GEMINI.md'], command: 'gemini' },
}

const VITE_CONFIGS = ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cts', 'vite.config.cjs']
const PLUGIN_PACKAGE = '@annotate/vite-plugin'
const HELPER_PACKAGE = '@annotate/helper'

export interface InitOptions {
  /** The folder Vite runs in. */
  root: string
  /** Agents to write the skill for. Defaults to the ones found, or all of them when none are. */
  agents?: AgentName[]
  /** Looks a command up on PATH. Tests pass a stub. */
  onPath?: (command: string) => Promise<boolean>
}

export type StepResult = { status: 'done' | 'unchanged' | 'skipped'; message: string }

export interface InitReport {
  /** Where the skill files go: the git repository root, or the project when it is not in one. */
  skillsRoot: string
  /** How an agent standing in skillsRoot runs the CLI. */
  command: string
  vite: StepResult
  gitignore: StepResult
  skills: Array<StepResult & { file: string; agents: AgentName[] }>
  /** Packages the project still needs as dev dependencies. */
  missingPackages: string[]
  agentsFound: AgentName[]
}

export async function runInit(options: InitOptions): Promise<InitReport> {
  const root = await realpath(path.resolve(options.root))
  const top = await gitTopLevel(root)
  const skillsRoot = top && isInside(top, root) ? top : root
  const projectDir = path.relative(skillsRoot, root).split(path.sep).join('/')
  const command = cliCommand(projectDir, await packageManager(root, skillsRoot))

  const agentsFound = await detectAgents([...new Set([skillsRoot, root])], options.onPath ?? commandOnPath)
  const agents = options.agents?.length ? options.agents : agentsFound.length ? agentsFound : [...AGENTS]

  const skills: InitReport['skills'] = []
  const byDir = new Map<string, AgentName[]>()
  for (const agent of agents) byDir.set(SKILL_DIRS[agent], [...(byDir.get(SKILL_DIRS[agent]) ?? []), agent])
  for (const [dir, names] of byDir) {
    const file = path.join(skillsRoot, dir, SKILL_NAME, 'SKILL.md')
    skills.push({ file, agents: names, ...(await writeSkill(file, skillMarkdown(command, projectDir))) })
  }

  return {
    skillsRoot,
    command,
    vite: await addVitePlugin(root),
    gitignore: await ignoreStateDir(root),
    skills,
    missingPackages: await missingPackages(root),
    agentsFound,
  }
}

// --- the command an agent runs -------------------------------------------------

type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun'

/** Finds the package manager from the nearest lockfile between the project and the skills root. */
async function packageManager(root: string, skillsRoot: string): Promise<PackageManager> {
  const locks: Array<[string, PackageManager]> = [
    ['pnpm-lock.yaml', 'pnpm'],
    ['bun.lock', 'bun'],
    ['bun.lockb', 'bun'],
    ['yarn.lock', 'yarn'],
    ['package-lock.json', 'npm'],
  ]
  for (let dir = root; ; dir = path.dirname(dir)) {
    for (const [file, manager] of locks) if (await exists(path.join(dir, file))) return manager
    if (dir === skillsRoot || path.dirname(dir) === dir) return 'npm'
  }
}

/**
 * The CLI command, as run from the skills root. `relative` is the project
 * folder relative to it; when it is not empty the command changes into it in
 * a subshell, so the agent's own working folder stays where it was.
 */
export function cliCommand(relative: string, manager: PackageManager): string {
  const dir = relative.split(path.sep).join('/')
  if (manager === 'pnpm') return dir ? `pnpm --dir ${shellWord(dir)} exec annotate` : 'pnpm exec annotate'
  const run = manager === 'bun' ? 'bunx annotate' : manager === 'yarn' ? 'yarn annotate' : 'npx annotate'
  return dir ? `(cd ${shellWord(dir)} && ${run})` : run
}

function shellWord(word: string): string {
  return /^[\w./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`
}

// --- agents ---------------------------------------------------------------------

async function detectAgents(dirs: string[], onPath: (command: string) => Promise<boolean>): Promise<AgentName[]> {
  const found: AgentName[] = []
  for (const agent of AGENTS) {
    const { files, command } = AGENT_SIGNS[agent]
    let seen = false
    for (const dir of dirs) for (const file of files) if (!seen && (await exists(path.join(dir, file)))) seen = true
    if (seen || (await onPath(command))) found.push(agent)
  }
  return found
}

function commandOnPath(command: string): Promise<boolean> {
  const finder = process.platform === 'win32' ? 'where' : 'which'
  return new Promise((resolve) => {
    execFile(finder, [command], { timeout: 2000, windowsHide: true }, (error) => resolve(!error))
  })
}

async function writeSkill(file: string, content: string): Promise<StepResult> {
  let current: string | null = null
  try {
    current = await readFile(file, 'utf8')
  } catch (error) {
    if (!isNotFound(error)) throw error
  }
  const shown = path.basename(path.dirname(path.dirname(path.dirname(file)))) + '/skills/annotate/SKILL.md'
  if (current === content) return { status: 'unchanged', message: `${shown} is up to date` }
  if (current !== null && !current.includes(SKILL_MARKER)) {
    return { status: 'skipped', message: `${shown} exists and was not written by annotate init, so it was left alone` }
  }
  await mkdir(path.dirname(file), { recursive: true })
  await writeAtomic(file, content)
  return { status: 'done', message: `${current === null ? 'Wrote' : 'Updated'} ${shown}` }
}

// --- vite.config ------------------------------------------------------------------

type Node = { type: string; start: number; end: number; [key: string]: any }

/** Adds `import annotate from '@annotate/vite-plugin'` and `annotate()` at the front of the `plugins` array. */
export async function addVitePlugin(root: string): Promise<StepResult> {
  let file: string | null = null
  for (const name of VITE_CONFIGS) {
    if (await exists(path.join(root, name))) {
      file = name
      break
    }
  }
  if (!file) return { status: 'skipped', message: `No vite.config file found in ${root}. Is this the folder Vite runs in?` }
  const full = path.join(root, file)
  const code = await readFile(full, 'utf8')
  const result = addPluginToConfig(code, file)
  if (result.status !== 'done') return { status: result.status, message: result.message }
  await writeAtomic(full, result.code)
  return { status: 'done', message: `Added annotate() to the plugins in ${file}` }
}

export function addPluginToConfig(
  code: string,
  filename: string,
): { status: 'done'; code: string; message: string } | { status: 'unchanged' | 'skipped'; message: string } {
  if (code.includes(PLUGIN_PACKAGE)) return { status: 'unchanged', message: `${filename} already uses ${PLUGIN_PACKAGE}` }
  const manual = `Add it by hand: import annotate from '${PLUGIN_PACKAGE}', then put annotate() first in plugins.`
  const lang = /\.[cm]?ts$/.test(filename) ? 'ts' : 'js'
  const parsed = parseSync(filename, code, { lang })
  if (parsed.errors.length > 0) return { status: 'skipped', message: `Could not parse ${filename}. ${manual}` }
  if (/\brequire\s*\(/.test(code) && !parsed.program.body.some((n: Node) => n.type === 'ImportDeclaration')) {
    return { status: 'skipped', message: `${filename} uses require(). ${manual}` }
  }

  const arrays: Node[] = []
  new Visitor({
    Property(node) {
      const prop = node as unknown as Node
      const key = prop.key as Node
      const named = (key.type === 'Identifier' && key.name === 'plugins') || (key.type === 'Literal' && key.value === 'plugins')
      if (named) arrays.push(prop.value as Node)
    },
  }).visit(parsed.program)
  // Exactly one `plugins` anywhere, and written as a list: anything else (worker plugins, a variable) is left to the user.
  if (arrays.length !== 1 || arrays[0]!.type !== 'ArrayExpression') {
    const found = arrays.length > 1 ? 'Found more than one plugins setting' : arrays.length ? 'The plugins setting is not a plain [...] list' : 'Found no plugins: [...] list'
    return { status: 'skipped', message: `${found} in ${filename}. ${manual}` }
  }

  const name = /\bannotate\b/.test(code) ? 'annotateSource' : 'annotate'
  const array = arrays[0]!
  const first = (array.elements as Array<Node | null>)[0]
  const insertAt = first ? first.start : array.start + 1
  const call = first ? `${name}(), ` : `${name}()`
  const imports = (parsed.program.body as Node[]).filter((n) => n.type === 'ImportDeclaration')
  const importLine = `import ${name} from '${PLUGIN_PACKAGE}'`
  const newline = code.includes('\r\n') ? '\r\n' : '\n'

  // Insert the later position first so the earlier offset stays valid.
  let next = code.slice(0, insertAt) + call + code.slice(insertAt)
  if (imports.length > 0) {
    const after = imports.at(-1)!.end
    next = next.slice(0, after) + newline + importLine + next.slice(after)
  } else {
    next = importLine + newline + next
  }
  if (parseSync(filename, next, { lang }).errors.length > 0) {
    return { status: 'skipped', message: `Could not add the plugin to ${filename} safely. ${manual}` }
  }
  return { status: 'done', code: next, message: `Added ${name}() to ${filename}` }
}

// --- .gitignore and packages --------------------------------------------------------

async function ignoreStateDir(root: string): Promise<StepResult> {
  // In a repository, a .gitignore further up (a monorepo root) may already cover it.
  if (await gitIgnores(root, `${STATE_DIR}/annotations/x.json`)) {
    return { status: 'unchanged', message: `git already ignores ${STATE_DIR}/` }
  }
  const file = path.join(root, '.gitignore')
  let current = ''
  try {
    current = await readFile(file, 'utf8')
  } catch (error) {
    if (!isNotFound(error)) throw error
  }
  const lines = current.split(/\r?\n/).map((line) => line.trim())
  if (lines.some((line) => [STATE_DIR, `${STATE_DIR}/`, `/${STATE_DIR}`, `/${STATE_DIR}/`].includes(line))) {
    return { status: 'unchanged', message: `.gitignore already ignores ${STATE_DIR}/` }
  }
  const newline = current.includes('\r\n') ? '\r\n' : '\n'
  const prefix = current === '' || current.endsWith('\n') ? '' : newline
  await writeAtomic(file, `${current}${prefix}${current ? newline : ''}# Annotation helper state (queue, tokens, screenshots)${newline}${STATE_DIR}/${newline}`)
  return { status: 'done', message: `Added ${STATE_DIR}/ to .gitignore` }
}

async function missingPackages(root: string): Promise<string[]> {
  let pkg: Record<string, Record<string, string> | undefined>
  try {
    pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  } catch {
    return [PLUGIN_PACKAGE, HELPER_PACKAGE]
  }
  const has = (name: string) => Boolean(pkg.dependencies?.[name] ?? pkg.devDependencies?.[name])
  return [PLUGIN_PACKAGE, HELPER_PACKAGE].filter((name) => !has(name))
}

// --- small helpers --------------------------------------------------------------------

function gitIgnores(root: string, file: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('git', ['check-ignore', '-q', '--no-index', file], { cwd: root, timeout: 2000, windowsHide: true }, (error) => resolve(!error))
  })
}

function gitTopLevel(root: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', '--show-toplevel'], { cwd: root, timeout: 2000, windowsHide: true }, (error, stdout) =>
      error ? resolve(null) : realpath(stdout.trim()).then(resolve, () => resolve(null)),
    )
  })
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}
