import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { clearPending, pendingCounts, pendingPath, readPending, writePending } from '../lib/pending.js'

function lockError(code) {
  const error = new Error(`simulated ${code}`)
  error.code = code
  return error
}

test('writePending, readPending, pendingCounts, and clearPending round-trip', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-pending-'))
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  try {
    assert.equal(await readPending(homes), undefined)
    assert.deepEqual(pendingCounts(undefined), { inserts: 0, configs: 0, settings: 0, rows: 0, total: 0 })
    assert.deepEqual(pendingCounts(null), { inserts: 0, configs: 0, settings: 0, rows: 0, total: 0 })

    await writePending(homes, {
      attempts: 2,
      inserts: [{ id: 'ins-1', name: 'mod-a' }],
      configs: [{ id: 'cfg-1', config: { a: 1 } }],
      settings: [{ namespace: 'ns', value: { k: 'v' } }],
      rows: [{ moduleName: 'mod-b', patchId: null, enabled: true }],
    })

    const loaded = await readPending(homes)
    assert.equal(loaded.version, 1)
    assert.equal(loaded.attempts, 2)
    assert.equal(typeof loaded.updatedAt, 'string')
    assert.equal(loaded.inserts.length, 1)
    assert.equal(loaded.configs.length, 1)
    assert.equal(loaded.settings.length, 1)
    assert.equal(loaded.rows.length, 1)
    assert.deepEqual(pendingCounts(loaded), { inserts: 1, configs: 1, settings: 1, rows: 1, total: 4 })

    await clearPending(homes)
    assert.equal(await readPending(homes), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readPending handles corrupt JSON and unsupported versions cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-pending-corrupt-'))
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  const target = pendingPath(homes)
  try {
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, '{not valid json', 'utf8')
    const warnings = []
    const logger = { warn: (msg) => warnings.push(msg) }

    assert.equal(await readPending(homes, { logger }), undefined)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /corrupt/i)

    await writeFile(target, JSON.stringify({ version: 99, inserts: [] }), 'utf8')
    assert.equal(await readPending(homes, { logger }), undefined)
    assert.equal(warnings.length, 2)
    assert.match(warnings[1], /unsupported/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readPending retries transient Windows lock errors instead of treating queue as empty', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-pending-read-retry-'))
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  try {
    await writePending(homes, {
      attempts: 1,
      inserts: [],
      configs: [{ id: 'cfg-1', config: { theme: 'dark' } }],
      settings: [],
      rows: [],
    })

    const transientErrors = ['EACCES', 'EBUSY', 'EPERM']
    let calls = 0
    const delays = []
    const loaded = await readPending(homes, {
      readFile: async (filePath, encoding) => {
        const index = calls
        calls += 1
        if (index < transientErrors.length) throw lockError(transientErrors[index])
        return readFile(filePath, encoding)
      },
      delay: async (ms) => {
        delays.push(ms)
      },
    })

    assert.equal(calls, 4)
    assert.deepEqual(delays, [25, 50, 75])
    assert.ok(loaded !== undefined)
    assert.equal(loaded.configs.length, 1)
    assert.equal(loaded.configs[0].id, 'cfg-1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readPending returns undefined after exhausting lock retries and does not retry ENOENT', async () => {
  const homes = { dshHome: '/tmp/nonexistent-dsh-home', agentsHome: '/tmp/nonexistent-agents' }
  const warnings = []
  const logger = { warn: (msg) => warnings.push(msg) }

  let lockCalls = 0
  const lockDelays = []
  const lockedResult = await readPending(homes, {
    logger,
    readFile: async () => {
      lockCalls += 1
      throw lockError('EBUSY')
    },
    delay: async (ms) => {
      lockDelays.push(ms)
    },
  })
  assert.equal(lockedResult, undefined)
  assert.equal(lockCalls, 6)
  assert.deepEqual(lockDelays, [25, 50, 75, 100, 125])
  assert.equal(warnings.length, 1)

  let enoentCalls = 0
  const enoentResult = await readPending(homes, {
    logger,
    readFile: async () => {
      enoentCalls += 1
      throw lockError('ENOENT')
    },
    delay: async () => {
      throw new Error('should not delay on ENOENT')
    },
  })
  assert.equal(enoentResult, undefined)
  assert.equal(enoentCalls, 1)
  assert.equal(warnings.length, 1)
})

test('clearPending retries transient Windows lock errors and throws when exhausted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-pending-clear-retry-'))
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  try {
    await writePending(homes, {
      attempts: 0,
      inserts: [],
      configs: [],
      settings: [],
      rows: [{ moduleName: 'mod-x', patchId: null, enabled: true }],
    })

    const transientErrors = ['EPERM', 'EACCES', 'EBUSY']
    let calls = 0
    const delays = []
    await clearPending(homes, {
      rm: async (filePath, opts) => {
        const index = calls
        calls += 1
        if (index < transientErrors.length) throw lockError(transientErrors[index])
        return rm(filePath, opts)
      },
      delay: async (ms) => {
        delays.push(ms)
      },
    })

    assert.equal(calls, 4)
    assert.deepEqual(delays, [25, 50, 75])
    assert.equal(await readPending(homes), undefined)

    let exhaustedCalls = 0
    await assert.rejects(
      clearPending(homes, {
        rm: async () => {
          exhaustedCalls += 1
          throw lockError('EACCES')
        },
        delay: async () => undefined,
      }),
      { code: 'EACCES' },
    )
    assert.equal(exhaustedCalls, 6)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
