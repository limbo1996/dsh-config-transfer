import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getAtPath,
  isSecretKey,
  preserveSecretFields,
  sanitizeValue,
  restoreRedacted,
  scrubText,
  scrubUrl,
  stripDangerousKeys,
} from '../lib/sanitize.js'

test('secret key detection avoids token counters', () => {
  for (const key of [
    'apiKey',
    'api_key',
    'OPENAI_API_KEY',
    'refreshToken',
    'password',
    'clientSecret',
    'Authorization',
    'tokens',
    'accessTokens',
    'refreshTokens',
    'apiTokens',
    'API_TOKENS',
  ]) {
    assert.equal(isSecretKey(key), true, key)
  }
  for (const key of [
    'maxTokens',
    'max_tokens',
    'inputTokens',
    'input_tokens',
    'outputTokens',
    'output_tokens',
    'totalTokens',
    'total_tokens',
    'prompt_tokens',
    'completion_tokens',
    'context_tokens',
    'cached_tokens',
    'reasoning_tokens',
    'token_count',
    'tokenLimit',
    'token_limit',
    'tokens_used',
    'tokenUsage',
    'model',
    'provider',
    'reasoningEffort',
  ]) {
    assert.equal(isSecretKey(key), false, key)
  }
})

test('sanitizeValue redacts plural token credential fields while keeping token counters', () => {
  const { value, redactions } = sanitizeValue({
    tokens: ['opaque-token-1', 'opaque-token-2'],
    accessTokens: { primary: 'opaque-access' },
    refreshTokens: ['opaque-refresh'],
    apiTokens: ['opaque-api'],
    API_TOKENS: 'opaque-env-list',
    max_tokens: 4096,
    prompt_tokens: 120,
    completion_tokens: 80,
    tokens_used: 200,
  })
  assert.deepEqual(value, {
    max_tokens: 4096,
    prompt_tokens: 120,
    completion_tokens: 80,
    tokens_used: 200,
  })
  const paths = redactions.map((entry) => entry.path.join('.'))
  for (const key of ['tokens', 'accessTokens', 'refreshTokens', 'apiTokens', 'API_TOKENS']) {
    assert.ok(paths.includes(key), `expected ${key} to be redacted`)
  }
})

test('sanitizeValue drops credential fields and reports their paths', () => {
  const { value, redactions } = sanitizeValue({
    provider: 'deepseek',
    apiKey: 'sk-abcdefghijklmnopqrstuvwxyz',
    maxTokens: 4096,
    nested: { refreshToken: 'refresh-value', temperature: 0.2 },
  })
  assert.deepEqual(value, {
    provider: 'deepseek',
    maxTokens: 4096,
    nested: { temperature: 0.2 },
  })
  assert.ok(redactions.some((entry) => entry.path.join('.') === 'apiKey'))
  assert.ok(redactions.some((entry) => entry.path.join('.') === 'nested.refreshToken'))
})

test('environment and header objects are redacted selectively', () => {
  const { value } = sanitizeValue({
    env: {
      PATH: '/usr/bin',
      ZOTERO_LOCAL: 'true',
      OPENAI_API_KEY: 'sk-abcdefghijklmnopqrstuvwxyz',
      GITHUB_TOKEN: 'ghp_abcdefghijklmnopqrstuvwxyz',
    },
    headers: {
      accept: 'application/json',
      Authorization: 'Bearer abcdefghijklmnopqrstuvwxyz',
      'x-api-key': 'key-value',
    },
  })
  assert.deepEqual(value, {
    env: { PATH: '/usr/bin', ZOTERO_LOCAL: 'true' },
    headers: { accept: 'application/json' },
  })
})

test('recognizable key formats are removed from free text', () => {
  const text = 'use sk-abcdefghijklmnopqrstuvwxyz and Bearer abcdefghijklmnopqrstuvwxyz'
  const scrubbed = scrubText(text)
  assert.equal(scrubbed.includes('sk-abcdefghijklmnopqrstuvwxyz'), false)
  assert.equal(scrubbed.includes('Bearer abcdefghijklmnopqrstuvwxyz'), false)
})

test('URL userinfo and credential query parameters are removed', () => {
  const scrubbed = scrubUrl('https://user:pass@example.com/path?api_key=secret&x=1')
  assert.equal(scrubbed.includes('user'), false)
  assert.equal(scrubbed.includes('api_key'), false)
  assert.ok(scrubbed.includes('x=1'))
})

test('sanitizeValue tolerates cycles', () => {
  const input = { name: 'x' }
  input.self = input
  assert.doesNotThrow(() => sanitizeValue(input))
})

test('sanitizeValue keeps shared subtrees instead of nulling the second one', () => {
  const shared = { provider: 'deepseek', maxTokens: 1024 }
  const { value } = sanitizeValue({ first: shared, second: shared })
  assert.deepEqual(value.first, { provider: 'deepseek', maxTokens: 1024 })
  assert.deepEqual(value.second, { provider: 'deepseek', maxTokens: 1024 })
})

test('sanitizeValue records redactions for every path referencing a shared object or array', () => {
  const shared = {
    provider: 'deepseek',
    apiKey: 'sk-abcdefghijklmnopqrstuvwxyz',
    env: { DB_KEY: 'db-secret', PATH: '/usr/bin' },
    endpoint: 'https://user:pass@example.com/v1',
  }
  const sharedList = [{ refreshToken: 'tok-1', ok: true }]
  const { value, redactions } = sanitizeValue({
    first: shared,
    second: shared,
    listA: sharedList,
    listB: sharedList,
  })
  assert.deepEqual(value.first, {
    provider: 'deepseek',
    env: { PATH: '/usr/bin' },
    endpoint: 'https://example.com/v1',
  })
  assert.deepEqual(value.second, value.first)
  const paths = redactions.map((entry) => entry.path.join('.'))
  for (const expected of [
    'first.apiKey',
    'first.env.DB_KEY',
    'first.endpoint',
    'second.apiKey',
    'second.env.DB_KEY',
    'second.endpoint',
    'listA.0.refreshToken',
    'listB.0.refreshToken',
  ]) {
    assert.ok(paths.includes(expected), `expected redaction path ${expected}`)
  }

  const restored = restoreRedacted(value, redactions, {
    first: { apiKey: 'target-key-1', env: { DB_KEY: 'target-db-1' }, endpoint: 'https://u1:p1@example.com/v1' },
    second: { apiKey: 'target-key-2', env: { DB_KEY: 'target-db-2' }, endpoint: 'https://u2:p2@example.com/v1' },
    listA: [{ refreshToken: 'rt-1' }],
    listB: [{ refreshToken: 'rt-2' }],
  })
  assert.equal(restored.first.apiKey, 'target-key-1')
  assert.equal(restored.second.apiKey, 'target-key-2')
  assert.equal(restored.first.env.DB_KEY, 'target-db-1')
  assert.equal(restored.second.env.DB_KEY, 'target-db-2')
  assert.equal(restored.listA[0].refreshToken, 'rt-1')
  assert.equal(restored.listB[0].refreshToken, 'rt-2')
})

test('restoreRedacted keeps a credential already present on the target', () => {
  const config = { providers: { deepseek: { model: 'deepseek-flash' } } }
  const redactions = [{ path: ['providers', 'deepseek', 'apiKey'] }]
  const current = { providers: { deepseek: { apiKey: 'existing-key' } } }
  const restored = restoreRedacted(config, redactions, current)
  assert.deepEqual(restored, {
    providers: { deepseek: { model: 'deepseek-flash', apiKey: 'existing-key' } },
  })
})

test('getAtPath and restoreRedacted reject non-string/non-safe-integer segments and prototype access', () => {
  const target = { safe: { value: 'ok' }, list: ['a', 'b'] }
  assert.equal(getAtPath(target, [['__proto__'], 'polluted']), undefined)
  assert.equal(getAtPath(target, [{ toString: () => 'safe' }, 'value']), undefined)
  assert.equal(getAtPath(target, ['toString']), undefined)
  assert.equal(getAtPath(target, ['list', -1]), undefined)
  assert.equal(getAtPath(target, ['list', 1.5]), undefined)
  assert.equal(getAtPath(target, ['list', NaN]), undefined)
  assert.equal(getAtPath(target, ['list', 1]), 'b')

  const config = { safe: {} }
  const current = { polluted: true }
  const restored = restoreRedacted(
    config,
    [
      { path: [['__proto__'], 'polluted'] },
      { path: ['constructor', 'prototype', 'polluted'] },
      { path: ['toString'] },
    ],
    current,
  )
  assert.deepEqual(restored, { safe: {} })
  assert.equal({}.polluted, undefined)
})

test('restoreRedacted supports root-level path: [] restoration', () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz'
  const { value, redactions } = sanitizeValue(secret)
  assert.equal(value, '***REDACTED***')
  assert.deepEqual(redactions, [{ path: [], reason: 'credential text' }])

  const restored = restoreRedacted(value, redactions, secret)
  assert.equal(restored, secret)

  const currentObj = { secret: 'keep-me' }
  const restoredObj = restoreRedacted({}, [{ path: [] }], currentObj)
  assert.deepEqual(restoredObj, currentObj)
  assert.notEqual(restoredObj, currentObj)

  assert.equal(restoreRedacted(value, redactions, undefined), value)
})

test('preserveSecretFields keeps target credentials not named by the export', () => {
  const next = {
    providers: { deepseek: { model: 'deepseek-flash' } },
    env: { PATH: '/usr/bin' },
    headers: { accept: 'application/json' },
    removed: 'source-removed-this',
  }
  const current = {
    providers: { deepseek: { apiKey: 'target-key' } },
    env: { OPENAI_API_KEY: 'target-env-key', PATH: '/usr/bin' },
    headers: { Authorization: 'Bearer target-token', accept: 'application/json' },
    removed: 'target-value',
  }
  const merged = preserveSecretFields(next, current)
  assert.equal(merged.providers.deepseek.apiKey, 'target-key')
  assert.equal(merged.providers.deepseek.model, 'deepseek-flash')
  assert.equal(merged.env.OPENAI_API_KEY, 'target-env-key')
  assert.equal(merged.headers.Authorization, 'Bearer target-token')
  assert.equal(Object.prototype.hasOwnProperty.call(merged, 'removed'), true)
  assert.equal(merged.removed, 'source-removed-this')
})

test('preserveSecretFields keeps nested credentials when the source omits a subtree', () => {
  const merged = preserveSecretFields(
    {},
    {
      providers: { deepseek: { apiKey: 'target-key', model: 'deepseek-flash' } },
      env: { PATH: '/usr/bin', OPENAI_API_KEY: 'target-env-key' },
    },
  )
  assert.deepEqual(merged, {
    providers: { deepseek: { apiKey: 'target-key' } },
    env: { OPENAI_API_KEY: 'target-env-key' },
  })
})

test('preserveSecretFields preserves env- and header-specific credentials when next omits them', () => {
  const merged = preserveSecretFields(
    { name: 'mcp' },
    {
      env: {
        PATH: '/usr/bin',
        DB_KEY: 'db-secret-value',
        SERVICE_AUTH: 'auth-secret-value',
      },
      headers: {
        accept: 'application/json',
        'proxy-authorization': 'Basic c2VjcmV0',
        'x-api-key': 'header-api-key',
      },
    },
  )
  assert.deepEqual(merged, {
    name: 'mcp',
    env: {
      DB_KEY: 'db-secret-value',
      SERVICE_AUTH: 'auth-secret-value',
    },
    headers: {
      'proxy-authorization': 'Basic c2VjcmV0',
      'x-api-key': 'header-api-key',
    },
  })
})

test('preserveSecretFields does not overwrite explicit null or array values', () => {
  const merged = preserveSecretFields(
    {
      env: null,
      headers: ['x-custom'],
      nested: null,
      list: [1, 2],
    },
    {
      env: { DB_KEY: 'db-secret-value' },
      headers: { 'proxy-authorization': 'Basic c2VjcmV0', Authorization: 'Bearer tok' },
      nested: { apiKey: 'nested-secret' },
      list: { apiKey: 'list-secret' },
    },
  )
  assert.deepEqual(merged, {
    env: null,
    headers: ['x-custom'],
    nested: null,
    list: [1, 2],
  })
})

test('preserveSecretFields does not mutate the caller input object', () => {
  const next = {
    providers: { deepseek: { model: 'deepseek-flash' } },
    env: { PATH: '/usr/bin' },
  }
  const snapshot = structuredClone(next)
  const merged = preserveSecretFields(next, {
    providers: { deepseek: { apiKey: 'target-key' } },
    env: { DB_KEY: 'db-secret-value' },
    headers: { 'proxy-authorization': 'Basic c2VjcmV0' },
  })
  assert.deepEqual(next, snapshot)
  assert.equal(merged.providers.deepseek.apiKey, 'target-key')
  assert.equal(merged.env.DB_KEY, 'db-secret-value')
  assert.equal(merged.headers['proxy-authorization'], 'Basic c2VjcmV0')
})

test('stripDangerousKeys removes prototype-polluting keys', () => {
  const parsed = JSON.parse('{"__proto__":{"polluted":true},"safe":{"constructor":{"x":1},"ok":2}}')
  const cleaned = stripDangerousKeys(parsed)
  assert.deepEqual(cleaned, { safe: { ok: 2 } })
  assert.equal({}.polluted, undefined)
})

test('stripDangerousKeys and sanitizeValue guard against extreme nesting and cycles', () => {
  let deep = { leaf: 'ok' }
  for (let i = 0; i < 1000; i += 1) {
    deep = { child: deep }
  }
  assert.doesNotThrow(() => stripDangerousKeys(deep))
  assert.doesNotThrow(() => sanitizeValue(deep))

  const cyclic = { ok: 1 }
  cyclic.self = cyclic
  const stripped = stripDangerousKeys(cyclic)
  assert.equal(stripped.ok, 1)
  assert.equal(stripped.self, null)
})

test('preserveSecretFields tolerates cycles, deep nesting, and uncloneable runtime values', () => {
  const current = {
    apiKey: 'target-key',
    handler: () => 'uncloneable',
    tag: Symbol('meta'),
    nested: {
      secretToken: 'nested-secret',
      badSecret: () => 'nope',
    },
  }
  current.self = current
  current.nested.loop = current.nested

  const next = {
    model: 'deepseek-flash',
    callback: () => 'next-fn',
  }
  next.self = next

  const merged = preserveSecretFields(next, current)
  assert.equal(merged.model, 'deepseek-flash')
  assert.equal(merged.apiKey, 'target-key')
  assert.equal(merged.nested.secretToken, 'nested-secret')
  assert.equal(merged.nested.badSecret, undefined)

  let deepCurrent = { apiKey: 'deep-secret' }
  let deepNext = { model: 'x' }
  for (let i = 0; i < 1000; i += 1) {
    deepCurrent = { child: deepCurrent }
    deepNext = { child: deepNext }
  }
  assert.doesNotThrow(() => preserveSecretFields(deepNext, deepCurrent))
  assert.doesNotThrow(() => preserveSecretFields({}, deepCurrent))
})

test('scrubUrl and scrubText remove embedded URL credentials in commands and free text', () => {
  const cmd = 'curl -fsSL "https://alice:s3cr3t@example.com/install.sh?token=tok123&v=1" | sh'
  assert.equal(scrubUrl(cmd), 'curl -fsSL "https://example.com/install.sh?v=1" | sh')
  assert.equal(scrubText(cmd), 'curl -fsSL "https://example.com/install.sh?v=1" | sh')

  const prose =
    'Run `git clone https://bob:ghp_1234567890abcdef1234567890@github.com/org/repo.git` or visit https://example.com/@alice.'
  assert.equal(
    scrubText(prose),
    'Run `git clone https://github.com/org/repo.git` or visit https://example.com/@alice.',
  )

  const envCmd = 'DATABASE_URL=postgres://admin:p@ss@db.internal:5432/app psql postgres://user:pw@${DB_HOST}:5432/app'
  assert.equal(
    scrubText(envCmd),
    'DATABASE_URL=postgres://db.internal:5432/app psql postgres://${DB_HOST}:5432/app',
  )

  const ipv6 = 'connect https://user:pass@[::1]:8443/api?api_key=xyz&ok=1'
  assert.equal(scrubText(ipv6), 'connect https://[::1]:8443/api?ok=1')

  const { value, redactions } = sanitizeValue({
    command: 'git clone https://alice:secret@github.com/org/private.git',
    contact: 'reach out to user@example.com for access',
  })
  assert.deepEqual(value, {
    command: 'git clone https://github.com/org/private.git',
    contact: 'reach out to user@example.com for access',
  })
  assert.deepEqual(redactions, [{ path: ['command'], reason: 'url credential' }])
})

test('scrubText and sanitizeValue redact PEM private key blocks without touching public certs', () => {
  const pemRsa = [
    'prefix',
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEAtoken1234567890',
    'line2',
    '-----END RSA PRIVATE KEY-----',
    'suffix',
  ].join('\n')
  const scrubbed = scrubText(pemRsa)
  assert.equal(scrubbed, 'prefix\n***REDACTED***\nsuffix')

  const pemOpenssh = [
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=',
    '-----END OPENSSH PRIVATE KEY-----',
  ].join('\n')
  const { value, redactions } = sanitizeValue({
    sshKey: pemOpenssh,
    cert: '-----BEGIN CERTIFICATE-----\nMIIB...\n-----END CERTIFICATE-----',
    pub: '-----BEGIN PUBLIC KEY-----\nMIIB...\n-----END PUBLIC KEY-----',
  })
  assert.equal(value.sshKey, '***REDACTED***')
  assert.equal(value.cert.includes('BEGIN CERTIFICATE'), true)
  assert.equal(value.pub.includes('BEGIN PUBLIC KEY'), true)
  assert.deepEqual(redactions, [{ path: ['sshKey'], reason: 'credential text' }])
})
