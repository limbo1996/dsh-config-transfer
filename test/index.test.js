import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from '../index.js'
import { readPending, writePending } from '../lib/pending.js'

function makeServices(profileDir) {
  return {
    profileContext: { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') },
    pluginManager: {
      async listBundles() {
        return []
      },
      async listPlugins() {
        return []
      },
    },
    configEditor: {
      configuration() {
        return [
          {
            entry: {
              options: { id: 'ui-theme', name: '@deepseek-ai/dsh-client-ui-theme' },
            },
            override: { preference: 'dark', apiKey: 'sk-abcdefghijklmnopqrstuvwxyz' },
            inherited: {},
          },
        ]
      },
    },
    settings: {
      describe() {
        return []
      },
    },
    workspaceRegistry: {
      list() {
        return []
      },
    },
  }
}

function makeCtx(services, routes) {
  const disposers = []
  const listeners = new Map()
  const ctx = {
    get(name) {
      return services[name]
    },
    inject(_deps, callback) {
      callback({
        connection: {
          fetch: {
            register(route) {
              routes.set(route.path, route)
              return () => routes.delete(route.path)
            },
          },
        },
        effect(callback) {
          const dispose = callback()
          const fn = typeof dispose === 'function' ? dispose : () => undefined
          disposers.push(fn)
          return fn
        },
        get: ctx.get,
      })
      return () => undefined
    },
    effect(callback) {
      const dispose = callback()
      const fn = typeof dispose === 'function' ? dispose : () => undefined
      disposers.push(fn)
      return fn
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
      return () => listeners.get(event)?.delete(listener)
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) listener()
    },
    disposeAll() {
      for (const fn of disposers.splice(0)) fn()
    },
    logger: { warn() {} },
  }
  return ctx
}

test('host registers all routes and exports a redacted snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-index-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  await writeFile(join(profileDir, 'package.json'), '{"name":"dsh-profile-desktop"}')
  const previousHome = process.env.DSH_HOME
  const previousAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = join(root, 'dsh')
  process.env.DSH_AGENTS_HOME = join(root, 'agents')
  const routes = new Map()
  try {
    const services = makeServices(profileDir)
    apply(makeCtx(services, routes))
    assert.deepEqual(
      [...routes.keys()].sort(),
      ['/api/dsh-config-transfer/apply', '/api/dsh-config-transfer/export', '/api/dsh-config-transfer/plan', '/api/dsh-config-transfer/state'],
    )
    const response = await routes
      .get('/api/dsh-config-transfer/export')
      .fetch(new Request('http://127.0.0.1/api/dsh-config-transfer/export'))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.snapshot.format, 'dsh-config-transfer')
    assert.equal(body.snapshot.profile.configs[0].config.apiKey, undefined)
    assert.ok(body.snapshot.profile.configs[0].redacted.length > 0)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = previousAgents
    await rm(root, { recursive: true, force: true })
  }
})

test('plan route validates malformed input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-index-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  await writeFile(join(profileDir, 'package.json'), '{"name":"dsh-profile-desktop"}')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh')
  const routes = new Map()
  try {
    apply(makeCtx(makeServices(profileDir), routes))
    const response = await routes.get('/api/dsh-config-transfer/plan').fetch(
      new Request('http://127.0.0.1/api/dsh-config-transfer/plan', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ format: 'other' }),
      }),
    )
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.equal(body.ok, false)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(root, { recursive: true, force: true })
  }
})

test('disposing host plugin stops in-flight retry from rescheduling a zombie timer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-index-dispose-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  await writeFile(join(profileDir, 'package.json'), '{"name":"dsh-profile-desktop"}')
  const dshHome = join(root, 'dsh')
  const homes = { dshHome, agentsHome: join(root, 'agents') }
  await writePending(homes, {
    attempts: 5,
    inserts: [],
    configs: [],
    settings: [],
    rows: [{ moduleName: 'missing-plugin', patchId: null, enabled: true }],
  })

  const previousHome = process.env.DSH_HOME
  const previousAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = dshHome
  process.env.DSH_AGENTS_HOME = join(root, 'agents')

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const routes = new Map()
  try {
    let listPluginsCalls = 0
    let resolveListPlugins
    let listPluginsStarted
    const startedPromise = new Promise((resolve) => {
      listPluginsStarted = resolve
    })

    const services = makeServices(profileDir)
    services.pluginManager.listPlugins = () => {
      listPluginsCalls += 1
      listPluginsStarted?.()
      return new Promise((resolve) => {
        resolveListPlugins = resolve
      })
    }

    const ctx = makeCtx(services, routes)
    apply(ctx)

    // Fire the startup retry (2500ms) so retryPending is in-flight.
    t.mock.timers.tick(2500)
    await startedPromise
    assert.equal(listPluginsCalls, 1)

    // Unload plugin while retryPending is still awaiting listPlugins().
    ctx.disposeAll()

    // Let the in-flight retry finish with remaining pending rows.
    resolveListPlugins([])
    for (let i = 0; i < 200; i += 1) {
      const current = await readPending(homes)
      if (current?.attempts === 0) break
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal((await readPending(homes))?.attempts, 0)
    await new Promise((resolve) => setImmediate(resolve))

    // Advance past the 8000ms startup reschedule window; no zombie retry may fire.
    t.mock.timers.tick(20000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(listPluginsCalls, 1)
  } finally {
    t.mock.timers.reset()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = previousAgents
    await rm(root, { recursive: true, force: true })
  }
})

test('concurrent export and apply requests return 409 busy until export finishes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-index-lock-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  await writeFile(join(profileDir, 'package.json'), '{"name":"dsh-profile-desktop"}')
  const previousHome = process.env.DSH_HOME
  const previousAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = join(root, 'dsh')
  process.env.DSH_AGENTS_HOME = join(root, 'agents')
  const routes = new Map()
  let ctx
  try {
    let releaseBundles
    let bundlesStarted
    let blockNext = true
    const startedPromise = new Promise((resolve) => {
      bundlesStarted = resolve
    })

    const services = makeServices(profileDir)
    services.pluginManager.listBundles = () => {
      if (!blockNext) return Promise.resolve([])
      blockNext = false
      bundlesStarted()
      return new Promise((resolve) => {
        releaseBundles = resolve
      })
    }

    ctx = makeCtx(services, routes)
    apply(ctx)

    // Start first export and wait until it is inside collectSnapshot.
    const firstExportPromise = routes
      .get('/api/dsh-config-transfer/export')
      .fetch(new Request('http://127.0.0.1/api/dsh-config-transfer/export'))
    await startedPromise

    // Concurrent export must fail with 409 busy.
    const secondExport = await routes
      .get('/api/dsh-config-transfer/export')
      .fetch(new Request('http://127.0.0.1/api/dsh-config-transfer/export'))
    assert.equal(secondExport.status, 409)
    const secondBody = await secondExport.json()
    assert.equal(secondBody.ok, false)
    assert.equal(secondBody.code, 'busy')

    // Concurrent apply must also fail with 409 busy.
    const concurrentApply = await routes.get('/api/dsh-config-transfer/apply').fetch(
      new Request('http://127.0.0.1/api/dsh-config-transfer/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ format: 'dsh-config-transfer', version: 1 }),
      }),
    )
    assert.equal(concurrentApply.status, 409)
    const applyBody = await concurrentApply.json()
    assert.equal(applyBody.ok, false)
    assert.equal(applyBody.code, 'busy')

    // Release first export and verify it succeeds and releases the lock.
    releaseBundles([])
    const firstExport = await firstExportPromise
    assert.equal(firstExport.status, 200)
    const firstBody = await firstExport.json()
    assert.equal(firstBody.ok, true)

    // Subsequent export should succeed now that exporting is false.
    const thirdExport = await routes
      .get('/api/dsh-config-transfer/export')
      .fetch(new Request('http://127.0.0.1/api/dsh-config-transfer/export'))
    assert.equal(thirdExport.status, 200)
  } finally {
    ctx?.disposeAll()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = previousAgents
    await rm(root, { recursive: true, force: true })
  }
})
