/**
 * Secret-aware sanitization for exported configuration.
 *
 * Two layers are combined:
 *  - structural: object keys that name credentials/API keys are dropped;
 *  - textual: recognizable key formats are replaced wherever they appear.
 *
 * The sanitizer never keeps a secret value "for reference". Dropped or
 * replaced values are reported by path so import can preserve a value that
 * already exists on the target machine instead of clearing it.
 */

import { MAX_REDACTIONS } from './constants.js'

const MAX_DEPTH = 64

const SECRET_KEY_EXACT = new Set([
  'apikey',
  'apikeys',
  'secret',
  'secrets',
  'password',
  'passwd',
  'passphrase',
  'pin',
  'token',
  'tokens',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'apitoken',
  'sessiontoken',
  'csrftoken',
  'oauthtoken',
  'authorization',
  'auth',
  'cookie',
  'cookies',
  'setcookie',
  'credential',
  'credentials',
  'privatekey',
  'accesskey',
  'secretkey',
  'sessionkey',
  'signingkey',
  'encryptionkey',
  'masterkey',
  'keytab',
  'dsn',
])

const NON_SECRET_KEY_SUFFIXES = [
  'maxtokens',
  'mintokens',
  'inputtokens',
  'outputtokens',
  'totaltokens',
  'prompttokens',
  'completiontokens',
  'contexttokens',
  'cachedtokens',
  'reasoningtokens',
  'thinkingtokens',
  'budgettokens',
  'usedtokens',
  'tokensused',
  'remainingtokens',
  'tokensremaining',
  'tokencount',
  'tokenlimit',
  'tokenbudget',
  'tokenmeter',
  'tokenusage',
  'tokenizer',
  'tokenize',
  'tokenestimate',
  'tokenspersecond',
  'tokensperminute',
]

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isDangerousKey(key) {
  return typeof key === 'string' && DANGEROUS_KEYS.has(key)
}

function isValidPathSegment(segment) {
  if (typeof segment === 'string') return !isDangerousKey(segment)
  return typeof segment === 'number' && Number.isSafeInteger(segment) && segment >= 0
}

const SECRET_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
])

/** Normalize a key so separators and case do not hide a credential name. */
export function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Whether an object key names a credential rather than ordinary data. */
export function isSecretKey(key) {
  if (typeof key !== 'string' || key.length === 0) return false
  const normalized = normalizeKey(key)
  if (normalized.length === 0) return false
  for (const suffix of NON_SECRET_KEY_SUFFIXES) {
    if (normalized === suffix || normalized.endsWith(suffix)) return false
  }
  if (SECRET_KEY_EXACT.has(normalized)) return true
  return /(?:apikey|secret|password|passwd|privatekey|accesskey|secretkey|credential|credentials|tokens?)$/u.test(normalized)
}

/** Whether an environment variable name names a credential. */
export function isSecretEnvKey(name) {
  const normalized = normalizeKey(name)
  if (normalized.length === 0) return false
  if (isSecretKey(name)) return true
  return (
    /(?:key|token|secret|password|passwd|credential|cookie|auth)$/u.test(normalized) ||
    /(?:apikey|secretkey|privatekey|accesskey|accesstoken|authtoken)/u.test(normalized)
  )
}

/** Whether an HTTP header carries a credential. */
export function isSecretHeader(name) {
  if (typeof name !== 'string') return false
  return SECRET_HEADERS.has(name.toLowerCase()) || isSecretKey(name)
}

const TEXT_RULES = [
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/gu,
    replacement: '***REDACTED***',
  },
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/gu, replacement: '***REDACTED***' },
  { pattern: /\bpk-[A-Za-z0-9_-]{20,}\b/gu, replacement: '***REDACTED***' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu, replacement: '***REDACTED***' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, replacement: '***REDACTED***' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu, replacement: '***REDACTED***' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/gu, replacement: '***REDACTED***' },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/gu, replacement: '***REDACTED***' },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu,
    replacement: '***REDACTED***',
  },
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/giu,
    replacement: '$1***REDACTED***',
  },
  {
    pattern: /\b(api[_-]?key\s*[:=]\s*['"]?)[A-Za-z0-9_-]{16,}/giu,
    replacement: '$1***REDACTED***',
  },
  {
    pattern: /\b(access[_-]?token\s*[:=]\s*['"]?)[A-Za-z0-9_.-]{20,}/giu,
    replacement: '$1***REDACTED***',
  },
]

const EMBEDDED_URL_PATTERN =
  /\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s"'`<>()[\]{}/?#]+@)?(?:\[[0-9a-fA-F:.]+\]|[^\s"'`<>()[\]{}]+)[^\s"'`<>()[\]{}]*/giu

/** Replace recognizable credential formats inside free text. */
export function scrubText(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  let next = scrubUrl(text)
  for (const rule of TEXT_RULES) {
    next = next.replace(rule.pattern, rule.replacement)
  }
  return next
}

/** Query-string names that are credentials even when the bare key is generic. */
function isSecretQueryKey(key) {
  const normalized = normalizeKey(key)
  return isSecretKey(key) || ['key', 'sig', 'signature', 'hmac', 'auth', 'code'].includes(normalized)
}

function scrubSingleUrl(text) {
  if (typeof text !== 'string' || !/^[a-z][a-z0-9+.-]*:\/\//iu.test(text)) return text
  if (!text.includes('@') && !text.includes('?')) return text
  let url
  try {
    url = new URL(text)
  } catch {
    return text.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]+@/iu, '$1')
  }
  let changed = false
  if (url.username !== '' || url.password !== '') {
    url.username = ''
    url.password = ''
    changed = true
  }
  for (const key of [...url.searchParams.keys()]) {
    if (isSecretQueryKey(key)) {
      url.searchParams.delete(key)
      changed = true
    }
  }
  return changed ? url.toString() : text
}

/** Strip URL userinfo and credential-named query parameters, including embedded URLs. */
export function scrubUrl(text) {
  if (typeof text !== 'string' || text.length === 0 || !text.includes('://')) return text
  if (!text.includes('@') && !text.includes('?')) return text
  const schemeSepIndex = text.indexOf('://')
  if (
    !/\s/.test(text) &&
    /^[a-z][a-z0-9+.-]*:\/\//iu.test(text) &&
    !text.includes('://', schemeSepIndex + 3)
  ) {
    try {
      new URL(text)
      return scrubSingleUrl(text)
    } catch {
      // Fall through to embedded URL scanning when delimiters surround a URL.
    }
  }
  return text.replace(EMBEDDED_URL_PATTERN, (match, offset, full) => {
    if (match.endsWith('@$') && full[offset + match.length] === '{') {
      return match.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]+@/iu, '$1')
    }
    const trailingMatch = match.match(/[.,;:!?]+$/u)
    const trailing = trailingMatch ? trailingMatch[0] : ''
    const core = trailing ? match.slice(0, -trailing.length) : match
    if (core.length === 0) return match
    return `${scrubSingleUrl(core)}${trailing}`
  })
}

function pushRedaction(list, path, reason) {
  if (list.length >= MAX_REDACTIONS) return
  list.push({ path, reason })
}

function replayRedactions(report, prefix, entries) {
  for (const item of entries) {
    if (report.length >= MAX_REDACTIONS) break
    pushRedaction(report, [...prefix, ...item.path], item.reason)
  }
}

function walkEnvironment(value, path, report, seen, cache, depth) {
  if (depth >= MAX_DEPTH) return null
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return sanitizeInner(value, path, report, seen, cache, depth)
  }
  if (seen.has(value)) return null
  seen.add(value)
  try {
    const out = {}
    for (const [name, entry] of Object.entries(value)) {
      if (isDangerousKey(name)) {
        pushRedaction(report, [...path, name], 'unsafe key')
        continue
      }
      if (isSecretEnvKey(name)) {
        pushRedaction(report, [...path, name], 'environment credential')
        continue
      }
      out[name] = sanitizeInner(entry, [...path, name], report, seen, cache, depth + 1)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function walkHeaders(value, path, report, seen, cache, depth) {
  if (depth >= MAX_DEPTH) return null
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return sanitizeInner(value, path, report, seen, cache, depth)
  }
  if (seen.has(value)) return null
  seen.add(value)
  try {
    const out = {}
    for (const [name, entry] of Object.entries(value)) {
      if (isDangerousKey(name)) {
        pushRedaction(report, [...path, name], 'unsafe key')
        continue
      }
      if (isSecretHeader(name)) {
        pushRedaction(report, [...path, name], 'header credential')
        continue
      }
      out[name] = sanitizeInner(entry, [...path, name], report, seen, cache, depth + 1)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function sanitizeString(value, path, report) {
  let next = scrubUrl(value)
  const scrubbed = scrubText(next)
  if (scrubbed !== next) {
    pushRedaction(report, path, 'credential text')
    next = scrubbed
  } else if (next !== value) {
    pushRedaction(report, path, 'url credential')
  }
  return next
}

function sanitizeInner(value, path, report, seen, cache, depth = 0) {
  if (typeof value === 'string') return sanitizeString(value, path, report)
  if (Array.isArray(value)) {
    if (depth >= MAX_DEPTH || seen.has(value)) return null
    const cached = cache.get(value)
    if (cached !== undefined) {
      replayRedactions(report, path, cached.redactions)
      return cached.value
    }
    const out = []
    const localReport = []
    cache.set(value, { value: out, redactions: localReport })
    seen.add(value)
    for (let index = 0; index < value.length; index += 1) {
      out.push(sanitizeInner(value[index], [index], localReport, seen, cache, depth + 1))
    }
    seen.delete(value)
    replayRedactions(report, path, localReport)
    return out
  }
  if (value !== null && typeof value === 'object') {
    if (depth >= MAX_DEPTH || seen.has(value)) return null
    const cached = cache.get(value)
    if (cached !== undefined) {
      replayRedactions(report, path, cached.redactions)
      return cached.value
    }
    const out = {}
    const localReport = []
    cache.set(value, { value: out, redactions: localReport })
    seen.add(value)
    for (const [key, entry] of Object.entries(value)) {
      if (isDangerousKey(key)) {
        pushRedaction(localReport, [key], 'unsafe key')
        continue
      }
      if (isSecretKey(key)) {
        pushRedaction(localReport, [key], 'credential field')
        continue
      }
      const normalized = normalizeKey(key)
      if (normalized === 'env' || normalized.endsWith('env') || normalized === 'environment') {
        out[key] = walkEnvironment(entry, [key], localReport, seen, cache, depth + 1)
        continue
      }
      if (normalized === 'headers' || normalized === 'header') {
        out[key] = walkHeaders(entry, [key], localReport, seen, cache, depth + 1)
        continue
      }
      out[key] = sanitizeInner(entry, [key], localReport, seen, cache, depth + 1)
    }
    seen.delete(value)
    replayRedactions(report, path, localReport)
    return out
  }
  return value
}

/**
 * Sanitize a JSON-compatible value.
 * @returns {{ value: unknown, redactions: { path: (string|number)[], reason: string }[] }}
 */
export function sanitizeValue(value) {
  const report = []
  const sanitized = sanitizeInner(value, [], report, new WeakSet(), new WeakMap())
  return { value: sanitized, redactions: report }
}

/** Read a value at an object path, returning undefined for absent segments. */
export function getAtPath(root, path) {
  if (!Array.isArray(path)) return undefined
  let current = root
  for (const segment of path) {
    if (!isValidPathSegment(segment)) return undefined
    if (current === null || typeof current !== 'object') return undefined
    if (Array.isArray(current)) {
      if (typeof segment !== 'number' || segment >= current.length) return undefined
    } else if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined
    }
    current = current[segment]
  }
  return current
}

/** Set a value at an object path, creating object containers as needed. */
function setAtPath(root, path, value) {
  if (root === null || typeof root !== 'object') return
  if (!Array.isArray(path) || path.length === 0) return
  if (path.some((segment) => !isValidPathSegment(segment))) return
  let current = root
  for (let index = 0; index < path.length - 1; index += 1) {
    const segment = path[index]
    const nextSegment = path[index + 1]
    if (Array.isArray(current) && typeof segment !== 'number') return
    let next = Object.prototype.hasOwnProperty.call(current, segment) ? current[segment] : undefined
    if (next === null || typeof next !== 'object') {
      next = typeof nextSegment === 'number' ? [] : {}
      current[segment] = next
    }
    current = next
  }
  const lastSegment = path[path.length - 1]
  if (Array.isArray(current) && typeof lastSegment !== 'number') return
  current[lastSegment] = value
}

/**
 * Re-insert values the export had to redact when the target machine already
 * has them, so importing never clears an existing credential.
 */
export function restoreRedacted(config, redactions, current) {
  if (!Array.isArray(redactions) || redactions.length === 0) return config
  const next = safeClone(config)
  for (const entry of redactions) {
    const path = Array.isArray(entry) ? entry : entry?.path
    if (!Array.isArray(path)) continue
    if (path.length === 0) {
      if (current !== undefined) {
        const clonedRoot = safeClone(current)
        if (clonedRoot !== undefined) return clonedRoot
      }
      continue
    }
    const currentValue = getAtPath(current, path)
    if (currentValue === undefined) continue
    const clonedValue = safeClone(currentValue)
    if (clonedValue === undefined) continue
    setAtPath(next, path, clonedValue)
  }
  return next
}

/** Whether an object or array carries no data. */
export function isEmptyValue(value) {
  if (value === null || value === undefined) return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value).length === 0
  return false
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeClone(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value
  if (typeof value === 'function' || typeof value === 'symbol') return undefined
  if (typeof value !== 'object') return value
  if (depth >= MAX_DEPTH || seen.has(value)) return undefined
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out = []
      for (let index = 0; index < value.length; index += 1) {
        const cloned = safeClone(value[index], depth + 1, seen)
        out.push(cloned === undefined ? null : cloned)
      }
      return out
    }
    if (value instanceof Date) return new Date(value.getTime())
    if (value instanceof RegExp) return new RegExp(value.source, value.flags)
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (isDangerousKey(key)) continue
      const cloned = safeClone(entry, depth + 1, seen)
      if (cloned !== undefined) out[key] = cloned
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function secretEnvSubset(value, depth = 0, seen = new WeakSet()) {
  if (depth >= MAX_DEPTH || !isPlainObject(value) || seen.has(value)) return undefined
  seen.add(value)
  try {
    const out = {}
    for (const [envKey, envValue] of Object.entries(value)) {
      if (isDangerousKey(envKey)) continue
      if (isSecretEnvKey(envKey)) {
        const cloned = safeClone(envValue, depth + 1, seen)
        if (cloned !== undefined) out[envKey] = cloned
      }
    }
    return Object.keys(out).length > 0 ? out : undefined
  } finally {
    seen.delete(value)
  }
}

function secretHeaderSubset(value, depth = 0, seen = new WeakSet()) {
  if (depth >= MAX_DEPTH || !isPlainObject(value) || seen.has(value)) return undefined
  seen.add(value)
  try {
    const out = {}
    for (const [headerName, headerValue] of Object.entries(value)) {
      if (isDangerousKey(headerName)) continue
      if (isSecretHeader(headerName)) {
        const cloned = safeClone(headerValue, depth + 1, seen)
        if (cloned !== undefined) out[headerName] = cloned
      }
    }
    return Object.keys(out).length > 0 ? out : undefined
  } finally {
    seen.delete(value)
  }
}

function secretInventorySubset(value, depth = 0, seen = new WeakSet()) {
  if (depth >= MAX_DEPTH || !isPlainObject(value) || seen.has(value)) return undefined
  seen.add(value)
  try {
    const out = {}
    for (const [key, child] of Object.entries(value)) {
      if (isDangerousKey(key)) continue
      if (isSecretKey(key)) {
        const cloned = safeClone(child, depth + 1, seen)
        if (cloned !== undefined) out[key] = cloned
        continue
      }
      const normalized = normalizeKey(key)
      if (normalized === 'env' || normalized.endsWith('env') || normalized === 'environment') {
        const env = secretEnvSubset(child, depth + 1, seen)
        if (env !== undefined) out[key] = env
        continue
      }
      if (normalized === 'headers' || normalized === 'header') {
        const headers = secretHeaderSubset(child, depth + 1, seen)
        if (headers !== undefined) out[key] = headers
        continue
      }
      const subset = secretInventorySubset(child, depth + 1, seen)
      if (subset !== undefined) out[key] = subset
    }
    return Object.keys(out).length > 0 ? out : undefined
  } finally {
    seen.delete(value)
  }
}

function preserveSecretFieldsInto(target, current, depth = 0, seen = new WeakSet()) {
  if (depth >= MAX_DEPTH || !isPlainObject(target) || !isPlainObject(current) || seen.has(current)) return target
  seen.add(current)
  try {
    for (const [key, value] of Object.entries(current)) {
      if (isDangerousKey(key)) continue
      const hasOwn = Object.prototype.hasOwnProperty.call(target, key)
      const nextValue = hasOwn ? target[key] : undefined
      if (isSecretKey(key)) {
        if (!hasOwn || nextValue === undefined) {
          const cloned = safeClone(value, depth + 1, seen)
          if (cloned !== undefined) target[key] = cloned
        }
        continue
      }
      const normalized = normalizeKey(key)
      if (normalized === 'env' || normalized.endsWith('env') || normalized === 'environment') {
        if (isPlainObject(value)) {
          if (isPlainObject(nextValue)) {
            for (const [envKey, envValue] of Object.entries(value)) {
              if (isDangerousKey(envKey)) continue
              if (
                isSecretEnvKey(envKey) &&
                (!Object.prototype.hasOwnProperty.call(nextValue, envKey) || nextValue[envKey] === undefined)
              ) {
                const cloned = safeClone(envValue, depth + 1, seen)
                if (cloned !== undefined) nextValue[envKey] = cloned
              }
            }
          } else if (!hasOwn || nextValue === undefined) {
            const subset = secretEnvSubset(value, depth + 1, seen)
            if (subset !== undefined) target[key] = subset
          }
        }
        continue
      }
      if (normalized === 'headers' || normalized === 'header') {
        if (isPlainObject(value)) {
          if (isPlainObject(nextValue)) {
            for (const [headerName, headerValue] of Object.entries(value)) {
              if (isDangerousKey(headerName)) continue
              if (
                isSecretHeader(headerName) &&
                (!Object.prototype.hasOwnProperty.call(nextValue, headerName) || nextValue[headerName] === undefined)
              ) {
                const cloned = safeClone(headerValue, depth + 1, seen)
                if (cloned !== undefined) nextValue[headerName] = cloned
              }
            }
          } else if (!hasOwn || nextValue === undefined) {
            const subset = secretHeaderSubset(value, depth + 1, seen)
            if (subset !== undefined) target[key] = subset
          }
        }
        continue
      }
      if (isPlainObject(nextValue) && isPlainObject(value)) {
        preserveSecretFieldsInto(nextValue, value, depth + 1, seen)
      } else if ((!hasOwn || nextValue === undefined) && isPlainObject(value)) {
        const subset = secretInventorySubset(value, depth + 1, seen)
        if (subset !== undefined) target[key] = subset
      }
    }
    return target
  } finally {
    seen.delete(current)
  }
}

/**
 * Keep credential-shaped fields the target already has when the imported
 * object does not mention them. This is a safety net for secrets the export
 * could not name: importing must not clear a key just because the source used
 * a different key name.
 */
export function preserveSecretFields(next, current) {
  if (!isPlainObject(next) || !isPlainObject(current)) return next
  const clonedNext = safeClone(next)
  if (!isPlainObject(clonedNext)) return next
  return preserveSecretFieldsInto(clonedNext, current, 0, new WeakSet())
}

/** Remove prototype-polluting keys from imported JSON before using it. */
export function stripDangerousKeys(value, depth = 0, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_DEPTH || seen.has(value)) return null
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => stripDangerousKeys(item, depth + 1, seen))
    }
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (isDangerousKey(key)) continue
      out[key] = stripDangerousKeys(entry, depth + 1, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}
