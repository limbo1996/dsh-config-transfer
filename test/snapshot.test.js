import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { collectSnapshot } from '../lib/snapshot.js'

function makeCtx(profileDir) {
  return {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'pluginManager') {
        return {
          async listBundles() {
            return [
              {
                name: 'dsh-cost-meter',
                version: '1.9.9',
                official: false,
                availability: 'profile',
                enabled: true,
                installed: true,
                optional: false,
                removable: true,
                source: 'dsh-cost-meter@1.9.9',
                installTarget: { spec: 'dsh-cost-meter', version: '1.9.9' },
                rows: [{ rowId: 'cost-meter', moduleName: 'dsh-cost-meter' }],
                error: null,
              },
              {
                name: '@deepseek-ai/dsh-experimental-voice-input-bundle',
                version: '0.2.1-rc.2',
                official: true,
                availability: 'installation',
                enabled: false,
                installed: false,
                optional: true,
                removable: false,
                rows: [],
                error: null,
              },
              {
                name: '@deepseek-ai/dsh-web-app',
                version: '0.2.1-rc.2',
                official: false,
                availability: 'installation',
                enabled: true,
                installed: false,
                optional: false,
                removable: false,
                rows: [],
                error: null,
              },
              {
                name: 'dsh-disabled-installed',
                version: '1.0.0',
                official: false,
                availability: 'profile',
                enabled: false,
                installed: true,
                optional: false,
                removable: true,
                source: 'dsh-disabled-installed@1.0.0',
                installTarget: null,
                rows: [],
                error: null,
              },
            ]
          },
          async listPlugins() {
            return [
              {
                patchId: 'cost-meter',
                moduleName: 'dsh-cost-meter',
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
                override: { preference: 'dark', apiKey: 'sk-abcdefghijklmnopqrstuvwxyz' },
                inherited: {},
              },
              {
                entry: {
                  options: {
                    id: 'plugin-marketplace',
                    name: 'dsh-plugin-marketplace',
                  },
                },
                override: { inventory: { packages: [] } },
                inherited: {},
              },
              {
                entry: {
                  options: {
                    id: 'mcp-zotero',
                    name: '@deepseek-ai/dsh-mcp-client',
                  },
                },
                override: {},
                inherited: { command: 'zotero-mcp' },
              },
            ]
          },
        }
      }
      if (name === 'settings') {
        return {
          describe() {
            return [{ ns: 'locale', user: { preference: 'zh' }, revision: 1 }]
          },
        }
      }
      return undefined
    },
  }
}

test('collectSnapshot exports config, insert rows, settings, bundles, and skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-snapshot-'))
  const profileDir = join(root, 'profile')
  const dshHome = join(root, 'dsh')
  const agentsHome = join(root, 'agents')
  await mkdir(profileDir, { recursive: true })
  await mkdir(join(dshHome, 'skills', 'my-skill'), { recursive: true })
  await mkdir(join(agentsHome, 'skills'), { recursive: true })
  await writeFile(join(dshHome, 'skills', 'my-skill', 'SKILL.md'), '# my skill\n')
  await writeFile(
    join(profileDir, 'cordis.patch.yml'),
    '- insert:\n    - id: mcp-zotero\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        command: zotero-mcp\n',
  )
  await writeFile(
    join(profileDir, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'dsh-cost-meter': '1.9.9', 'dsh-config-transfer': 'link:/tmp/dsh-config-transfer' },
      dsh: { profile: { bundles: ['dsh-config-transfer', 'dsh-cost-meter'] } },
    }),
  )
  try {
    const result = await collectSnapshot(makeCtx(profileDir), { dshHome, agentsHome })
    assert.equal(result.snapshot.format, 'dsh-config-transfer')
    assert.equal(result.snapshot.profile.configs.length, 1)
    assert.equal(result.snapshot.profile.configs[0].id, 'ui-theme')
    assert.equal(result.snapshot.profile.configs[0].config.apiKey, undefined)
    assert.ok(result.snapshot.profile.configs[0].redacted.some((entry) => entry.path.join('.') === 'apiKey'))
    assert.equal(result.snapshot.profile.inserts.length, 1)
    assert.equal(result.snapshot.profile.inserts[0].id, 'mcp-zotero')
    assert.equal(result.snapshot.profile.inserts[0].config.command, 'zotero-mcp')
    assert.equal(result.snapshot.profile.settings.length, 1)
    assert.equal(result.snapshot.profile.bundles.length, 3)
    assert.deepEqual(
      result.snapshot.profile.bundles.map((bundle) => bundle.name).sort(),
      ['@deepseek-ai/dsh-web-app', 'dsh-cost-meter', 'dsh-disabled-installed'],
    )
    assert.equal(result.stats.builtinBundles, 1)
    assert.equal(result.stats.thirdPartyBundles, 2)
    assert.equal(
      result.snapshot.profile.bundles.find((bundle) => bundle.name === '@deepseek-ai/dsh-web-app').builtIn,
      true,
    )
    assert.deepEqual(
      result.snapshot.profile.bundles.find((bundle) => bundle.name === 'dsh-disabled-installed').installTarget,
      { spec: 'dsh-disabled-installed@1.0.0', version: '1.0.0' },
    )
    assert.equal(result.snapshot.skills.skills.length, 1)
    assert.equal(result.snapshot.profile.dependencies['dsh-config-transfer'], undefined)
    assert.equal(result.snapshot.profile.bundles.some((bundle) => bundle.name === 'dsh-config-transfer'), false)
    assert.equal(result.snapshot.profile.bundleOrder.includes('dsh-config-transfer'), false)
    assert.equal(result.snapshot.workspaces.length, 0)
    assert.equal(result.stats.redactions, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('collectSnapshot scrubs credentials from dependencies, bundle.source, and installTarget.spec', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-snapshot-creds-'))
  const profileDir = join(root, 'profile')
  const dshHome = join(root, 'dsh')
  const agentsHome = join(root, 'agents')
  await mkdir(profileDir, { recursive: true })
  await writeFile(
    join(profileDir, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-private',
      dependencies: {
        'private-git': 'git+https://alice:ghp_1234567890abcdef1234567890@github.com/org/private-git.git#main',
        'private-tgz': 'https://user:s3cr3t@registry.example.com/pkg.tgz?token=abc123&ref=v1',
        'token-in-path': 'https://example.com/ghp_1234567890abcdef1234567890/pkg.tgz',
        'normal-pkg': '^1.2.3',
      },
      dsh: { profile: { bundles: ['private-git', 'private-tgz'] } },
    }),
  )
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'pluginManager') {
        return {
          async listBundles() {
            return [
              {
                name: 'private-git',
                version: '1.0.0',
                official: false,
                availability: 'profile',
                enabled: true,
                installed: true,
                source: 'git+https://alice:ghp_1234567890abcdef1234567890@github.com/org/private-git.git#main',
                installTarget: {
                  spec: 'git+https://alice:ghp_1234567890abcdef1234567890@github.com/org/private-git.git#main',
                  version: '1.0.0',
                },
                rows: [],
              },
              {
                name: 'private-tgz',
                version: '2.0.0',
                official: false,
                availability: 'profile',
                enabled: true,
                installed: true,
                source: 'https://user:s3cr3t@registry.example.com/pkg.tgz?token=abc123&ref=v1',
                installTarget: null,
                rows: [],
              },
            ]
          },
          async listPlugins() {
            return []
          },
        }
      }
      return undefined
    },
  }
  try {
    const { snapshot } = await collectSnapshot(ctx, { dshHome, agentsHome })
    const serialized = JSON.stringify(snapshot)
    assert.equal(serialized.includes('ghp_1234567890abcdef1234567890'), false)
    assert.equal(serialized.includes('s3cr3t'), false)
    assert.equal(serialized.includes('abc123'), false)
    assert.equal(
      snapshot.profile.dependencies['private-git'],
      'git+https://github.com/org/private-git.git#main',
    )
    assert.equal(
      snapshot.profile.dependencies['private-tgz'],
      'https://registry.example.com/pkg.tgz?ref=v1',
    )
    assert.equal(
      snapshot.profile.dependencies['token-in-path'],
      'https://example.com/***REDACTED***/pkg.tgz',
    )
    assert.equal(snapshot.profile.dependencies['normal-pkg'], '^1.2.3')

    const gitBundle = snapshot.profile.bundles.find((b) => b.name === 'private-git')
    assert.equal(gitBundle.source, 'git+https://github.com/org/private-git.git#main')
    assert.equal(gitBundle.installTarget.spec, 'git+https://github.com/org/private-git.git#main')

    const tgzBundle = snapshot.profile.bundles.find((b) => b.name === 'private-tgz')
    assert.equal(tgzBundle.source, 'https://registry.example.com/pkg.tgz?ref=v1')
    assert.equal(tgzBundle.installTarget.spec, 'https://registry.example.com/pkg.tgz?ref=v1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('compactBundle validates installTarget.spec and filters null/non-object rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-snapshot-compact-'))
  const profileDir = join(root, 'profile')
  const dshHome = join(root, 'dsh')
  const agentsHome = join(root, 'agents')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-test' }))
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'pluginManager') {
        return {
          async listBundles() {
            return [
              {
                name: 'empty-target-with-source',
                version: '1.0.0',
                availability: 'profile',
                enabled: true,
                installed: true,
                source: 'empty-target-with-source@1.0.0',
                installTarget: {},
                rows: [null, undefined, 'bad', 42, [], { rowId: 'r1', moduleName: 'mod1' }],
              },
              {
                name: 'null-spec-no-source',
                version: '2.0.0',
                availability: 'profile',
                enabled: true,
                installed: true,
                source: null,
                installTarget: { spec: null, version: '2.0.0' },
                rows: [null],
              },
              {
                name: 'blank-spec-no-source',
                version: '3.0.0',
                availability: 'profile',
                enabled: true,
                installed: true,
                source: '',
                installTarget: { spec: '' },
                rows: [],
              },
            ]
          },
          async listPlugins() {
            return []
          },
        }
      }
      return undefined
    },
  }
  try {
    const { snapshot, warnings } = await collectSnapshot(ctx, { dshHome, agentsHome })
    assert.equal(warnings.some((w) => w.includes('Cannot read bundle list')), false)
    assert.equal(snapshot.profile.bundles.length, 3)

    const b1 = snapshot.profile.bundles.find((b) => b.name === 'empty-target-with-source')
    assert.deepEqual(b1.installTarget, {
      spec: 'empty-target-with-source@1.0.0',
      version: '1.0.0',
    })
    assert.deepEqual(b1.rows, [{ rowId: 'r1', moduleName: 'mod1', entryId: null }])

    const b2 = snapshot.profile.bundles.find((b) => b.name === 'null-spec-no-source')
    assert.equal(b2.installTarget, null)
    assert.deepEqual(b2.rows, [])

    const b3 = snapshot.profile.bundles.find((b) => b.name === 'blank-spec-no-source')
    assert.equal(b3.installTarget, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('collectSnapshot warns on corrupt or unreadable package.json but not ENOENT', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-snapshot-manifest-'))
  const profileDir = join(root, 'profile')
  const dshHome = join(root, 'dsh')
  const agentsHome = join(root, 'agents')
  await mkdir(profileDir, { recursive: true })
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      return undefined
    },
  }
  try {
    // Missing package.json (ENOENT) should not emit a manifest warning
    const missingResult = await collectSnapshot(ctx, { dshHome, agentsHome })
    assert.equal(
      missingResult.warnings.some((w) => w.includes('Cannot read profile manifest')),
      false,
    )

    // Corrupt JSON should emit a manifest warning
    await writeFile(join(profileDir, 'package.json'), '{not-valid-json')
    const corruptResult = await collectSnapshot(ctx, { dshHome, agentsHome })
    assert.ok(corruptResult.warnings.some((w) => w.includes('Cannot read profile manifest')))

    // Non-object JSON should also emit a manifest warning
    await writeFile(join(profileDir, 'package.json'), '[]')
    const arrayResult = await collectSnapshot(ctx, { dshHome, agentsHome })
    assert.ok(arrayResult.warnings.some((w) => w.includes('Cannot read profile manifest')))

    // Non-ENOENT fs error (package.json is a directory -> EISDIR) should emit a warning
    await rm(join(profileDir, 'package.json'))
    await mkdir(join(profileDir, 'package.json'))
    const eisdirResult = await collectSnapshot(ctx, { dshHome, agentsHome })
    assert.ok(eisdirResult.warnings.some((w) => w.includes('Cannot read profile manifest')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('collectSnapshot counts redactions in disabled rows and insert auxiliary fields', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-snapshot-redactions-'))
  const profileDir = join(root, 'profile')
  const dshHome = join(root, 'dsh')
  const agentsHome = join(root, 'agents')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-test' }))
  await writeFile(
    join(profileDir, 'cordis.patch.yml'),
    [
      '- insert:',
      '    - id: custom-plugin',
      '      name: custom-pkg',
      '      config:',
      '        apiKey: sk-11111111111111111111',
      '      disabled:',
      '        secret: hidden-disabled',
      '      inject:',
      '        token: tok-hidden-inject',
      '      intercept:',
      '        password: pw-hidden-intercept',
      '      isolate:',
      '        auth: auth-hidden-isolate',
      '- id: other-plugin',
      '  name: other-pkg',
      '  disabled:',
      '    apiKey: sk-22222222222222222222',
      '    accessToken: tok-disabled-row',
    ].join('\n'),
  )
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      return undefined
    },
  }
  try {
    const { snapshot, stats } = await collectSnapshot(ctx, { dshHome, agentsHome })
    assert.equal(snapshot.profile.inserts.length, 1)
    assert.equal(snapshot.profile.inserts[0].redacted.length, 1)
    assert.equal(snapshot.profile.disabled.length, 1)
    assert.equal(snapshot.profile.disabled[0].redacted.length, 2)
    // 1 in insert.config + 4 in insert auxiliary fields + 2 in disabled row = 7
    assert.equal(stats.redactions, 7)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('collectSnapshot excludes dsh-config-transfer from plugins and configs consistently', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-snapshot-self-'))
  const profileDir = join(root, 'profile')
  const dshHome = join(root, 'dsh')
  const agentsHome = join(root, 'agents')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-test' }))
  const ctx = {
    get(name) {
      if (name === 'profileContext') {
        return { dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
      }
      if (name === 'pluginManager') {
        return {
          async listBundles() {
            return [{ name: 'dsh-config-transfer', availability: 'profile', enabled: true, installed: true }]
          },
          async listPlugins() {
            return [
              { patchId: 'dsh-config-transfer', moduleName: 'other-mod', enabled: true, fiberPhase: 'active' },
              { patchId: 'alias-id', moduleName: 'dsh-config-transfer', enabled: true, fiberPhase: 'active' },
              { patchId: 'cost-meter', moduleName: 'dsh-cost-meter', enabled: true, fiberPhase: 'active' },
            ]
          },
        }
      }
      if (name === 'configEditor') {
        return {
          configuration() {
            return [
              { entry: { options: { id: 'dsh-config-transfer', name: 'some-name' } }, override: { x: 1 } },
              { entry: { options: { id: 'custom-id', name: 'dsh-config-transfer' } }, override: { y: 2 } },
              { entry: { options: { id: 'ui-theme', name: '@deepseek-ai/dsh-client-ui-theme' } }, override: { preference: 'dark' } },
            ]
          },
        }
      }
      if (name === 'settings') {
        return {
          describe() {
            return [
              { ns: 'dsh-config-transfer', user: { foo: 'bar' } },
              { ns: 'locale', user: { preference: 'en' } },
            ]
          },
        }
      }
      return undefined
    },
  }
  try {
    const { snapshot, stats } = await collectSnapshot(ctx, { dshHome, agentsHome })
    assert.deepEqual(snapshot.profile.bundles, [])
    assert.deepEqual(snapshot.profile.plugins.map((p) => p.patchId), ['cost-meter'])
    assert.deepEqual(snapshot.profile.configs.map((c) => c.id), ['ui-theme'])
    assert.deepEqual(snapshot.profile.settings.map((s) => s.ns), ['locale'])
    assert.equal(stats.plugins, 1)
    assert.equal(stats.configs, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
