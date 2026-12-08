/**
 * Snapshot and restore user-owned skills.
 *
 * DSH reads user skills from <DSH_HOME>/skills and <AGENTS_HOME>/skills. Only
 * those two roots are touched; project skills, bundled skills, and skills a
 * third-party plugin keeps elsewhere are intentionally out of scope.
 */

import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  MAX_SKILLS,
  MAX_SKILL_FILES,
  MAX_SKILL_FILE_BYTES,
  MAX_EXPORT_SKILLS_BYTES,
} from './constants.js'
import { scrubText } from './sanitize.js'

const SKIP_DIRS = new Set(['.git', 'node_modules', '.svn', '.hg'])
const SKIP_FILES = new Set(['.DS_Store', '.npmrc', '.netrc'])
const SECRET_FILE_PATTERN = /(?:^|\/)(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx|keystore)|id_rsa|id_ed25519|credentials?(?:\..*)?|secrets?(?:\..*)?)$/iu
const SAFE_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const DEGRADABLE_FS_CODES = new Set(['EACCES', 'ENOTDIR'])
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

function buildFileEntry(path, encoded, info) {
  const entry = { path, ...encoded }
  if ((info.mode & 0o111) !== 0) entry.executable = true
  return entry
}

function isValidSkillName(name) {
  return typeof name === 'string' && SAFE_SKILL_NAME.test(name) && !name.startsWith('.')
}

function stripMarkdownExtension(filename) {
  return filename.replace(/\.md$/iu, '')
}

function toPosix(value) {
  return value.split(sep).join('/')
}

function isTextBuffer(buffer) {
  if (buffer.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    return true
  } catch {
    return false
  }
}

function encodeFile(buffer) {
  if (isTextBuffer(buffer)) {
    return { encoding: 'utf8', content: buffer.toString('utf8') }
  }
  return { encoding: 'base64', content: buffer.toString('base64') }
}

async function readSkillTree(root, relativeDir, budget, warnings) {
  const files = []
  let bytes = 0
  const startRemaining = budget.remaining
  const queue = [{ dir: join(root, relativeDir), prefix: '' }]
  while (queue.length > 0) {
    const current = queue.shift()
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch (error) {
      warnings.push(`Cannot read skill directory ${current.prefix}: ${error.message}`)
      continue
    }
    for (const entry of entries) {
      const relativePath = current.prefix === '' ? entry.name : `${current.prefix}/${entry.name}`
      if (entry.isSymbolicLink()) {
        warnings.push(`Skipped symlink in skill ${relativePath}`)
        continue
      }
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        queue.push({ dir: join(current.dir, entry.name), prefix: relativePath })
        continue
      }
      if (!entry.isFile()) continue
      if (SKIP_FILES.has(entry.name)) continue
      if (SECRET_FILE_PATTERN.test(relativePath)) {
        warnings.push(`Skipped secret-like skill file ${relativePath}`)
        continue
      }
      if (files.length >= MAX_SKILL_FILES) {
        warnings.push(`Skill ${relativeDir} exceeds ${MAX_SKILL_FILES} files; remaining files skipped`)
        return { files, bytes, budgetExhausted: false }
      }
      const fullPath = join(current.dir, entry.name)
      let info
      try {
        info = await stat(fullPath)
      } catch (error) {
        warnings.push(`Cannot stat skill file ${relativePath}: ${error.message}`)
        continue
      }
      if (info.size > MAX_SKILL_FILE_BYTES) {
        warnings.push(`Skipped large skill file ${relativePath} (${info.size} bytes)`)
        continue
      }
      if (budget.remaining < info.size) {
        budget.remaining = startRemaining
        warnings.push(`Skill export budget reached before ${relativeDir}/${relativePath}; skipped skill ${relativeDir}`)
        return { files: [], bytes: 0, budgetExhausted: true }
      }
      let buffer
      try {
        buffer = await readFile(fullPath)
      } catch (error) {
        warnings.push(`Cannot read skill file ${relativePath}: ${error.message}`)
        continue
      }
      if (budget.remaining < buffer.byteLength) {
        budget.remaining = startRemaining
        warnings.push(`Skill export budget reached while reading ${relativeDir}/${relativePath}; skipped skill ${relativeDir}`)
        return { files: [], bytes: 0, budgetExhausted: true }
      }
      budget.remaining -= buffer.byteLength
      bytes += buffer.byteLength
      const encoded = encodeFile(buffer)
      if (encoded.encoding === 'utf8') {
        const scrubbed = scrubText(encoded.content)
        if (scrubbed !== encoded.content) {
          warnings.push(`Redacted a credential-looking value in ${relativePath}`)
          encoded.content = scrubbed
        }
      }
      files.push(buildFileEntry(relativePath, encoded, info))
    }
  }
  return { files, bytes, budgetExhausted: false }
}

async function pathExists(path, warnings) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    if (warnings !== undefined && DEGRADABLE_FS_CODES.has(error.code)) {
      warnings.push(`Cannot access ${path}: ${error.message}`)
      return false
    }
    throw error
  }
}

/**
 * Collect user-owned skills from the two user roots.
 * @param {{ dshHome: string, agentsHome: string }} homes
 */
export async function collectSkills(homes) {
  const roots = [
    { root: 'dsh', path: join(homes.dshHome, 'skills') },
    { root: 'agents', path: join(homes.agentsHome, 'skills') },
  ]
  const budget = { remaining: MAX_EXPORT_SKILLS_BYTES }
  const warnings = []
  const skills = []
  let budgetExhausted = false
  for (const root of roots) {
    if (budgetExhausted) break
    if (!(await pathExists(root.path, warnings))) continue
    let entries
    try {
      entries = await readdir(root.path, { withFileTypes: true })
    } catch (error) {
      warnings.push(`Cannot read ${root.path}: ${error.message}`)
      continue
    }
    for (const entry of entries) {
      if (budgetExhausted) break
      if (skills.length >= MAX_SKILLS) {
        warnings.push(`Skill export stopped at ${MAX_SKILLS} skills`)
        break
      }
      if (entry.name.startsWith('.')) continue
      if (root.root === 'dsh' && entry.name === '.system') continue
      if (entry.isSymbolicLink()) {
        warnings.push(`Skipped symlinked skill ${entry.name} in ${root.path}`)
        continue
      }
      if (entry.isDirectory()) {
        const skillFile = join(root.path, entry.name, 'SKILL.md')
        if (!(await pathExists(skillFile, warnings))) continue
        if (!isValidSkillName(entry.name)) {
          warnings.push(`Skipped skill ${entry.name} with unsupported name in ${root.path}`)
          continue
        }
        const tree = await readSkillTree(root.path, entry.name, budget, warnings)
        if (tree.budgetExhausted) {
          budgetExhausted = true
          break
        }
        if (tree.files.length === 0) {
          warnings.push(`Skipped empty skill bundle ${entry.name}`)
          continue
        }
        skills.push({ root: root.root, name: entry.name, kind: 'bundle', files: tree.files, bytes: tree.bytes })
        continue
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
      if (entry.name === 'SKILL.md') continue
      const name = stripMarkdownExtension(entry.name)
      if (!isValidSkillName(name)) {
        warnings.push(`Skipped skill ${entry.name} with unsupported name in ${root.path}`)
        continue
      }
      const fullPath = join(root.path, entry.name)
      let info
      try {
        info = await stat(fullPath)
      } catch (error) {
        warnings.push(`Cannot stat skill ${entry.name}: ${error.message}`)
        continue
      }
      if (info.size > MAX_SKILL_FILE_BYTES) {
        warnings.push(`Skipped large skill file ${entry.name}`)
        continue
      }
      if (budget.remaining < info.size) {
        warnings.push(`Skill export budget reached before ${entry.name}`)
        budgetExhausted = true
        break
      }
      let buffer
      try {
        buffer = await readFile(fullPath)
      } catch (error) {
        warnings.push(`Cannot read skill ${entry.name}: ${error.message}`)
        continue
      }
      if (budget.remaining < buffer.byteLength) {
        warnings.push(`Skill export budget reached while reading ${entry.name}`)
        budgetExhausted = true
        break
      }
      budget.remaining -= buffer.byteLength
      const encoded = encodeFile(buffer)
      if (encoded.encoding === 'utf8') {
        const scrubbed = scrubText(encoded.content)
        if (scrubbed !== encoded.content) {
          warnings.push(`Redacted a credential-looking value in ${entry.name}`)
          encoded.content = scrubbed
        }
      }
      skills.push({
        root: root.root,
        name,
        kind: 'file',
        files: [buildFileEntry(entry.name, encoded, info)],
        bytes: buffer.byteLength,
      })
    }
  }
  return { skills, warnings }
}

function safeRelativePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0')) return undefined
  const posix = toPosix(path)
  if (isAbsolute(posix) || /^[A-Za-z]:/u.test(posix)) return undefined
  const normalized = normalize(posix)
  if (normalized === '.' || normalized.startsWith(`..${sep}`) || normalized === '..') return undefined
  return normalized.split(sep).join('/')
}

function decodeSkillFileContent(file) {
  if (file === null || typeof file !== 'object' || typeof file.content !== 'string') {
    return { error: 'invalid skill file payload' }
  }
  if (file.encoding === 'base64') {
    // Reject obviously oversized base64 strings before allocating a decoded Buffer.
    if (file.content.length > MAX_SKILL_FILE_BYTES * 2) {
      return { error: `skill file exceeds ${MAX_SKILL_FILE_BYTES} bytes` }
    }
    const content = Buffer.from(file.content, 'base64')
    if (content.byteLength > MAX_SKILL_FILE_BYTES) {
      return { error: `skill file exceeds ${MAX_SKILL_FILE_BYTES} bytes` }
    }
    return { content, bytes: content.byteLength }
  }
  if (file.encoding !== undefined && file.encoding !== 'utf8') {
    return { error: `unsupported skill file encoding ${String(file.encoding)}` }
  }
  const bytes = Buffer.byteLength(file.content, 'utf8')
  if (bytes > MAX_SKILL_FILE_BYTES) {
    return { error: `skill file exceeds ${MAX_SKILL_FILE_BYTES} bytes` }
  }
  return { content: file.content, bytes }
}

function prepareSkillWrites(skill) {
  if (skill.files.length > MAX_SKILL_FILES) {
    return { error: `skill exceeds ${MAX_SKILL_FILES} files` }
  }
  const sourceFiles = skill.kind === 'bundle' ? skill.files : [skill.files[0]]
  const entries = []
  let bytes = 0
  for (const file of sourceFiles) {
    if (file === undefined) return { error: 'missing file' }
    let rel
    if (skill.kind === 'bundle') {
      rel = safeRelativePath(file?.path)
      if (rel === undefined) return { error: `unsafe path ${file?.path}` }
    }
    const decoded = decodeSkillFileContent(file)
    if (decoded.error !== undefined) return { error: decoded.error }
    bytes += decoded.bytes
    if (bytes > MAX_EXPORT_SKILLS_BYTES) {
      return { error: `skill exceeds ${MAX_EXPORT_SKILLS_BYTES} byte import limit` }
    }
    entries.push({
      rel,
      content: decoded.content,
      mode: file.executable === true ? 0o755 : 0o644,
    })
  }
  return { entries, bytes }
}

async function writeSkillAtomically(targetRoot, skill, budget, options = {}) {
  const prepared = prepareSkillWrites(skill)
  if (prepared.error !== undefined) {
    return { status: 'failed', reason: prepared.error }
  }
  const target = join(targetRoot, skill.kind === 'bundle' ? skill.name : `${skill.name}.md`)
  if (await pathExists(target)) {
    return { status: 'skipped', reason: 'already-exists' }
  }
  if (budget !== undefined && budget.remaining < prepared.bytes) {
    return { status: 'failed', reason: `skill import budget of ${MAX_EXPORT_SKILLS_BYTES} bytes exceeded` }
  }
  const tempRoot = join(targetRoot, `.dsh-config-transfer-${randomUUID()}`)
  const tempTarget = join(tempRoot, skill.kind === 'bundle' ? skill.name : `${skill.name}.md`)
  const resolvedTempTarget = resolve(tempTarget)
  if (skill.kind === 'bundle') {
    for (const entry of prepared.entries) {
      const destination = resolve(resolvedTempTarget, entry.rel)
      if (destination !== resolvedTempTarget && !destination.startsWith(`${resolvedTempTarget}${sep}`)) {
        return { status: 'failed', reason: `unsafe path ${entry.rel}` }
      }
      entry.destination = destination
    }
  }
  const renameFn = options.rename ?? rename
  await mkdir(targetRoot, { recursive: true })
  try {
    if (skill.kind === 'bundle') {
      await mkdir(tempTarget, { recursive: true })
      for (const entry of prepared.entries) {
        await mkdir(dirname(entry.destination), { recursive: true })
        await writeFile(entry.destination, entry.content, { mode: entry.mode })
      }
    } else {
      await mkdir(tempRoot, { recursive: true })
      await writeFile(tempTarget, prepared.entries[0].content, { mode: prepared.entries[0].mode })
    }
    await withLockRetry(() => renameFn(tempTarget, target), options)
    if (budget !== undefined) budget.remaining -= prepared.bytes
    return { status: 'written' }
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
}

/**
 * Restore exported skills without overwriting any existing skill.
 * @param {{ dshHome: string, agentsHome: string }} homes
 * @param {unknown} skills
 * @param {{ rename?: typeof rename, delay?: (ms: number) => Promise<void>, maxAttempts?: number, baseDelayMs?: number }} [options]
 */
export async function applySkills(homes, skills, options = {}) {
  const report = { written: [], skipped: [], failed: [] }
  if (!Array.isArray(skills)) return report
  const budget = { remaining: MAX_EXPORT_SKILLS_BYTES }
  for (const skill of skills.slice(0, MAX_SKILLS)) {
    if (skill === null || typeof skill !== 'object') continue
    const root = skill.root === 'agents' ? 'agents' : skill.root === 'dsh' ? 'dsh' : undefined
    if (root === undefined) {
      report.failed.push({ name: String(skill.name ?? '?'), reason: 'unknown root' })
      continue
    }
    const name = typeof skill.name === 'string' ? skill.name : ''
    if (!isValidSkillName(name)) {
      report.failed.push({ name, reason: 'invalid skill name' })
      continue
    }
    const kind = skill.kind === 'file' ? 'file' : skill.kind === 'bundle' ? 'bundle' : undefined
    if (kind === undefined || !Array.isArray(skill.files) || skill.files.length === 0) {
      report.failed.push({ name, reason: 'invalid skill payload' })
      continue
    }
    const targetRoot = root === 'agents' ? join(homes.agentsHome, 'skills') : join(homes.dshHome, 'skills')
    try {
      const result = await writeSkillAtomically(targetRoot, { name, kind, files: skill.files }, budget, options)
      if (result.status === 'written') report.written.push({ root, name })
      else if (result.status === 'skipped') report.skipped.push({ root, name, reason: result.reason })
      else report.failed.push({ name, reason: result.reason })
    } catch (error) {
      report.failed.push({ name, reason: error.message })
    }
  }
  return report
}
