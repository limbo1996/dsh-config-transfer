import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runImport, retryPending } from '../lib/import.js'
import { buildPlan } from '../lib/plan.js'
import { pendingPath, readPending, writePending } from '../lib/pending.js'

function makeBuilt() {
  return {
    actions: {
      installs: [{ name: 'dsh-cost-meter', spec: 'dsh-cost-meter@1.9.9', version: '1.9.9', enabled: true }],
      enableBundles: [],
      disableBundles: [],
      inserts: [
        {
          id: 'mcp-test',
          name: '@scope/mcp',
          config: { command: 'mcp' },
          portable: true,
        },
      ],
      enableRows: [],
      disableRows: [
        {
          patchId: 'ui-theme',
          moduleName: '@deepseek-ai/dsh-client-ui-theme',
          enabled: false,
        },
      ],
      configs: [
        {
          id: 'ui-theme',
          name: '@deepseek-ai/dsh-client-ui-theme',
          config: { preference: 'light' },
          redacted: [],
        },
      ],
      settings: [{ ns: 'locale', user: { preference: 'zh' }, redacted: [] }],
      skills: [],
      pending: { inserts: [], configs: [], settings: [], rows: [] },
    },
    display: { manual: [], conflicts: [], warnings: [], source: { profile: 'desktop' } },
    input: { source: { exportedAt: '2026-10-20T10:00:00.000Z' } },
  }
}

function makeCtx(profileDir, calls) {
  const configuration = [
    {
      entry: {
        options: { id: 'ui-theme', name: '@deepseek-ai/dsh-client-ui-theme' },
      },
      override: { preference: 'dark' },
      inherited: {},
    },
  ]
  return {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'pluginManager') {
        return {
          async installBundle(spec, options) {
            calls.push({ type: 'install', spec, options })
            return { application: 'applied', changed: true, version: '1.9.9' }
          },
          async setPluginEnabled(patchId, enabled) {
            calls.push({ type: 'row', patchId, enabled })
            return { application: 'applied', changed: true }
          },
          async setBundleEnabled(name, enabled) {
            calls.push({ type: 'bundle', name, enabled })
            return { application: 'applied', changed: true }
          },
        }
      }
      if (name === 'configEditor') {
        return {
          configuration() {
            return configuration
          },
          async edit(entry, change) {
            const next = change(entry.options.config ?? {}, {})
            calls.push({ type: 'config', id: entry.options.id, next })
            configuration[0].override = next
          },
        }
      }
      if (name === 'settings') {
        return {
          describe() {
            return [{ ns: 'locale', user: { preference: 'en' }, revision: 1 }]
          },
          async update(ns, section, revision) {
            calls.push({ type: 'settings', ns, section, revision })
          },
        }
      }
      return undefined
    },
  }
}

test('runImport installs, writes inserts, toggles, and applies config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  const calls = []
  try {
    const report = await runImport(makeCtx(profileDir, calls), homes, makeBuilt(), () => undefined)
    assert.equal(report.installed.length, 1)
    assert.equal(report.insertsWritten.length, 1)
    assert.equal(report.rowChanges.length, 1)
    assert.equal(report.configsApplied.length, 1)
    assert.equal(report.settingsApplied.length, 1)
    assert.equal(report.pending.total, 0)
    assert.equal(await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8').then((text) => text.includes('mcp-test')), true)
    const install = calls.find((call) => call.type === 'install')
    assert.equal(install.spec, 'dsh-cost-meter@1.9.9')
    const config = calls.find((call) => call.type === 'config')
    assert.deepEqual(config.next, { preference: 'light' })
    const settings = calls.find((call) => call.type === 'settings')
    assert.deepEqual(settings.section, { preference: 'zh' })
    assert.equal(await readPending(homes), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runImport queues a config whose entry is not live and retry applies it later', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  const calls = []
  try {
    const built = makeBuilt()
    built.actions.configs = [
      {
        id: 'later-plugin',
        name: 'later-plugin',
        config: { enabled: true },
        redacted: [],
      },
    ]
    const report = await runImport(makeCtx(profileDir, calls), homes, built, () => undefined)
    assert.equal(report.configsApplied.length, 0)
    assert.equal(report.pending.configs, 1)
    const pending = await readPending(homes)
    assert.equal(pending.configs.length, 1)

    // The entry becomes live: retry should apply and clear the queue.
    const retryCtx = makeCtx(profileDir, calls)
    const original = retryCtx.get('configEditor')
    retryCtx.get = ((get) => (name) => {
      if (name !== 'configEditor') return get(name)
      return {
        configuration() {
          return [
            ...original.configuration(),
            {
              entry: { options: { id: 'later-plugin', name: 'later-plugin' } },
              override: {},
              inherited: {},
            },
          ]
        },
        edit: original.edit,
      }
    })(retryCtx.get)
    const result = await retryPending(retryCtx, homes, { resetAttempts: true })
    assert.equal(result.total, 0)
    assert.equal(await readPending(homes), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('applyPendingSetting and buildPlan preserve real target settings secrets without leaking them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  const calls = []
  const describeOptions = []
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'pluginManager') {
        return {
          async listBundles() {
            return []
          },
          async listPlugins() {
            return []
          },
        }
      }
      if (name === 'configEditor') {
        return {
          configuration() {
            return []
          },
        }
      }
      if (name === 'settings') {
        return {
          describe(options) {
            describeOptions.push(options)
            const redacted = options?.redactSecrets === true
            return [
              {
                ns: 'provider',
                user: {
                  model: 'old-model',
                  apiKey: redacted ? '***REDACTED***' : 'real-target-api-key',
                  token: redacted ? '***REDACTED***' : 'real-target-token',
                },
                revision: 3,
              },
            ]
          },
          async update(ns, section, revision) {
            calls.push({ type: 'settings', ns, section, revision })
          },
        }
      }
      return undefined
    },
  }
  const payload = {
    format: 'dsh-config-transfer',
    version: 1,
    exportedAt: '2026-10-20T10:00:00.000Z',
    source: { profile: 'desktop', platform: process.platform },
    profile: {
      name: 'desktop',
      bundleOrder: [],
      dependencies: {},
      bundles: [],
      plugins: [],
      inserts: [],
      configs: [],
      settings: [
        {
          ns: 'provider',
          user: { model: 'new-model' },
          redacted: [{ path: ['apiKey'], reason: 'credential field' }],
        },
      ],
    },
    skills: { skills: [] },
    workspaces: [],
  }
  try {
    const built = await buildPlan(ctx, homes, payload)
    assert.equal(built.display.summary.settings, 1)
    assert.equal(JSON.stringify(built.display).includes('real-target'), false)
    assert.equal(JSON.stringify(built.actions.settings).includes('real-target'), false)

    const report = await runImport(ctx, homes, built, () => undefined)
    assert.equal(report.settingsApplied.length, 1)
    assert.equal(report.settingsFailed.length, 0)
    assert.ok(describeOptions.every((opt) => opt?.redactSecrets === false))
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], {
      type: 'settings',
      ns: 'provider',
      section: {
        model: 'new-model',
        apiKey: 'real-target-api-key',
        token: 'real-target-token',
      },
      revision: 3,
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pending rows with patchId:null or not-found failure stay pending before restart and apply after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  let live = false
  const toggled = []
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'pluginManager') {
        return {
          async listPlugins() {
            if (!live) return []
            return [
              { patchId: 'resolved-row-id', moduleName: '@scope/module-only-plugin', enabled: true },
              { patchId: 'known-row-id', moduleName: '@scope/known-plugin', enabled: true },
            ]
          },
          async setPluginEnabled(patchId, enabled) {
            if (!live) {
              return { application: 'failed', error: { code: 'not-found', diagnostic: null } }
            }
            toggled.push({ patchId, enabled })
            return { application: 'applied', changed: true }
          },
        }
      }
      return undefined
    },
  }
  const built = {
    actions: {
      installs: [],
      enableBundles: [],
      disableBundles: [],
      inserts: [],
      enableRows: [],
      disableRows: [],
      configs: [],
      settings: [],
      skills: [],
      pending: {
        inserts: [],
        configs: [],
        settings: [],
        rows: [
          { patchId: null, moduleName: '@scope/module-only-plugin', enabled: false },
          { patchId: 'known-row-id', moduleName: '@scope/known-plugin', enabled: false },
        ],
      },
    },
    display: { manual: [], conflicts: [], warnings: [], source: { profile: 'desktop' } },
    input: { source: { exportedAt: '2026-10-20T10:00:00.000Z' } },
  }
  try {
    // Before restart: pre-restart retryPending in runImport must keep both rows pending.
    const report = await runImport(ctx, homes, built, () => undefined)
    assert.equal(report.pending.rows, 2)
    assert.equal(report.restartRequired, true)
    assert.equal(toggled.length, 0)
    const pendingBeforeRestart = await readPending(homes)
    assert.equal(pendingBeforeRestart.rows.length, 2)

    // After restart: plugins are live; retryPending resolves patchId by moduleName and applies both.
    live = true
    const retried = await retryPending(ctx, homes, { resetAttempts: true })
    assert.equal(retried.applied, 2)
    assert.equal(retried.failed, 0)
    assert.equal(retried.total, 0)
    assert.equal(await readPending(homes), undefined)
    assert.deepEqual(toggled, [
      { patchId: 'resolved-row-id', enabled: false },
      { patchId: 'known-row-id', enabled: false },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pending.json never persists target-machine plaintext secrets on transient insert, config, or setting failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  const patchPath = join(profileDir, 'cordis.patch.yml')
  await writeFile(
    patchPath,
    [
      '- insert:',
      '    - id: mcp-one',
      '      name: "@scope/mcp"',
      '      config:',
      '        mode: old',
      '        apiKey: target-insert-apikey',
      '        token: target-insert-token',
      '    - id: mcp-group',
      '      name: "@cordis/group"',
      '      group: true',
      '      config:',
      '        - id: child-1',
      '          name: "@scope/child"',
      '          config:',
      '            mode: old',
      '            apiKey: target-group-secret',
      '',
    ].join('\n'),
  )
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  let failWrites = true
  const configEdits = []
  const settingsUpdates = []
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath }
      }
      if (name === 'hmr') {
        return {
          async runExclusive(fn) {
            if (failWrites) throw new Error('changed during reload')
            return fn()
          },
        }
      }
      if (name === 'pluginManager') {
        return {
          async listBundles() {
            return []
          },
          async listPlugins() {
            return []
          },
        }
      }
      if (name === 'configEditor') {
        return {
          configuration() {
            return [
              {
                entry: { options: { id: 'cfg-plugin', name: '@scope/cfg-plugin' } },
                override: {
                  mode: 'old',
                  apiKey: 'target-config-apikey',
                  secretToken: 'target-config-token',
                },
                inherited: {},
              },
            ]
          },
          async edit(entry, change) {
            if (failWrites) throw new Error('entry no longer available')
            configEdits.push({ id: entry.options.id, next: change({}, {}) })
          },
        }
      }
      if (name === 'settings') {
        return {
          describe() {
            return [
              {
                ns: 'provider',
                user: {
                  model: 'old',
                  apiKey: 'target-setting-apikey',
                  token: 'target-setting-token',
                },
                revision: 2,
              },
            ]
          },
          async update(ns, section, revision) {
            if (failWrites) throw new Error('service not-loaded')
            settingsUpdates.push({ ns, section, revision })
          },
        }
      }
      return undefined
    },
  }
  const payload = {
    format: 'dsh-config-transfer',
    version: 1,
    exportedAt: '2026-10-20T10:00:00.000Z',
    source: { profile: 'desktop', platform: process.platform },
    profile: {
      name: 'desktop',
      bundleOrder: [],
      dependencies: {},
      bundles: [],
      plugins: [],
      inserts: [
        {
          id: 'mcp-one',
          name: '@scope/mcp',
          portable: true,
          config: { mode: 'new' },
          redacted: [{ path: ['apiKey'], reason: 'credential field' }],
        },
        {
          id: 'mcp-group',
          name: '@cordis/group',
          group: true,
          portable: true,
          config: [
            {
              id: 'child-1',
              name: '@scope/child',
              config: { mode: 'new' },
            },
          ],
          redacted: [{ path: [0, 'config', 'apiKey'], reason: 'credential field' }],
        },
      ],
      configs: [
        {
          id: 'cfg-plugin',
          name: '@scope/cfg-plugin',
          config: { mode: 'new' },
          redacted: [],
        },
      ],
      settings: [
        {
          ns: 'provider',
          user: { model: 'new' },
          redacted: [{ path: ['apiKey'], reason: 'credential field' }],
        },
      ],
    },
    skills: { skills: [] },
    workspaces: [],
  }
  try {
    const built = await buildPlan(ctx, homes, payload)
    const report = await runImport(ctx, homes, built, () => undefined)
    assert.equal(report.pending.inserts, 2)
    assert.equal(report.pending.configs, 1)
    assert.equal(report.pending.settings, 1)

    const rawPending = await readFile(pendingPath(homes), 'utf8')
    for (const secret of [
      'target-insert-apikey',
      'target-insert-token',
      'target-group-secret',
      'target-config-apikey',
      'target-config-token',
      'target-setting-apikey',
      'target-setting-token',
    ]) {
      assert.equal(rawPending.includes(secret), false, `pending.json must not contain ${secret}`)
    }

    // Retry once transient failures clear: target secrets must still be preserved when applied.
    failWrites = false
    const retried = await retryPending(ctx, homes, { resetAttempts: true })
    assert.equal(retried.total, 0)
    assert.equal(await readPending(homes), undefined)

    const patchText = await readFile(patchPath, 'utf8')
    assert.ok(patchText.includes('mode: new'))
    assert.ok(patchText.includes('target-insert-apikey'))
    assert.ok(patchText.includes('target-insert-token'))
    assert.ok(patchText.includes('target-group-secret'))
    assert.deepEqual(configEdits[0].next, {
      mode: 'new',
      apiKey: 'target-config-apikey',
      secretToken: 'target-config-token',
    })
    assert.deepEqual(settingsUpdates[0].section, {
      model: 'new',
      apiKey: 'target-setting-apikey',
      token: 'target-setting-token',
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('indexConfiguration never matches by name when three same-named plugin instances exist', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  const edited = []
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'configEditor') {
        return {
          configuration() {
            return [
              { entry: { options: { id: 'dup-1', name: '@scope/dup-plugin' } }, override: { n: 1 }, inherited: {} },
              { entry: { options: { id: 'dup-2', name: '@scope/dup-plugin' } }, override: { n: 2 }, inherited: {} },
              { entry: { options: { id: 'dup-3', name: '@scope/dup-plugin' } }, override: { n: 3 }, inherited: {} },
            ]
          },
          async edit(entry, change) {
            edited.push({ id: entry.options.id, next: change({}, {}) })
          },
        }
      }
      return undefined
    },
  }
  const built = {
    actions: {
      installs: [],
      enableBundles: [],
      disableBundles: [],
      inserts: [],
      enableRows: [],
      disableRows: [],
      configs: [
        { id: null, name: '@scope/dup-plugin', config: { n: 99 }, redacted: [] },
        { id: 'dup-2', name: '@scope/dup-plugin', config: { n: 20 }, redacted: [] },
      ],
      settings: [],
      skills: [],
      pending: { inserts: [], configs: [], settings: [], rows: [] },
    },
    display: { manual: [], conflicts: [], warnings: [], source: { profile: 'desktop' } },
    input: { source: { exportedAt: '2026-10-20T10:00:00.000Z' } },
  }
  try {
    const report = await runImport(ctx, homes, built, () => undefined)
    // Only the entry matched by explicit id ('dup-2') should be edited; the ambiguous name-only entry stays pending.
    assert.deepEqual(edited, [{ id: 'dup-2', next: { n: 20 } }])
    assert.equal(report.configsApplied.length, 1)
    assert.equal(report.pending.configs, 1)

    // Retrying pending must still refuse to overwrite dup-3.
    const retried = await retryPending(ctx, homes, { resetAttempts: true })
    assert.equal(retried.applied, 0)
    assert.equal(retried.total, 1)
    assert.equal(edited.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('retryPending preserves inserts when profileContext is unavailable and does not requeue applied rows on partial conflict', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  const patchPath = join(profileDir, 'cordis.patch.yml')
  await writeFile(
    patchPath,
    '- insert:\n    - id: conflict-row\n      name: "@scope/original"\n      config: {}\n',
  )
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  await writePending(homes, {
    inserts: [
      { id: 'conflict-row', name: '@scope/different', config: { a: 1 }, portable: true },
      { id: 'good-row', name: '@scope/good', config: { b: 2 }, portable: true },
    ],
    configs: [],
    settings: [],
    rows: [],
    attempts: 0,
  })
  try {
    // (a) When profileContext is unavailable, pending inserts must not be dropped.
    const noProfileCtx = { get: () => undefined }
    const first = await retryPending(noProfileCtx, homes, { resetAttempts: true })
    assert.equal(first.applied, 0)
    assert.equal(first.failed, 0)
    assert.equal(first.total, 2)
    const afterMissingProfile = await readPending(homes)
    assert.equal(afterMissingProfile.inserts.length, 2)

    // (b) When profileContext is available with a partial conflict, good-row is applied,
    // applied/failed counts are accurate, and good-row is NOT re-queued.
    const profileCtx = {
      get(name) {
        if (name === 'profileContext') return { dir: profileDir, patchPath }
        return undefined
      },
    }
    const second = await retryPending(profileCtx, homes, { resetAttempts: true })
    assert.equal(second.applied, 1)
    assert.equal(second.failed, 1)
    assert.equal(second.total, 0)
    assert.equal(await readPending(homes), undefined)
    const patchText = await readFile(patchPath, 'utf8')
    assert.ok(patchText.includes('good-row'))
    assert.ok(patchText.includes('@scope/original'))
    assert.equal(patchText.includes('@scope/different'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runImport and retryPending queue items when configEditor.configuration or settings.describe throws', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }

  let throwConfig = true
  let throwSettings = true
  let configCalls = 0
  const appliedConfigs = []
  const appliedSettings = []

  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'configEditor') {
        return {
          configuration() {
            configCalls += 1
            if (throwConfig) throw new Error('hmr reload in progress')
            return [
              { entry: { options: { id: 'cfg-1', name: '@scope/cfg-1' } }, override: {}, inherited: {} },
              { entry: { options: { id: 'cfg-2', name: '@scope/cfg-2' } }, override: {}, inherited: {} },
            ]
          },
          async edit(entry, change) {
            appliedConfigs.push({ id: entry.options.id, next: change({}, {}) })
          },
        }
      }
      if (name === 'settings') {
        return {
          describe() {
            if (throwSettings) throw new Error('settings service reloading')
            return [{ ns: 'locale', user: { preference: 'en' }, revision: 1 }]
          },
          async update(ns, section, revision) {
            appliedSettings.push({ ns, section, revision })
          },
        }
      }
      return undefined
    },
  }

  const built = {
    actions: {
      installs: [],
      enableBundles: [],
      disableBundles: [],
      inserts: [],
      enableRows: [],
      disableRows: [],
      configs: [
        { id: 'cfg-1', name: '@scope/cfg-1', config: { a: 1 }, redacted: [] },
        { id: 'cfg-2', name: '@scope/cfg-2', config: { b: 2 }, redacted: [] },
      ],
      settings: [{ ns: 'locale', user: { preference: 'zh' }, redacted: [] }],
      skills: [],
      pending: { inserts: [], configs: [], settings: [], rows: [] },
    },
    display: { manual: [], conflicts: [], warnings: [], source: { profile: 'desktop' } },
    input: { source: { exportedAt: '2026-10-20T10:00:00.000Z' } },
  }

  try {
    // Both configuration() and describe() throw: runImport must not crash and must persist pending.json.
    const report = await runImport(ctx, homes, built, () => undefined)
    assert.equal(report.pending.configs, 2)
    assert.equal(report.pending.settings, 1)
    assert.equal(report.restartRequired, true)
    assert.ok(report.warnings.some((w) => w.includes('Cannot read current configuration')))
    const saved = await readPending(homes)
    assert.equal(saved.configs.length, 2)
    assert.equal(saved.settings.length, 1)

    // retryPending while configEditor.configuration() still throws, but settings recovers:
    // settings must still be applied and configs must remain queued.
    throwSettings = false
    const partialRetry = await retryPending(ctx, homes, { resetAttempts: true })
    assert.equal(partialRetry.applied, 1)
    assert.equal(partialRetry.failed, 0)
    assert.equal(partialRetry.total, 2)
    assert.equal(appliedSettings.length, 1)

    // Once configEditor recovers, retryPending drains remaining configs.
    throwConfig = false
    const finalRetry = await retryPending(ctx, homes, { resetAttempts: true })
    assert.equal(finalRetry.applied, 2)
    assert.equal(finalRetry.failed, 0)
    assert.equal(finalRetry.total, 0)
    assert.equal(await readPending(homes), undefined)
    assert.equal(appliedConfigs.length, 2)
    assert.ok(configCalls > 0)

    // Also verify runImport recovers when re-indexing throws after a transient configEditor.edit error.
    let editAttempts = 0
    let readCount = 0
    const reloadCtx = {
      get(name) {
        if (name === 'profileContext') {
          return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
        }
        if (name === 'configEditor') {
          return {
            configuration() {
              readCount += 1
              if (readCount === 1) {
                return [
                  { entry: { options: { id: 'cfg-1', name: '@scope/cfg-1' } }, override: {}, inherited: {} },
                  { entry: { options: { id: 'cfg-2', name: '@scope/cfg-2' } }, override: {}, inherited: {} },
                ]
              }
              throw new Error('disposed during reload')
            },
            async edit() {
              editAttempts += 1
              throw new Error('changed during reload')
            },
          }
        }
        if (name === 'settings') {
          return {
            describe() {
              return [{ ns: 'locale', user: { preference: 'en' }, revision: 1 }]
            },
            async update() {},
          }
        }
        return undefined
      },
    }
    const reloadReport = await runImport(reloadCtx, homes, built, () => undefined)
    assert.equal(editAttempts, 1)
    assert.equal(reloadReport.pending.configs, 2)
    assert.equal(reloadReport.settingsApplied.length, 1)
    assert.ok(reloadReport.warnings.some((w) => w.includes('Cannot refresh configuration during reload')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runImport merges existing pending.json instead of overwriting or clearing it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  const appliedConfigs = []
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'configEditor') {
        return {
          configuration() {
            return [
              { entry: { options: { id: 'live-cfg', name: '@scope/live-cfg' } }, override: { v: 1 }, inherited: {} },
            ]
          },
          async edit(entry, change) {
            appliedConfigs.push({ id: entry.options.id, next: change({}, {}) })
          },
        }
      }
      if (name === 'settings') {
        return {
          describe() {
            return [{ ns: 'locale', user: { preference: 'en' }, revision: 1 }]
          },
          async update() {},
        }
      }
      return undefined
    },
  }

  try {
    // Seed an existing pending.json from a previous import waiting for restart.
    await writePending(homes, {
      inserts: [],
      configs: [
        { id: 'old-pending-cfg', name: '@scope/old-pending', config: { keep: true }, redacted: [] },
        { id: 'live-cfg', name: '@scope/live-cfg', config: { v: 0 }, redacted: [] },
      ],
      settings: [{ ns: 'old-pending-ns', user: { x: 1 }, redacted: [] }],
      rows: [{ patchId: null, moduleName: '@scope/old-pending-row', enabled: false }],
      attempts: 1,
    })

    // Case 1: New import has NO pending items of its own, and updates live-cfg to { v: 2 }.
    // Pre-existing waiting items must NOT be cleared, and stale live-cfg must NOT revert { v: 2 }.
    const emptyPendingBuilt = {
      actions: {
        installs: [],
        enableBundles: [],
        disableBundles: [],
        inserts: [],
        enableRows: [],
        disableRows: [],
        configs: [{ id: 'live-cfg', name: '@scope/live-cfg', config: { v: 2 }, redacted: [] }],
        settings: [],
        skills: [],
        pending: { inserts: [], configs: [], settings: [], rows: [] },
      },
      display: { manual: [], conflicts: [], warnings: [], source: { profile: 'desktop' } },
      input: { source: { exportedAt: '2026-10-20T10:00:00.000Z' } },
    }

    const report1 = await runImport(ctx, homes, emptyPendingBuilt, () => undefined)
    assert.deepEqual(appliedConfigs, [{ id: 'live-cfg', next: { v: 2 } }])
    assert.equal(report1.pending.configs, 1)
    assert.equal(report1.pending.settings, 1)
    assert.equal(report1.pending.rows, 1)
    assert.equal(report1.restartRequired, true)
    const after1 = await readPending(homes)
    assert.deepEqual(
      after1.configs.map((c) => c.id),
      ['old-pending-cfg'],
    )
    assert.deepEqual(
      after1.settings.map((s) => s.ns),
      ['old-pending-ns'],
    )
    assert.deepEqual(
      after1.rows.map((r) => r.moduleName),
      ['@scope/old-pending-row'],
    )

    // Case 2: Second import adds a new pending config and updates old-pending-cfg.
    // Both old and new pending items must be preserved, with newer value winning on duplicate key.
    const mergingBuilt = {
      actions: {
        installs: [],
        enableBundles: [],
        disableBundles: [],
        inserts: [],
        enableRows: [],
        disableRows: [],
        configs: [],
        settings: [],
        skills: [],
        pending: {
          inserts: [],
          configs: [
            { id: 'old-pending-cfg', name: '@scope/old-pending', config: { keep: 'updated' }, redacted: [] },
            { id: 'new-pending-cfg', name: '@scope/new-pending', config: { fresh: true }, redacted: [] },
          ],
          settings: [],
          rows: [],
        },
      },
      display: { manual: [], conflicts: [], warnings: [], source: { profile: 'desktop' } },
      input: { source: { exportedAt: '2026-10-20T10:00:00.000Z' } },
    }

    const report2 = await runImport(ctx, homes, mergingBuilt, () => undefined)
    assert.equal(report2.pending.configs, 2)
    assert.equal(report2.pending.settings, 1)
    assert.equal(report2.pending.rows, 1)
    const after2 = await readPending(homes)
    assert.deepEqual(
      after2.configs.find((c) => c.id === 'old-pending-cfg').config,
      { keep: 'updated' },
    )
    assert.deepEqual(
      after2.configs.find((c) => c.id === 'new-pending-cfg').config,
      { fresh: true },
    )
    assert.equal(after2.settings.length, 1)
    assert.equal(after2.rows.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runImport excludes failed installs from report.installed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'pluginManager') {
        return {
          async installBundle(spec) {
            if (spec.startsWith('bad-pkg')) {
              return {
                application: 'failed',
                error: { code: 'install-error', diagnostic: 'network timeout' },
              }
            }
            return { application: 'applied', changed: true, version: '1.0.0' }
          },
        }
      }
      return undefined
    },
  }
  const built = {
    actions: {
      installs: [
        { name: 'bad-pkg', spec: 'bad-pkg@1.0.0', version: '1.0.0', enabled: true },
        { name: 'good-pkg', spec: 'good-pkg@1.0.0', version: '1.0.0', enabled: true },
      ],
      enableBundles: [],
      disableBundles: [],
      inserts: [],
      enableRows: [],
      disableRows: [],
      configs: [],
      settings: [],
      skills: [],
      pending: { inserts: [], configs: [], settings: [], rows: [] },
    },
    display: { manual: [], conflicts: [], warnings: [], source: { profile: 'desktop' } },
    input: { source: { exportedAt: '2026-10-20T10:00:00.000Z' } },
  }
  try {
    const report = await runImport(ctx, homes, built, () => undefined)
    assert.deepEqual(
      report.installed.map((item) => item.name),
      ['good-pkg'],
    )
    assert.deepEqual(report.failedInstalls, [
      { name: 'bad-pkg', error: 'install-error', diagnostic: 'network timeout' },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('retryPending returns structured details and runImport merges initial retry results into report', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }

  let configCalls = 0
  let settingsCalls = 0
  let rowCalls = 0
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'pluginManager') {
        return {
          async setPluginEnabled() {
            rowCalls += 1
            if (rowCalls === 1) throw new Error('plugin not-active')
            return { application: 'restart-required', changed: true }
          },
        }
      }
      if (name === 'configEditor') {
        return {
          configuration() {
            configCalls += 1
            if (configCalls === 1) return []
            return [
              { entry: { options: { id: 'retry-ok-cfg', name: '@scope/retry-ok' } }, override: {}, inherited: {} },
              { entry: { options: { id: 'retry-bad-cfg', name: '@scope/retry-bad' } }, override: {}, inherited: {} },
            ]
          },
          async edit(entry) {
            if (entry.options.id === 'retry-bad-cfg') {
              throw new Error('schema validation failed')
            }
          },
        }
      }
      if (name === 'settings') {
        return {
          describe() {
            settingsCalls += 1
            if (settingsCalls === 1) return []
            return [
              { ns: 'retry-ns-ok', user: {}, revision: 1 },
              { ns: 'retry-ns-bad', user: {}, revision: 1 },
            ]
          },
          async update(ns) {
            if (ns === 'retry-ns-bad') throw new Error('invalid setting value')
          },
        }
      }
      return undefined
    },
  }

  const built = {
    actions: {
      installs: [],
      enableBundles: [],
      disableBundles: [],
      inserts: [],
      enableRows: [{ patchId: 'retry-row', moduleName: '@scope/retry-row', enabled: true }],
      disableRows: [],
      configs: [
        { id: 'retry-ok-cfg', name: '@scope/retry-ok', config: { a: 1 }, redacted: [] },
        { id: 'retry-bad-cfg', name: '@scope/retry-bad', config: { b: 2 }, redacted: [] },
      ],
      settings: [
        { ns: 'retry-ns-ok', user: { x: 1 }, redacted: [] },
        { ns: 'retry-ns-bad', user: { y: 2 }, redacted: [] },
      ],
      skills: [],
      pending: { inserts: [], configs: [], settings: [], rows: [] },
    },
    display: { manual: [], conflicts: [], warnings: [], source: { profile: 'desktop' } },
    input: { source: { exportedAt: '2026-10-20T10:00:00.000Z' } },
  }

  try {
    const report = await runImport(ctx, homes, built, () => undefined)
    assert.equal(report.pending.total, 0)
    assert.equal(report.restartRequired, true)
    assert.deepEqual(report.rowChanges, [
      { patchId: 'retry-row', moduleName: '@scope/retry-row', enabled: true, outcome: 'restart-required' },
    ])
    assert.deepEqual(report.configsApplied, [
      { id: 'retry-ok-cfg', name: '@scope/retry-ok', changed: true },
    ])
    assert.deepEqual(report.configsFailed, [
      { id: 'retry-bad-cfg', name: '@scope/retry-bad', error: 'schema validation failed' },
    ])
    assert.deepEqual(report.settingsApplied, [{ ns: 'retry-ns-ok', changed: true }])
    assert.deepEqual(report.settingsFailed, [{ ns: 'retry-ns-bad', error: 'invalid setting value' }])

    // Direct retryPending call also returns structured details and restartRequired.
    await writePending(homes, {
      inserts: [],
      configs: [{ id: 'retry-ok-cfg', name: '@scope/retry-ok', config: { a: 3 }, redacted: [] }],
      settings: [],
      rows: [],
      attempts: 0,
    })
    const direct = await retryPending(ctx, homes)
    assert.equal(direct.applied, 1)
    assert.equal(direct.failed, 0)
    assert.equal(direct.restartRequired, false)
    assert.deepEqual(direct.details.configsApplied, [
      { id: 'retry-ok-cfg', name: '@scope/retry-ok', changed: true },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('retryPending resets attempts to 0 when applied > 0 so partial progress avoids suspension', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }
  let liveCount = 1
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'configEditor') {
        return {
          configuration() {
            const entries = []
            for (let i = 1; i <= liveCount; i += 1) {
              entries.push({
                entry: { options: { id: `cfg-${i}`, name: `@scope/cfg-${i}` } },
                override: {},
                inherited: {},
              })
            }
            return entries
          },
          async edit() {},
        }
      }
      return undefined
    },
  }
  try {
    await writePending(homes, {
      inserts: [],
      configs: [
        { id: 'cfg-1', name: '@scope/cfg-1', config: { n: 1 }, redacted: [] },
        { id: 'cfg-2', name: '@scope/cfg-2', config: { n: 2 }, redacted: [] },
      ],
      settings: [],
      rows: [],
      attempts: 7,
    })

    // Attempt 8 succeeds on cfg-1 (applied: 1), so attempts resets to 0 instead of 8.
    const partial = await retryPending(ctx, homes)
    assert.equal(partial.applied, 1)
    assert.equal(partial.total, 1)
    assert.equal(partial.pending.attempts, 0)

    // With no progress, attempts increments from 0 to 1.
    const idle = await retryPending(ctx, homes)
    assert.equal(idle.applied, 0)
    assert.equal(idle.pending.attempts, 1)

    // Once cfg-2 becomes live, it applies cleanly and clears pending.
    liveCount = 2
    const done = await retryPending(ctx, homes)
    assert.equal(done.applied, 1)
    assert.equal(done.total, 0)
    assert.equal(await readPending(homes), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runImport polls readiness until pending entry becomes live without waiting full timeout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }

  let installedAt = 0
  const edited = []
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'pluginManager') {
        return {
          async installBundle() {
            installedAt = Date.now()
            return { application: 'applied', changed: true, version: '1.0.0' }
          },
        }
      }
      if (name === 'configEditor') {
        return {
          configuration() {
            // Entry becomes live ~150ms after installBundle completes.
            if (installedAt > 0 && Date.now() - installedAt >= 120) {
              return [
                { entry: { options: { id: 'delayed-cfg', name: '@scope/delayed' } }, override: {}, inherited: {} },
              ]
            }
            return []
          },
          async edit(entry, change) {
            edited.push({ id: entry.options.id, next: change({}, {}) })
          },
        }
      }
      return undefined
    },
  }

  const built = {
    actions: {
      installs: [{ name: '@scope/delayed', spec: '@scope/delayed@1.0.0', version: '1.0.0', enabled: true }],
      enableBundles: [],
      disableBundles: [],
      inserts: [],
      enableRows: [],
      disableRows: [],
      configs: [],
      settings: [],
      skills: [],
      pending: {
        inserts: [],
        configs: [{ id: 'delayed-cfg', name: '@scope/delayed', config: { ready: true }, redacted: [] }],
        settings: [],
        rows: [],
      },
    },
    display: { manual: [], conflicts: [], warnings: [], source: { profile: 'desktop' } },
    input: { source: { exportedAt: '2026-10-20T10:00:00.000Z' } },
  }

  try {
    const start = Date.now()
    const report = await runImport(ctx, homes, built, () => undefined)
    const elapsed = Date.now() - start
    assert.equal(report.pending.total, 0)
    assert.deepEqual(edited, [{ id: 'delayed-cfg', next: { ready: true } }])
    assert.deepEqual(report.configsApplied, [{ id: 'delayed-cfg', name: '@scope/delayed', changed: true }])
    assert.ok(elapsed < 800, `expected early readiness exit, took ${elapsed}ms`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runImport and retryPending pass entryId to setPluginEnabled when entryId differs from patchId', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }

  let live = false
  const toggled = []
  const livePlugins = [
    { entryId: 'entry-imm-1', patchId: 'patch-imm-1', moduleName: '@scope/immediate', enabled: true },
    { entryId: 'entry-pend-by-patch', patchId: 'patch-pend-1', moduleName: '@scope/pending-by-patch', enabled: false },
    { entryId: 'entry-pend-by-mod', patchId: 'patch-pend-2', moduleName: '@scope/pending-by-mod', enabled: true },
    { patchId: 'patch-legacy-02x', moduleName: '@scope/legacy-02x', enabled: false },
  ]
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'pluginManager') {
        return {
          async listPlugins() {
            if (!live) return [livePlugins[0]]
            return livePlugins
          },
          async setPluginEnabled(id, enabled) {
            const currentList = live ? livePlugins : [livePlugins[0]]
            const found = currentList.find((item) => (item.entryId ?? item.patchId) === id)
            if (!found) {
              return { application: 'failed', error: { code: 'not-found', diagnostic: null } }
            }
            toggled.push({ id, enabled })
            return { application: 'applied', changed: true }
          },
        }
      }
      return undefined
    },
  }

  const built = {
    actions: {
      installs: [],
      enableBundles: [],
      disableBundles: [],
      inserts: [],
      enableRows: [],
      disableRows: [
        {
          entryId: 'entry-imm-1',
          patchId: 'patch-imm-1',
          moduleName: '@scope/immediate',
          enabled: false,
        },
      ],
      configs: [],
      settings: [],
      skills: [],
      pending: {
        inserts: [],
        configs: [],
        settings: [],
        rows: [
          { patchId: 'patch-pend-1', moduleName: '@scope/pending-by-patch', enabled: true },
          { patchId: null, moduleName: '@scope/pending-by-mod', enabled: false },
          { patchId: 'patch-legacy-02x', moduleName: '@scope/legacy-02x', enabled: true },
        ],
      },
    },
    display: { manual: [], conflicts: [], warnings: [], source: { profile: 'desktop' } },
    input: { source: { exportedAt: '2026-10-20T10:00:00.000Z' } },
  }

  try {
    // Immediate toggle uses entryId; pending rows stay queued until plugins are live.
    const report = await runImport(ctx, homes, built, () => undefined)
    assert.deepEqual(toggled, [{ id: 'entry-imm-1', enabled: false }])
    assert.equal(report.rowChanges.length, 1)
    assert.equal(report.pending.rows, 3)

    // Once plugins are live, retryPending resolves live entryId (or patchId on DSH 0.2.x) for each row.
    live = true
    const retried = await retryPending(ctx, homes, { resetAttempts: true })
    assert.equal(retried.applied, 3)
    assert.equal(retried.failed, 0)
    assert.equal(retried.total, 0)
    assert.equal(await readPending(homes), undefined)
    assert.deepEqual(toggled, [
      { id: 'entry-imm-1', enabled: false },
      { id: 'entry-pend-by-patch', enabled: true },
      { id: 'entry-pend-by-mod', enabled: false },
      { id: 'patch-legacy-02x', enabled: true },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runImport adds actionable manual guidance when installBundle fails with incompatible-version', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-import-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const homes = { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }

  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'pluginManager') {
        return {
          async installBundle(spec) {
            if (spec.startsWith('legacy-plugin')) {
              return {
                application: 'failed',
                error: {
                  code: 'incompatible-version',
                  diagnostic: 'Plugin requires DSH ^0.2.0',
                },
              }
            }
            if (spec.startsWith('thrown-legacy')) {
              const err = new Error('Plugin requires DSH ^0.2.0')
              err.code = 'incompatible-version'
              throw err
            }
            return { application: 'applied', changed: true, version: '1.0.0' }
          },
        }
      }
      return undefined
    },
  }

  const built = {
    actions: {
      installs: [
        { name: 'legacy-plugin', spec: 'legacy-plugin@0.2.0', version: '0.2.0', enabled: true },
        { name: 'thrown-legacy', spec: 'thrown-legacy@0.2.0', version: '0.2.0', enabled: true },
        { name: 'ok-plugin', spec: 'ok-plugin@1.0.0', version: '1.0.0', enabled: true },
      ],
      enableBundles: [],
      disableBundles: [],
      inserts: [],
      enableRows: [],
      disableRows: [],
      configs: [],
      settings: [],
      skills: [],
      pending: { inserts: [], configs: [], settings: [], rows: [] },
    },
    display: { manual: [], conflicts: [], warnings: [], source: { profile: 'desktop' } },
    input: { source: { exportedAt: '2026-10-20T10:00:00.000Z' } },
  }

  try {
    const report = await runImport(ctx, homes, built, () => undefined)
    assert.deepEqual(
      report.installed.map((item) => item.name),
      ['ok-plugin'],
    )
    assert.deepEqual(report.failedInstalls, [
      { name: 'legacy-plugin', error: 'incompatible-version', diagnostic: 'Plugin requires DSH ^0.2.0' },
      { name: 'thrown-legacy', error: 'Plugin requires DSH ^0.2.0', diagnostic: null },
    ])
    assert.equal(report.manual.length, 2)
    assert.equal(report.manual[0].kind, 'install')
    assert.equal(report.manual[0].name, 'legacy-plugin')
    assert.ok(report.manual[0].detail.includes('dsh plugin allow-version'))
    assert.equal(report.manual[1].kind, 'install')
    assert.equal(report.manual[1].name, 'thrown-legacy')
    assert.ok(report.manual[1].detail.includes('dsh plugin allow-version'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
