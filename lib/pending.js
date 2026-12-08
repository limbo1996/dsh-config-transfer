/**
 * Durable queue for import actions that could not be applied yet.
 *
 * A host-half installation often needs a restart before its entry exists, and
 * a disabled entry has no live fiber to edit. Keeping the remaining actions in
 * one owner-only JSON file lets the next activation finish the import without
 * asking the user to import the file again.
 */

import { mkdir, readFile, rm, writeFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const VERSION = 1
const LOCK_ERROR_CODES = new Set(['EACCES', 'EBUSY', 'EPERM'])
const LOCK_MAX_ATTEMPTS = 6
const LOCK_BASE_DELAY_MS = 25

function isLockError(error) {
  return error !== null && typeof error === 'object' && LOCK_ERROR_CODES.has(error.code)
}

async function withLockRetry(operation, options = {}) {
  const maxAttempts = options.maxAttempts ?? LOCK_MAX_ATTEMPTS
  const baseDelayMs = options.baseDelayMs ?? LOCK_BASE_DELAY_MS
  const sleep = options.delay ?? delay
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      if (!isLockError(error) || attempt === maxAttempts - 1) throw error
      await sleep(baseDelayMs * (attempt + 1))
    }
  }
}

export function pendingPath(homes) {
  return join(homes.dshHome, 'dsh-config-transfer', 'pending.json')
}

function normalizeList(value) {
  return Array.isArray(value) ? value : []
}

/** Read the queue; retries transient Windows file locks, returning undefined on missing or unreadable/corrupt files. */
export async function readPending(homes, options = {}) {
  const readFileFn = options.readFile ?? readFile
  const warn = options.logger?.warn
  let text
  try {
    text = await withLockRetry(() => readFileFn(pendingPath(homes), 'utf8'), options)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    warn?.(`dsh-config-transfer: failed to read pending queue: ${error?.message ?? error}`)
    return undefined
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    warn?.(`dsh-config-transfer: corrupt pending queue JSON: ${error?.message ?? error}`)
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.version !== VERSION) {
    warn?.('dsh-config-transfer: ignoring pending queue with unsupported format or version')
    return undefined
  }
  return {
    version: VERSION,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    attempts: Number.isSafeInteger(parsed.attempts) ? parsed.attempts : 0,
    inserts: normalizeList(parsed.inserts),
    configs: normalizeList(parsed.configs),
    settings: normalizeList(parsed.settings),
    rows: normalizeList(parsed.rows),
  }
}

export async function writePending(homes, pending, options = {}) {
  const path = pendingPath(homes)
  await mkdir(dirname(path), { recursive: true })
  const body = JSON.stringify(
    {
      version: VERSION,
      updatedAt: new Date().toISOString(),
      attempts: pending.attempts ?? 0,
      inserts: normalizeList(pending.inserts),
      configs: normalizeList(pending.configs),
      settings: normalizeList(pending.settings),
      rows: normalizeList(pending.rows),
    },
    null,
    2,
  )
  const renameFn = options.rename ?? rename
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, body, { mode: 0o600, flag: 'wx' })
    await withLockRetry(() => renameFn(temp, path), options)
  } finally {
    await rm(temp, { force: true }).catch(() => undefined)
  }
}

export async function clearPending(homes, options = {}) {
  const rmFn = options.rm ?? rm
  await withLockRetry(() => rmFn(pendingPath(homes), { force: true }), options)
}

export function pendingCounts(pending) {
  if (pending == null) return { inserts: 0, configs: 0, settings: 0, rows: 0, total: 0 }
  const counts = {
    inserts: pending.inserts.length,
    configs: pending.configs.length,
    settings: pending.settings.length,
    rows: pending.rows.length,
  }
  return { ...counts, total: counts.inserts + counts.configs + counts.settings + counts.rows }
}
