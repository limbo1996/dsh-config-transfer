import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildPlan, validateSnapshot } from '../lib/plan.js'
import { MAX_SKILLS } from '../lib/constants.js'

function makePayload() {
  return {
    format: 'dsh-config-transfer',
    version: 1,
    exportedAt: '2026-10-20T10:00:00.000Z',
    source: { profile: 'desktop', platform: 'darwin' },
    profile: {
      name: 'desktop',
      bundleOrder: [],
      dependencies: {},
      bundles: [
        {
          name: 'dsh-cost-meter',
          version: '1.9.9',
          official: false,
          availability: 'profile',
          enabled: true,
          installed: false,
          installTarget: { spec: 'dsh-cost-meter', version: '1.9.9' },
        },
        {
          name: 'local-plugin',
          version: '0.1.0',
          official: false,
          availability: 'profile',
          enabled: true,
          installed: true,
          installTarget: { spec: 'link:/Users/me/local-plugin', version: '0.1.0' },
        },
      ],
      plugins: [
        {
          patchId: 'ui-theme',
          moduleName: '@deepseek-ai/dsh-client-ui-theme',
          enabled: false,
        },
      ],
      inserts: [
        {
          id: 'mcp-test',
          name: '@deepseek-ai/dsh-mcp-client',
          config: { command: 'zotero-mcp' },
          portable: true,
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
    },
    skills: {
      skills: [
        {
          root: 'dsh',
          name: 'my-skill',
          kind: 'file',
          files: [{ path: 'my-skill.md', encoding: 'utf8', content: '# hi' }],
          bytes: 4,
        },
      ],
    },
    workspaces: [{ title: 'w', path: '/tmp/w' }],
  }
}

function makeCtx(profileDir) {
  return {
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
            return [
              {
                patchId: 'ui-theme',
                moduleName: '@deepseek-ai/dsh-client-ui-theme',
                enabled: true,
                fiberPhase: 'active',
              },
            ]
          },
        }
      }
      if (name === 'configEditor') {
        return {
          configuration() {
            return [
              {
                entry: {
                  options: {
                    id: 'ui-theme',
                    name: '@deepseek-ai/dsh-client-ui-theme',
                  },
                },
                override: { preference: 'dark' },
                inherited: {},
              },
            ]
          },
        }
      }
      if (name === 'settings') {
        return {
          describe() {
            return [{ ns: 'locale', user: { preference: 'en' }, revision: 1 }]
          },
        }
      }
      return undefined
    },
  }
}

test('buildPlan reports installs, manual steps, inserts, configs, settings, rows, and skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  const dshHome = join(root, 'dsh')
  const agentsHome = join(root, 'agents')
  await mkdir(profileDir, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  await mkdir(agentsHome, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  await writeFile(join(profileDir, 'package.json'), '{"name":"dsh-profile-desktop"}')
  try {
    const built = await buildPlan(makeCtx(profileDir), { dshHome, agentsHome }, makePayload())
    assert.equal(built.display.summary.bundlesToInstall, 1)
    assert.equal(built.display.summary.manual, 1)
    assert.equal(built.display.summary.inserts, 1)
    assert.equal(built.display.summary.configs, 1)
    assert.equal(built.display.summary.settings, 1)
    assert.equal(built.display.summary.rowsToChange, 1)
    assert.equal(built.display.summary.skills, 1)
    assert.equal(built.actions.installs[0].spec, 'dsh-cost-meter@1.9.9')
    assert.equal(built.actions.disableRows[0].patchId, 'ui-theme')
    assert.equal(built.actions.configs[0].config.preference, 'light')
    assert.ok(built.display.warnings.some((warning) => warning.includes('Workspace')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('buildPlan rejects unknown formats and versions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  try {
    const ctx = makeCtx(root)
    await assert.rejects(() => buildPlan(ctx, { dshHome: root, agentsHome: root }, { format: 'other' }), /Unsupported file format/)
    await assert.rejects(
      () => buildPlan(ctx, { dshHome: root, agentsHome: root }, { format: 'dsh-config-transfer', version: 99 }),
      /Unsupported file version/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('conditional enablement is not replaced by a boolean toggle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(
    join(profileDir, 'cordis.patch.yml'),
    '- id: ui-theme\n  name: "@deepseek-ai/dsh-client-ui-theme"\n  disabled: !!js true\n',
  )
  const payload = makePayload()
  payload.profile.inserts = []
  payload.profile.configs = []
  payload.profile.settings = []
  payload.profile.bundles = []
  payload.profile.plugins = [
    {
      patchId: 'ui-theme',
      moduleName: '@deepseek-ai/dsh-client-ui-theme',
      enabled: false,
    },
  ]
  payload.profile.disabled = [{ id: 'ui-theme', name: '@deepseek-ai/dsh-client-ui-theme', disabled: { __jsExpr: 'true' } }]
  payload.skills = { skills: [] }
  payload.workspaces = []
  try {
    const built = await buildPlan(makeCtx(profileDir), {
      dshHome: join(root, 'dsh'),
      agentsHome: join(root, 'agents'),
    }, payload)
    assert.equal(built.display.summary.rowsToChange, 0)
    assert.ok(built.display.warnings.some((warning) => warning.includes('conditional enablement')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an installation-provided bundle is toggled, not reinstalled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const base = makeCtx(profileDir)
  const ctx = {
    get(name) {
      if (name !== 'pluginManager') return base.get(name)
      return {
        async listBundles() {
          return [
            {
              name: '@deepseek-ai/dsh-experimental-auto-review',
              version: '0.2.1-rc.2',
              official: true,
              availability: 'installation',
              enabled: false,
              installed: false,
              optional: true,
              removable: false,
              rows: [{ rowId: 'auto-review', moduleName: '@deepseek-ai/dsh-experimental-auto-review' }],
            },
          ]
        },
        async listPlugins() {
          return base.get('pluginManager').listPlugins()
        },
      }
    },
  }
  const payload = makePayload()
  payload.profile.bundles = [
    {
      name: '@deepseek-ai/dsh-experimental-auto-review',
      version: '0.2.1-rc.2',
      official: true,
      availability: 'installation',
      enabled: true,
      installed: false,
    },
  ]
  payload.profile.plugins = []
  payload.profile.inserts = []
  payload.profile.configs = []
  payload.profile.settings = []
  payload.skills = { skills: [] }
  payload.workspaces = []
  try {
    const built = await buildPlan(ctx, { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }, payload)
    assert.equal(built.display.summary.bundlesToInstall, 0)
    assert.equal(built.display.summary.bundlesToEnable, 1)
    assert.equal(built.display.summary.builtinBundles, 1)
    assert.deepEqual(built.display.builtinBundles, ['@deepseek-ai/dsh-experimental-auto-review'])
    assert.equal(built.display.warnings.some((warning) => warning.includes('not present')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the sync plugin itself is never installed, toggled, or edited', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const payload = makePayload()
  payload.profile.bundles = [
    { name: 'dsh-config-transfer', version: '1.0.0', official: false, availability: 'profile', enabled: true, installed: true },
  ]
  payload.profile.plugins = [
    { patchId: 'dsh-config-transfer', moduleName: 'dsh-config-transfer', enabled: false },
  ]
  payload.profile.dependencies = { 'dsh-config-transfer': 'link:/Users/me/dsh-config-transfer' }
  payload.profile.inserts = []
  payload.profile.configs = []
  payload.profile.settings = []
  payload.skills = { skills: [] }
  payload.workspaces = []
  try {
    const built = await buildPlan(makeCtx(profileDir), {
      dshHome: join(root, 'dsh'),
      agentsHome: join(root, 'agents'),
    }, payload)
    assert.equal(built.display.summary.bundlesToInstall, 0)
    assert.equal(built.display.summary.bundlesToEnable, 0)
    assert.equal(built.display.summary.rowsToChange, 0)
    assert.equal(built.display.summary.manual, 0)
    assert.ok(built.display.warnings.some((warning) => warning.includes('dsh-config-transfer plugin itself')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('disabled optional on-demand bundles are not installed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const payload = makePayload()
  payload.profile.plugins = []
  payload.profile.inserts = []
  payload.profile.configs = []
  payload.profile.settings = []
  payload.skills = { skills: [] }
  payload.workspaces = []
  payload.profile.bundles = [
    {
      name: '@deepseek-ai/dsh-subagent-claude-code',
      version: null,
      official: true,
      availability: 'missing',
      enabled: false,
      installed: false,
      installTarget: {
        spec: '@deepseek-ai/dsh-subagent-claude-code@0.2.1-rc.2',
        version: '0.2.1-rc.2',
      },
    },
    {
      name: '@deepseek-ai/dsh-subagent-codex',
      version: null,
      official: true,
      availability: 'missing',
      enabled: false,
      installed: false,
      installTarget: {
        spec: '@deepseek-ai/dsh-subagent-codex@0.2.1-rc.2',
        version: '0.2.1-rc.2',
      },
    },
  ]
  try {
    const built = await buildPlan(makeCtx(profileDir), {
      dshHome: join(root, 'dsh'),
      agentsHome: join(root, 'agents'),
    }, payload)
    assert.equal(built.display.summary.bundlesToInstall, 0)
    assert.equal(built.display.summary.manual, 0)
    assert.equal(built.display.warnings.some((warning) => warning.includes('not present')), false)

    payload.profile.bundles[0].enabled = true
    const enabled = await buildPlan(makeCtx(profileDir), {
      dshHome: join(root, 'dsh'),
      agentsHome: join(root, 'agents'),
    }, payload)
    assert.equal(enabled.display.summary.bundlesToInstall, 1)
    assert.equal(enabled.display.installs[0].name, '@deepseek-ai/dsh-subagent-claude-code')
    assert.equal(enabled.display.warnings.some((warning) => warning.includes('not present')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('local items already present on this machine are not manual steps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(
    join(profileDir, 'cordis.patch.yml'),
    '- insert:\n    - id: local-insert\n      name: ./local.mjs\n      config: {}\n',
  )
  const base = makeCtx(profileDir)
  const ctx = {
    get(name) {
      if (name !== 'pluginManager') return base.get(name)
      return {
        async listBundles() {
          return [
            {
              name: 'local-dep',
              version: '1.0.0',
              official: false,
              availability: 'profile',
              enabled: true,
              installed: true,
              installTarget: { spec: 'link:/tmp/local-dep', version: '1.0.0' },
              rows: [],
            },
          ]
        },
        async listPlugins() {
          return []
        },
      }
    },
  }
  const payload = makePayload()
  payload.profile.bundles = []
  payload.profile.plugins = []
  payload.profile.configs = []
  payload.profile.settings = []
  payload.profile.dependencies = { 'local-dep': 'link:/tmp/local-dep' }
  payload.profile.inserts = [
    { id: 'local-insert', name: './local.mjs', config: {}, portable: false },
  ]
  payload.skills = { skills: [] }
  payload.workspaces = []
  try {
    const built = await buildPlan(ctx, { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }, payload)
    assert.equal(built.display.summary.bundlesToInstall, 0)
    assert.equal(built.display.summary.inserts, 0)
    assert.equal(built.display.summary.manual, 0)
    assert.equal(built.display.conflicts.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an existing skill is skipped, not reported as a conflict', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  const dshHome = join(root, 'dsh')
  await mkdir(profileDir, { recursive: true })
  await mkdir(join(dshHome, 'skills'), { recursive: true })
  await writeFile(join(dshHome, 'skills', 'my-skill.md'), '# existing\n')
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const payload = makePayload()
  payload.profile.bundles = []
  payload.profile.plugins = []
  payload.profile.inserts = []
  payload.profile.configs = []
  payload.profile.settings = []
  payload.workspaces = []
  try {
    const built = await buildPlan(makeCtx(profileDir), {
      dshHome,
      agentsHome: join(root, 'agents'),
    }, payload)
    assert.equal(built.display.summary.skills, 0)
    assert.equal(built.display.summary.skillsSkipped, 1)
    assert.equal(built.display.summary.conflicts, 0)
    assert.equal(built.display.skipped[0].kind, 'skill')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('installed third-party bundles with null installTarget fall back to source or name@version', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const payload = makePayload()
  payload.profile.plugins = []
  payload.profile.inserts = []
  payload.profile.configs = []
  payload.profile.settings = []
  payload.skills = { skills: [] }
  payload.workspaces = []
  payload.profile.dependencies = {
    'local-dep-only': 'link:/Users/me/local-dep-only',
  }
  payload.profile.bundles = [
    {
      name: 'dsh-mnemon',
      version: '0.5.34',
      official: false,
      availability: 'profile',
      enabled: true,
      installed: true,
      source: 'dsh-mnemon@^0.5.34',
      installTarget: null,
    },
    {
      name: 'dsh-purge-community',
      version: '1.0.0',
      official: false,
      availability: 'profile',
      enabled: true,
      installed: true,
      source: 'https://example.com/dsh-purge-community-1.0.0.tgz',
      installTarget: null,
    },
    {
      name: 'dsh-no-source',
      version: '2.1.0',
      official: false,
      availability: 'profile',
      enabled: true,
      installed: true,
      source: null,
      installTarget: null,
    },
    {
      name: 'local-source-plugin',
      version: '0.1.0',
      official: false,
      availability: 'profile',
      enabled: true,
      installed: true,
      source: 'link:/Users/me/local-source-plugin',
      installTarget: null,
    },
    {
      name: 'local-dep-only',
      version: '0.2.0',
      official: false,
      availability: 'profile',
      enabled: true,
      installed: true,
      source: null,
      installTarget: null,
    },
  ]
  try {
    const built = await buildPlan(makeCtx(profileDir), {
      dshHome: join(root, 'dsh'),
      agentsHome: join(root, 'agents'),
    }, payload)
    assert.deepEqual(
      built.actions.installs.map((item) => [item.name, item.spec]),
      [
        ['dsh-mnemon', 'dsh-mnemon@^0.5.34'],
        ['dsh-purge-community', 'https://example.com/dsh-purge-community-1.0.0.tgz'],
        ['dsh-no-source', 'dsh-no-source@2.1.0'],
      ],
    )
    const manualInstalls = built.display.manual.filter((item) => item.kind === 'install')
    assert.deepEqual(
      manualInstalls.map((item) => item.name),
      ['local-source-plugin', 'local-dep-only'],
    )
    assert.ok(manualInstalls[0].detail.includes('link:/Users/me/local-source-plugin'))
    assert.ok(manualInstalls[1].detail.includes('link:/Users/me/local-dep-only'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('updating an existing group:true insert row preserves array config and nested secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(
    join(profileDir, 'cordis.patch.yml'),
    [
      '- insert:',
      '    - id: mcp-group',
      '      name: "@cordis/group"',
      '      group: true',
      '      config:',
      '        - id: child-a',
      '          name: "@scope/child-a"',
      '          config:',
      '            mode: old',
      '            apiKey: target-secret-a',
      '        - id: child-b',
      '          name: "@scope/child-b"',
      '          config:',
      '            url: "https://user:pass@example.com/api"',
      '            token: target-token-b',
      '',
    ].join('\n'),
  )
  const payload = makePayload()
  payload.profile.bundles = []
  payload.profile.plugins = []
  payload.profile.configs = []
  payload.profile.settings = []
  payload.skills = { skills: [] }
  payload.workspaces = []
  payload.profile.inserts = [
    {
      id: 'mcp-group',
      name: '@cordis/group',
      group: true,
      portable: true,
      config: [
        {
          id: 'child-a',
          name: '@scope/child-a',
          config: { mode: 'new' },
        },
        {
          id: 'child-b',
          name: '@scope/child-b',
          config: { url: 'https://example.com/api' },
        },
      ],
      redacted: [
        { path: [0, 'config', 'apiKey'], reason: 'credential field' },
        { path: [1, 'config', 'url'], reason: 'url credential' },
      ],
    },
  ]
  try {
    const built = await buildPlan(makeCtx(profileDir), {
      dshHome: join(root, 'dsh'),
      agentsHome: join(root, 'agents'),
    }, payload)
    assert.equal(built.display.summary.inserts, 1)
    assert.equal(built.display.conflicts.length, 0)
    const updated = built.actions.inserts[0]
    assert.equal(updated.group, true)
    assert.ok(Array.isArray(updated.config), 'group config must remain an array')
    assert.equal(updated.config.length, 2)
    assert.deepEqual(updated.config[0], {
      id: 'child-a',
      name: '@scope/child-a',
      config: { mode: 'new', apiKey: 'target-secret-a' },
    })
    assert.deepEqual(updated.config[1], {
      id: 'child-b',
      name: '@scope/child-b',
      config: { url: 'https://user:pass@example.com/api', token: 'target-token-b' },
    })

    // Re-importing an unchanged group row (after secret restoration) emits no insert update.
    payload.profile.inserts[0].config[0].config.mode = 'old'
    const unchanged = await buildPlan(makeCtx(profileDir), {
      dshHome: join(root, 'dsh'),
      agentsHome: join(root, 'agents'),
    }, payload)
    assert.equal(unchanged.display.summary.inserts, 0)
    assert.equal(unchanged.display.conflicts.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('buildPlan ignores null and non-object entries in malformed snapshots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const payload = makePayload()
  payload.profile.bundles = [null, 42, 'bad', [], ...payload.profile.bundles]
  payload.profile.plugins = [null, undefined, 'bad', [], ...payload.profile.plugins]
  payload.profile.inserts = [null, 123, 'bad', [], ...payload.profile.inserts]
  payload.profile.configs = [null, false, 'bad', [], ...payload.profile.configs]
  payload.profile.settings = [null, true, 'bad', [], ...payload.profile.settings]
  payload.profile.disabled = [null, 'bad', []]
  payload.skills = { skills: [null, 'bad', [], ...payload.skills.skills] }
  payload.workspaces = [null, 'bad', [], ...payload.workspaces]
  try {
    const built = await buildPlan(makeCtx(profileDir), {
      dshHome: join(root, 'dsh'),
      agentsHome: join(root, 'agents'),
    }, payload)
    assert.equal(built.display.summary.bundlesToInstall, 1)
    assert.equal(built.display.summary.manual, 1)
    assert.equal(built.display.summary.inserts, 1)
    assert.equal(built.display.summary.configs, 1)
    assert.equal(built.display.summary.settings, 1)
    assert.equal(built.display.summary.rowsToChange, 1)
    assert.equal(built.display.summary.skills, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('buildPlan applies preserveSecretFields when diffing configs and existing insert entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const base = makeCtx(profileDir)
  const ctx = {
    get(name) {
      if (name !== 'configEditor') return base.get(name)
      return {
        configuration() {
          return [
            {
              entry: { options: { id: 'cfg-secret', name: '@scope/cfg-secret' } },
              override: {
                endpoint: 'https://api.example.com',
                apiKey: 'target-secret-key',
                headers: { Authorization: 'Bearer target-token' },
              },
              inherited: {},
            },
            {
              entry: { options: { id: 'insert-secret', name: '@scope/insert-secret' } },
              override: {
                mode: 'auto',
                token: 'target-insert-token',
              },
              inherited: {},
            },
          ]
        },
      }
    },
  }
  const payload = makePayload()
  payload.profile.bundles = []
  payload.profile.plugins = []
  payload.profile.settings = []
  payload.skills = { skills: [] }
  payload.workspaces = []
  payload.profile.inserts = [
    {
      id: 'insert-secret',
      name: '@scope/insert-secret',
      portable: true,
      config: { mode: 'auto' },
      redacted: [],
    },
  ]
  payload.profile.configs = [
    {
      id: 'cfg-secret',
      name: '@scope/cfg-secret',
      config: { endpoint: 'https://api.example.com' },
      redacted: [],
    },
  ]
  try {
    const built = await buildPlan(ctx, {
      dshHome: join(root, 'dsh'),
      agentsHome: join(root, 'agents'),
    }, payload)
    assert.equal(built.display.summary.configs, 0)
    assert.equal(built.actions.configs.length, 0)

    // Non-secret change still triggers an update.
    payload.profile.configs[0].config.endpoint = 'https://api2.example.com'
    const changed = await buildPlan(ctx, {
      dshHome: join(root, 'dsh'),
      agentsHome: join(root, 'agents'),
    }, payload)
    assert.equal(changed.display.summary.configs, 1)
    assert.equal(changed.actions.configs[0].id, 'cfg-secret')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('validateSnapshot and buildPlan enforce MAX_SKILLS and emit truncation warnings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const payload = makePayload()
  payload.profile.bundles = []
  payload.profile.plugins = []
  payload.profile.configs = []
  payload.profile.settings = []
  payload.workspaces = []
  payload.profile.inserts = Array.from({ length: 205 }, (_, index) => ({
    id: `ins-${index}`,
    name: '@scope/plugin',
    config: {},
    portable: true,
  }))
  payload.skills = {
    skills: Array.from({ length: MAX_SKILLS + 5 }, (_, index) => ({
      root: 'dsh',
      name: `skill-${index}`,
      kind: 'file',
      files: [{ path: `skill-${index}.md`, encoding: 'utf8', content: '# hi' }],
      bytes: 4,
    })),
  }
  try {
    const validated = validateSnapshot(payload)
    assert.equal(validated.skills.length, MAX_SKILLS)
    assert.equal(validated.profile.inserts.length, 200)
    assert.ok(validated.warnings.some((warning) => warning.includes('skills') && warning.includes(String(MAX_SKILLS))))
    assert.ok(validated.warnings.some((warning) => warning.includes('inserts') && warning.includes('200')))

    const built = await buildPlan(makeCtx(profileDir), {
      dshHome: join(root, 'dsh'),
      agentsHome: join(root, 'agents'),
    }, payload)
    assert.equal(built.actions.skills.length, MAX_SKILLS)
    assert.ok(built.display.warnings.some((warning) => warning.includes('skills') && warning.includes(String(MAX_SKILLS))))
    assert.ok(built.display.warnings.some((warning) => warning.includes('inserts') && warning.includes('200')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('buildPlan degrades ENOTDIR and EACCES in pathExists to warnings and skips those skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  const dshHome = join(root, 'dsh')
  const agentsHome = join(root, 'agents')
  await mkdir(profileDir, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  await mkdir(agentsHome, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  // Create a regular file where a skills directory is expected -> stat(join(dshHome, 'skills', ...)) throws ENOTDIR.
  await writeFile(join(dshHome, 'skills'), 'not a directory')

  const agentsSkillsDir = join(agentsHome, 'skills')
  await mkdir(agentsSkillsDir, { recursive: true })
  const checkEacces = typeof process.getuid === 'function' && process.getuid() !== 0
  if (checkEacces) {
    await chmod(agentsSkillsDir, 0o000)
  }

  const payload = makePayload()
  payload.profile.bundles = []
  payload.profile.plugins = []
  payload.profile.inserts = []
  payload.profile.configs = []
  payload.profile.settings = []
  payload.workspaces = []
  payload.skills = {
    skills: [
      {
        root: 'dsh',
        name: 'enotdir-skill',
        kind: 'file',
        files: [{ path: 'enotdir-skill.md', encoding: 'utf8', content: '# hi' }],
        bytes: 4,
      },
      ...(checkEacces
        ? [
            {
              root: 'agents',
              name: 'eacces-skill',
              kind: 'file',
              files: [{ path: 'eacces-skill.md', encoding: 'utf8', content: '# hi' }],
              bytes: 4,
            },
          ]
        : []),
    ],
  }

  try {
    const built = await buildPlan(makeCtx(profileDir), { dshHome, agentsHome }, payload)
    assert.equal(built.actions.skills.length, 0)
    assert.ok(built.display.warnings.some((warning) => warning.includes('dsh:enotdir-skill')))
    assert.ok(built.display.skipped.some((item) => item.id === 'dsh:enotdir-skill'))
    if (checkEacces) {
      assert.ok(built.display.warnings.some((warning) => warning.includes('agents:eacces-skill')))
      assert.ok(built.display.skipped.some((item) => item.id === 'agents:eacces-skill'))
    }
  } finally {
    if (checkEacces) {
      await chmod(agentsSkillsDir, 0o755).catch(() => undefined)
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('buildPlan includes entryId on enableRows and disableRows when entryId differs from patchId', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-plan-'))
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n')
  const base = makeCtx(profileDir)
  const ctx = {
    get(name) {
      if (name !== 'pluginManager') return base.get(name)
      return {
        async listBundles() {
          return []
        },
        async listPlugins() {
          return [
            {
              entryId: 'entry-ui-theme-01',
              patchId: 'ui-theme',
              moduleName: '@deepseek-ai/dsh-client-ui-theme',
              enabled: true,
              fiberPhase: 'active',
            },
            {
              entryId: 'entry-extra-02',
              patchId: 'extra-plugin',
              moduleName: '@scope/extra-plugin',
              enabled: false,
              fiberPhase: 'inactive',
            },
            {
              patchId: 'legacy-plugin',
              moduleName: '@scope/legacy-plugin',
              enabled: false,
              fiberPhase: 'inactive',
            },
          ]
        },
      }
    },
  }
  const payload = makePayload()
  payload.profile.bundles = []
  payload.profile.inserts = []
  payload.profile.configs = []
  payload.profile.settings = []
  payload.skills = { skills: [] }
  payload.workspaces = []
  payload.profile.plugins = [
    { patchId: 'ui-theme', moduleName: '@deepseek-ai/dsh-client-ui-theme', enabled: false },
    { patchId: 'extra-plugin', moduleName: '@scope/extra-plugin', enabled: true },
    { patchId: 'legacy-plugin', moduleName: '@scope/legacy-plugin', enabled: true },
  ]
  try {
    const built = await buildPlan(ctx, { dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }, payload)
    assert.deepEqual(built.actions.disableRows, [
      {
        entryId: 'entry-ui-theme-01',
        patchId: 'ui-theme',
        moduleName: '@deepseek-ai/dsh-client-ui-theme',
        enabled: false,
      },
    ])
    assert.deepEqual(built.actions.enableRows, [
      {
        entryId: 'entry-extra-02',
        patchId: 'extra-plugin',
        moduleName: '@scope/extra-plugin',
        enabled: true,
      },
      {
        entryId: 'legacy-plugin',
        patchId: 'legacy-plugin',
        moduleName: '@scope/legacy-plugin',
        enabled: true,
      },
    ])
    assert.deepEqual(built.display.disableRows, [
      { patchId: 'ui-theme', moduleName: '@deepseek-ai/dsh-client-ui-theme' },
    ])
    assert.deepEqual(built.display.enableRows, [
      { patchId: 'extra-plugin', moduleName: '@scope/extra-plugin' },
      { patchId: 'legacy-plugin', moduleName: '@scope/legacy-plugin' },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
