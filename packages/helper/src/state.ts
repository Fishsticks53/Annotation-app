import { randomBytes, createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile, chmod } from 'node:fs/promises'
import path from 'node:path'
import { STATE_DIR } from './constants.ts'

/** Contents of .annotate/helper.json, read by the CLI and (later) the Vite plugin. */
export interface HelperInfo {
  version: string
  port: number
  pid: number
  projectId: string
  startedAt: string
}

export function statePath(root: string, name: string): string {
  return path.join(root, STATE_DIR, name)
}

export async function ensureStateDir(root: string): Promise<void> {
  await mkdir(path.join(root, STATE_DIR), { recursive: true })
}

/**
 * Writes a file atomically (temp file, then rename). Secrets get mode 0600;
 * on Windows the mode is ignored and the file inherits the folder's ACL.
 */
export async function writeStateFile(root: string, name: string, data: string, secret = false): Promise<void> {
  await ensureStateDir(root)
  const target = statePath(root, name)
  const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, data, { mode: secret ? 0o600 : 0o644 })
  if (secret) await chmod(temp, 0o600)
  await rename(temp, target)
}

export async function readStateJson<T>(root: string, name: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(statePath(root, name), 'utf8')) as T
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

export async function readStateText(root: string, name: string): Promise<string | null> {
  try {
    return (await readFile(statePath(root, name), 'utf8')).trim()
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

export async function removeStateFile(root: string, name: string): Promise<void> {
  await rm(statePath(root, name), { force: true })
}

/** Stable id for a project: a hash of its real root path, so the path itself is never sent anywhere. */
export function projectIdFor(realRoot: string): string {
  return createHash('sha256').update(realRoot).digest('hex').slice(0, 16)
}

export function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT'
}

/** True when a process with this id exists (signal 0 only checks). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
}
