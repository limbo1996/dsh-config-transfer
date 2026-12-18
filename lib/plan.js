/**
 * Turn an exported snapshot into a concrete, reviewable import plan.
 *
 * Planning is read-only. The displayed plan deliberately omits configuration
 * values; apply re-reads the snapshot and performs the same analysis.
 */

import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { FORMAT, FORMAT_VERSION, MAX_SKILLS } from './constants.js'
import { isPortablePluginName, loadPatchDocument, patchInsertRows } from './patch.js'
import { isEmptyValue, preserveSecretFields, restoreRedacted, stripDangerousKeys } from './sanitize.js'

const SELF_PACKAGES = new Set(['dsh-config-transfer'])

function isSelfPackage(name) {
  return typeof name === 'string' && SELF_PACKAGES.has(name)
}

const LIMITS = {
  bundles: 500,
  plugins: 2000,
  inserts: 200,
  configs: 1000,
  settings: 500,
  skills: MAX_SKILLS,
}

export class InputError extends Error {
  constructor(message, code = 'invalid-import') {
    super(message)
    this.name = 'InputError'
    this.code = code
  }
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function asObjectArray(value, limit, label, warnings) {
  const list = asArray(value)
  if (limit !== undefined && list.length > limit) {
    warnings?.push(`Snapshot ${label} exceeded limit (${list.length} > ${limit}); truncated to ${limit}`)
  }
  const bounded = limit === undefined ? list : list.slice(0, limit)
  return bounded.filter((entry) => asObject(entry) !== undefined)
}

function asString(value) {
  return typeof value === 'string' ? value : undefined
}

function dedupeBy(items, keyOf) {
  const map = new Map()
  for (const item of items) {
    const key = keyOf(item)
    if (key === undefined) continue
    map.set(key, item)
  }
  return [...map.values()]
}

function uniqueBy(items, key) {
  const map = new Map()
  const duplicates = new Set()
  for (const item of items) {
    const value = item[key]
    if (typeof value !== 'string') continue
    if (map.has(value)) duplicates.add(value)
    else map.set(value, item)
  }
  for (const duplicate of duplicates) map.delete(duplicate)
  return map
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    if (error?.code === 'EACCES' || error?.code === 'ENOTDIR') return undefined
    throw error
  }
}

/** Validate the envelope and normalize the parts the plan reads. */
export function validateSnapshot(rawPayload) {
  const payload = stripDangerousKeys(rawPayload)
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new InputError('Import file must contain a JSON object')
  }
  if (payload.format !== FORMAT) {
    throw new InputError(`Unsupported file format: ${String(payload.format)}`)
  }
  if (payload.version !== FORMAT_VERSION) {
    throw new InputError(`Unsupported file version: ${String(payload.version)}`)
  }
  const profile = asObject(payload.profile)
  if (profile === undefined) throw new InputError('Import file has no profile section')

  const warnings = []
  const bundles = asObjectArray(profile.bundles, LIMITS.bundles, 'bundles', warnings)
  const plugins = asObjectArray(profile.plugins, LIMITS.plugins, 'plugins', warnings)
  const inserts = asObjectArray(profile.inserts, LIMITS.inserts, 'inserts', warnings)
  const configs = asObjectArray(profile.configs, LIMITS.configs, 'configs', warnings)
  const settings = asObjectArray(profile.settings, LIMITS.settings, 'settings', warnings)
  const skills = asObjectArray(asObject(payload.skills)?.skills, LIMITS.skills, 'skills', warnings)
  const workspaces = asObjectArray(payload.workspaces)

  return {
    source: { ...asObject(payload.source), exportedAt: asString(payload.exportedAt) ?? undefined },
    profile: {
      name: asString(profile.name),
      bundleOrder: asArray(profile.bundleOrder).filter((name) => typeof name === 'string'),
      dependencies: asObject(profile.dependencies) ?? {},
      bundles,
      plugins,
      inserts,
      disabled: asObjectArray(profile.disabled),
      configs,
      settings,
    },
    skills,
    workspaces,
    warnings,
  }
}

function currentBundleMap(bundles) {
  return new Map(bundles.map((bundle) => [bundle.name, bundle]))
}

function isLocalSpec(spec) {
  return (
    spec.startsWith('link:') ||
    spec.startsWith('file:') ||
    spec.startsWith('.') ||
    spec.startsWith('/') ||
    /^[A-Za-z]:[\\/]/u.test(spec)
  )
}

function installSpecFor(bundle, dependencySpec) {
  const target = asObject(bundle.installTarget)
  const declared = asString(target?.spec)
  const spec = declared !== undefined && declared.length > 0 ? declared : asString(bundle.source)
  if (spec !== undefined && spec.length > 0) {
    if (isLocalSpec(spec)) {
      return undefined
    }
    if (
      spec.startsWith('git+') ||
      spec.startsWith('git:') ||
      spec.startsWith('github:') ||
      spec.startsWith('gitlab:') ||
      spec.startsWith('bitbucket:') ||
      spec.includes('://') ||
      spec.endsWith('.tgz') ||
      spec.endsWith('.tar.gz')
    ) {
      return spec
    }
    const lastAt = spec.lastIndexOf('@')
    if (lastAt > 0) return spec
    return bundle.version ? `${spec}@${bundle.version}` : spec
  }
  if (typeof dependencySpec === 'string' && isLocalSpec(dependencySpec)) return undefined
  if (bundle.official === true || bundle.availability === 'installation') return undefined
  if (bundle.name === undefined) return undefined
  return bundle.version ? `${bundle.name}@${bundle.version}` : bundle.name
}

function rowConfigFromInsert(row) {
  if (row === null || typeof row !== 'object') return undefined
  const config = asObject(row.config)
  return config
}

function sameInsertRow(existing, imported) {
  for (const field of ['config', 'disabled', 'inject', 'intercept', 'isolate', 'group']) {
    if (!isDeepStrictEqual(existing[field], imported[field])) return false
  }
  return true
}

function restoreGroupConfig(importedConfig, existingConfig, redactions) {
  const importedEntries = Array.isArray(importedConfig) ? importedConfig : []
  const existingEntries = Array.isArray(existingConfig) ? existingConfig : []
  const existingById = new Map()
  for (const entry of existingEntries) {
    if (asObject(entry) !== undefined && typeof entry.id === 'string' && entry.id.length > 0) {
      existingById.set(entry.id, entry)
    }
  }
  const redactionsByIndex = new Map()
  for (const entry of asArray(redactions)) {
    const path = Array.isArray(entry) ? entry : entry?.path
    if (!Array.isArray(path) || path.length < 2 || typeof path[0] !== 'number') continue
    const list = redactionsByIndex.get(path[0]) ?? []
    list.push({ path: path.slice(1), reason: entry?.reason })
    redactionsByIndex.set(path[0], list)
  }
  return importedEntries.map((entry, index) => {
    const cloned = structuredClone(entry)
    if (asObject(cloned) === undefined) return cloned
    let existingEntry
    if (typeof cloned.id === 'string' && cloned.id.length > 0) {
      existingEntry = existingById.get(cloned.id)
    } else if (
      asObject(existingEntries[index]) !== undefined &&
      existingEntries[index].id === undefined &&
      existingEntries[index].name === cloned.name
    ) {
      existingEntry = existingEntries[index]
    }
    if (existingEntry === undefined) return cloned
    const childRedactions = redactionsByIndex.get(index) ?? []
    const configRedactions = []
    const otherRedactions = []
    for (const item of childRedactions) {
      if (item.path[0] === 'config' && item.path.length >= 2) {
        configRedactions.push({ path: item.path.slice(1), reason: item.reason })
      } else {
        otherRedactions.push(item)
      }
    }
    const restoredEntry =
      otherRedactions.length > 0 ? restoreRedacted(cloned, otherRedactions, existingEntry) : cloned
    if (restoredEntry.group === true || Array.isArray(restoredEntry.config)) {
      restoredEntry.config = restoreGroupConfig(restoredEntry.config, existingEntry.config, configRedactions)
    } else if (asObject(restoredEntry.config) !== undefined && asObject(existingEntry.config) !== undefined) {
      restoredEntry.config = preserveSecretFields(
        restoreRedacted(restoredEntry.config, configRedactions, existingEntry.config),
        existingEntry.config,
      )
    }
    return restoredEntry
  })
}

export const SANITIZED_INSERT_ROW = Symbol('sanitizedInsertRow')

export function restoreInsertRow(row, existingPatchRow) {
  if (existingPatchRow === undefined) return row
  const sourceRow =
    row !== null && typeof row === 'object' && row[SANITIZED_INSERT_ROW] !== undefined
      ? row[SANITIZED_INSERT_ROW]
      : row
  const restoredConfig =
    sourceRow.group === true || Array.isArray(sourceRow.config)
      ? restoreGroupConfig(sourceRow.config, existingPatchRow.config, asArray(sourceRow.redacted))
      : (() => {
          const existingConfig = asObject(existingPatchRow.config) ?? {}
          return preserveSecretFields(
            structuredClone(restoreRedacted(asObject(sourceRow.config) ?? {}, asArray(sourceRow.redacted), existingConfig)),
            existingConfig,
          )
        })()
  const restored = {
    ...sourceRow,
    config: restoredConfig,
  }
  Object.defineProperty(restored, SANITIZED_INSERT_ROW, {
    value: sourceRow,
    enumerable: false,
    configurable: true,
  })
  return restored
}

function matchConfigEntry(config, byId, byName) {
  const id = asString(config.id)
  if (id !== undefined) {
    const entry = byId.get(id)
    if (entry !== undefined) return entry
  }
  const name = asString(config.name)
  if (name !== undefined) return byName.get(name)
  return undefined
}

function containsAbsolutePath(value, depth = 0) {
  if (depth > 12) return false
  if (typeof value === 'string') return /^(?:\/(?:Users|home|opt|var|private|tmp|etc)\/|[A-Za-z]:[\\/])/u.test(value)
  if (Array.isArray(value)) return value.some((entry) => containsAbsolutePath(entry, depth + 1))
  if (value !== null && typeof value === 'object') {
    return Object.values(value).some((entry) => containsAbsolutePath(entry, depth + 1))
  }
  return false
}

function describeSource(source) {
  return {
    profile: asString(source.profile) ?? null,
    platform: asString(source.platform) ?? null,
    node: asString(source.node) ?? null,
    exportedAt: asString(source.exportedAt) ?? null,
  }
}

/**
 * Build the plan for an import.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ dshHome: string, agentsHome: string }} homes
 * @param {unknown} payload
 */
export async function buildPlan(ctx, homes, payload) {
  const input = validateSnapshot(payload)
  const warnings = [...(input.warnings ?? [])]
  const manual = []
  const conflicts = []
  const skipped = []
  let selfSkipped = false
  const sourcePlatform = asString(input.source.platform)
  if (sourcePlatform !== undefined && sourcePlatform !== process.platform) {
    warnings.push(
      `The file was exported on ${sourcePlatform}; this machine is ${process.platform}. Absolute paths in plugin settings may need adjustment.`,
    )
  }
  if (
    containsAbsolutePath(input.profile.configs) ||
    containsAbsolutePath(input.profile.inserts) ||
    containsAbsolutePath(input.profile.settings)
  ) {
    warnings.push('The file contains absolute paths; verify commands, working directories, and file paths on this machine')
  }
  const pluginManager = ctx.get('pluginManager')
  const configEditor = ctx.get('configEditor')
  const settingsService = ctx.get('settings')
  const profile = ctx.get('profileContext')
  if (profile === undefined) throw new Error('profileContext is unavailable in this composition')

  let currentBundles = []
  if (pluginManager !== undefined) {
    try {
      currentBundles = await pluginManager.listBundles()
    } catch (error) {
      warnings.push(`Cannot read installed bundles: ${error.message}`)
    }
  } else {
    warnings.push('pluginManager is unavailable; plugins cannot be installed')
  }
  let currentPlugins = []
  if (pluginManager !== undefined) {
    try {
      currentPlugins = await pluginManager.listPlugins()
    } catch (error) {
      warnings.push(`Cannot read current plugins: ${error.message}`)
    }
  }

  let configuration = []
  if (configEditor !== undefined) {
    try {
      configuration = configEditor.configuration().map((item) => ({
        entry: item.entry,
        id: item.entry?.options?.id,
        name: item.entry?.options?.name,
        override: item.override,
      }))
    } catch (error) {
      warnings.push(`Cannot read current configuration: ${error.message}`)
    }
  } else {
    warnings.push('configEditor is unavailable; plugin configuration cannot be applied')
  }
  const entriesById = new Map(
    configuration.filter((item) => typeof item.id === 'string').map((item) => [item.id, item]),
  )
  const entriesByName = uniqueBy(
    configuration.filter((item) => typeof item.name === 'string'),
    'name',
  )

  let currentSettings = []
  if (settingsService !== undefined) {
    try {
      currentSettings = settingsService.describe({ redactSecrets: false })
    } catch (error) {
      warnings.push(`Cannot read settings namespaces: ${error.message}`)
    }
  }
  const settingsByNs = new Map(
    (Array.isArray(currentSettings) ? currentSettings : [])
      .filter((descriptor) => typeof descriptor?.ns === 'string')
      .map((descriptor) => [descriptor.ns, descriptor]),
  )

  let patchInserts = []
  try {
    const document = await loadPatchDocument(profile.patchPath)
    patchInserts = await patchInsertRows(document)
  } catch (error) {
    warnings.push(`Cannot read profile patch: ${error.message}`)
  }
  const patchInsertById = new Map(patchInserts.map((row) => [row.id, row]))

  const bundleByName = currentBundleMap(currentBundles)
  const pluginByPatchId = new Map(
    currentPlugins.filter((plugin) => typeof plugin.patchId === 'string').map((plugin) => [plugin.patchId, plugin]),
  )
  const pluginByModule = uniqueBy(
    currentPlugins.filter((plugin) => typeof plugin.moduleName === 'string'),
    'moduleName',
  )
  const conditionalDisabled = new Map()
  for (const row of input.profile.disabled) {
    if (row === null || typeof row !== 'object') continue
    if (typeof row.id !== 'string') continue
    if (row.disabled === null || typeof row.disabled === 'boolean') continue
    conditionalDisabled.set(row.id, row.disabled)
  }

  const actions = {
    installs: [],
    enableBundles: [],
    disableBundles: [],
    enableRows: [],
    disableRows: [],
    inserts: [],
    configs: [],
    settings: [],
    skills: [],
    pending: { configs: [], settings: [], rows: [], inserts: [] },
  }

  // Bundles -----------------------------------------------------------------
  for (const bundle of input.profile.bundles) {
    const name = asString(bundle.name)
    if (name === undefined || name.length === 0) continue
    if (isSelfPackage(name)) {
      selfSkipped = true
      continue
    }
    const current = bundleByName.get(name)
    const wantedEnabled = typeof bundle.enabled === 'boolean' ? bundle.enabled : undefined
    const missing =
      current === undefined ||
      current.availability === 'missing' ||
      (current.installed === false && current.availability === 'profile')
    if (missing) {
      // A bundle the source never installed and left disabled is only an
      // offline catalog entry. Installing it would turn an optional plugin
      // into a new dependency, so leave it absent unless the source enabled it
      // or already had it installed.
      const wantsInstall = bundle.installed === true || wantedEnabled === true
      if (!wantsInstall) continue
      if (current === undefined && bundle.availability === 'installation') {
        warnings.push(`Built-in bundle ${name} is not present on this machine`)
        continue
      }
      const dependencySpec = asString(input.profile.dependencies[name])
      const spec = installSpecFor(bundle, dependencySpec)
      if (spec === undefined) {
        const displaySpec = asString(bundle.installTarget?.spec) ?? asString(bundle.source) ?? dependencySpec
        manual.push({
          kind: 'install',
          name,
          detail: `Local or linked package${displaySpec ? ` (${displaySpec})` : ''}; install it manually on this machine.`,
        })
        continue
      }
      actions.installs.push({
        name,
        spec,
        version: bundle.version ?? null,
        enabled: wantedEnabled !== false,
      })
      continue
    }
    if (wantedEnabled !== undefined && current.enabled !== wantedEnabled) {
      if (wantedEnabled) actions.enableBundles.push(name)
      else actions.disableBundles.push(name)
    }
    if (
      typeof bundle.version === 'string' &&
      typeof current.version === 'string' &&
      bundle.version.length > 0 &&
      current.version.length > 0 &&
      bundle.version !== current.version
    ) {
      warnings.push(`Bundle ${name} is ${current.version} here but ${bundle.version} on the source machine`)
    }
  }

  // Insert rows -------------------------------------------------------------
  const insertIds = new Set()
  for (const row of input.profile.inserts) {
    const id = asString(row.id)
    const name = asString(row.name)
    if (id === undefined || name === undefined) continue
    insertIds.add(id)
    if (isSelfPackage(id) || isSelfPackage(name)) {
      selfSkipped = true
      continue
    }
    const portable = row.portable !== false && isPortablePluginName(name)
    const existingPatchRow = patchInsertById.get(id)
    if (existingPatchRow !== undefined) {
      if (existingPatchRow.name !== name) {
        conflicts.push({ kind: 'insert', id, detail: `Existing entry uses ${existingPatchRow.name}` })
        continue
      }
      if ((existingPatchRow.group === true) !== (row.group === true)) {
        conflicts.push({ kind: 'insert', id, detail: 'The existing entry and the imported entry use different group structure' })
        continue
      }
      // A local-path insert that already exists belongs to this machine; leave
      // it untouched instead of reporting a manual step.
      if (!portable) continue
      const restored = restoreInsertRow(row, existingPatchRow)
      if (!sameInsertRow(existingPatchRow, restored)) actions.inserts.push(restored)
      continue
    }
    if (!portable) {
      manual.push({
        kind: 'insert',
        name: id,
        detail: `Plugin ${name} is a local path; recreate this entry manually.`,
      })
      continue
    }
    const currentEntry = entriesById.get(id)
    if (currentEntry !== undefined) {
      if (currentEntry.name !== name) {
        conflicts.push({ kind: 'insert', id, detail: `Entry id is used by ${currentEntry.name}` })
        continue
      }
      const config = rowConfigFromInsert(row)
      if (config !== undefined && !isEmptyValue(config)) {
        const currentOverride = currentEntry.override ?? {}
        const next = preserveSecretFields(
          restoreRedacted(config, asArray(row.redacted), currentOverride),
          currentOverride,
        )
        if (!isDeepStrictEqual(next, currentOverride)) {
          actions.configs.push({
            id,
            name,
            config,
            redacted: asArray(row.redacted),
          })
        }
      }
      continue
    }
    actions.inserts.push(row)
  }

  // Configs -----------------------------------------------------------------
  for (const config of input.profile.configs) {
    const id = asString(config.id)
    const name = asString(config.name)
    if (id === undefined && name === undefined) continue
    if (isSelfPackage(id) || isSelfPackage(name)) {
      selfSkipped = true
      continue
    }
    if (id !== undefined && insertIds.has(id)) continue
    if (id !== undefined && patchInsertById.has(id)) continue
    const value = asObject(config.config)
    if (value === undefined) continue
    const entry = matchConfigEntry(config, entriesById, entriesByName)
    if (entry === undefined) {
      actions.pending.configs.push({
        id: id ?? null,
        name: name ?? null,
        config: value,
        redacted: asArray(config.redacted),
      })
      continue
    }
    const currentOverride = entry.override ?? {}
    const next = preserveSecretFields(
      restoreRedacted(value, asArray(config.redacted), currentOverride),
      currentOverride,
    )
    if (isDeepStrictEqual(next, currentOverride)) continue
    actions.configs.push({
      id: entry.id,
      name: entry.name,
      config: value,
      redacted: asArray(config.redacted),
    })
  }

  // Settings namespaces -----------------------------------------------------
  const configIds = new Set(actions.configs.map((config) => config.id))
  for (const namespace of input.profile.settings) {
    const ns = asString(namespace.ns)
    if (ns === undefined || ns.length === 0) continue
    if (isSelfPackage(ns)) {
      selfSkipped = true
      continue
    }
    if (configIds.has(ns) || insertIds.has(ns) || patchInsertById.has(ns)) continue
    const user = asObject(namespace.user)
    if (user === undefined || isEmptyValue(user)) continue
    const descriptor = settingsByNs.get(ns)
    if (descriptor === undefined) {
      actions.pending.settings.push({ ns, user, redacted: asArray(namespace.redacted) })
      continue
    }
    const currentUser = asObject(descriptor.user) ?? {}
    const next = preserveSecretFields(
      structuredClone(restoreRedacted(user, asArray(namespace.redacted), currentUser)),
      currentUser,
    )
    if (isDeepStrictEqual(next, currentUser)) continue
    actions.settings.push({ ns, user, redacted: asArray(namespace.redacted) })
  }

  // Plugin row enablement ---------------------------------------------------
  for (const plugin of input.profile.plugins) {
    if (plugin === null || typeof plugin !== 'object') continue
    if (typeof plugin.enabled !== 'boolean') continue
    const patchId = asString(plugin.patchId)
    const moduleName = asString(plugin.moduleName)
    if (isSelfPackage(patchId) || isSelfPackage(moduleName)) {
      selfSkipped = true
      continue
    }
    let current = patchId !== undefined ? pluginByPatchId.get(patchId) : undefined
    if (current === undefined && moduleName !== undefined) current = pluginByModule.get(moduleName)
    if (current === undefined) {
      if (patchId !== undefined && conditionalDisabled.has(patchId)) {
        warnings.push(
          `Plugin ${moduleName} uses conditional enablement on the source machine and was not queued for toggling`,
        )
        continue
      }
      actions.pending.rows.push({ patchId: patchId ?? null, moduleName: moduleName ?? null, enabled: plugin.enabled })
      continue
    }
    if (current.enabled !== plugin.enabled) {
      if (typeof current.patchId !== 'string') {
        warnings.push(`Plugin ${current.moduleName} cannot be toggled from the profile patch`)
        continue
      }
      if (conditionalDisabled.has(current.patchId)) {
        warnings.push(
          `Plugin ${current.moduleName} uses conditional enablement on the source machine and was not toggled automatically`,
        )
        continue
      }
      const action = {
        entryId: typeof current.entryId === 'string' && current.entryId.length > 0 ? current.entryId : current.patchId,
        patchId: current.patchId,
        moduleName: current.moduleName,
        enabled: plugin.enabled,
      }
      if (plugin.enabled) actions.enableRows.push(action)
      else actions.disableRows.push(action)
    }
  }

  // Skills ------------------------------------------------------------------
  for (const skill of input.skills) {
    if (skill === null || typeof skill !== 'object') continue
    const root = skill.root === 'agents' ? 'agents' : skill.root === 'dsh' ? 'dsh' : undefined
    const name = asString(skill.name)
    if (root === undefined || name === undefined || name.length === 0) continue
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name) || name.startsWith('.')) {
      warnings.push(`Skipped skill with unsafe name ${JSON.stringify(name)}`)
      continue
    }
    const kind = skill.kind === 'file' ? 'file' : skill.kind === 'bundle' ? 'bundle' : undefined
    if (kind === undefined || !Array.isArray(skill.files) || skill.files.length === 0) continue
    const rootDir = root === 'agents' ? join(homes.agentsHome, 'skills') : join(homes.dshHome, 'skills')
    const target = join(rootDir, kind === 'bundle' ? name : `${name}.md`)
    const exists = await pathExists(target)
    if (exists === undefined) {
      warnings.push(`Cannot inspect existing skill ${root}:${name} at ${target}; skipping`)
      skipped.push({ kind: 'skill', id: `${root}:${name}`, detail: 'Skill target path is not accessible' })
      continue
    }
    if (exists) {
      skipped.push({ kind: 'skill', id: `${root}:${name}`, detail: 'A skill with this name already exists and will not be overwritten' })
      continue
    }
    actions.skills.push({
      root,
      name,
      kind,
      files: skill.files,
      bytes: Number(skill.bytes) || 0,
    })
  }

  if (input.workspaces.some((workspace) => asString(workspace?.path) !== undefined)) {
    warnings.push('Workspace entries are reference-only and are not created automatically')
  }

  for (const [name, spec] of Object.entries(input.profile.dependencies)) {
    if (isSelfPackage(name)) {
      selfSkipped = true
      continue
    }
    if (typeof spec !== 'string') continue
    const currentDependency = bundleByName.get(name)
    if (currentDependency !== undefined && currentDependency.installed === true) continue
    if (isLocalSpec(spec)) {
      manual.push({
        kind: 'dependency',
        name,
        detail: `Profile dependency ${spec} is local; install or link it manually.`,
      })
    }
  }

  if (selfSkipped) {
    warnings.push('The dsh-config-transfer plugin itself is already installed; its bundle and row were left unchanged')
  }

  const manualActions = dedupeBy(manual, (item) => `${item.kind ?? ''}:${item.name ?? ''}`)
  const builtinBundleNames = input.profile.bundles
    .filter((bundle) => {
      const builtIn = bundle.builtIn === true || bundle.availability === 'installation'
      return builtIn && (bundle.enabled === true || bundle.installed === true)
    })
    .map((bundle) => bundle.name)
  const builtinBundles = builtinBundleNames.length

  const summary = {
    bundlesToInstall: actions.installs.length,
    builtinBundles,
    bundlesToEnable: actions.enableBundles.length,
    bundlesToDisable: actions.disableBundles.length,
    rowsToChange: actions.enableRows.length + actions.disableRows.length,
    inserts: actions.inserts.length,
    configs: actions.configs.length,
    settings: actions.settings.length,
    pendingConfigs: actions.pending.configs.length,
    pendingSettings: actions.pending.settings.length,
    pendingRows: actions.pending.rows.length,
    skills: actions.skills.length,
    skillsSkipped: skipped.length,
    manual: manualActions.length,
    conflicts: conflicts.length,
    warnings: warnings.length,
  }

  const display = {
    source: describeSource(input.source),
    installs: actions.installs.map(({ name, spec, version }) => ({ name, spec, version })),
    builtinBundles: builtinBundleNames,
    enableBundles: actions.enableBundles,
    disableBundles: actions.disableBundles,
    enableRows: actions.enableRows.map(({ patchId, moduleName }) => ({ patchId, moduleName })),
    disableRows: actions.disableRows.map(({ patchId, moduleName }) => ({ patchId, moduleName })),
    inserts: actions.inserts.map((row) => ({ id: row.id, name: row.name })),
    configs: actions.configs.map(({ id, name }) => ({ id, name })),
    settings: actions.settings.map(({ ns }) => ({ ns })),
    skills: actions.skills.map(({ root, name, kind, files }) => ({
      root,
      name,
      kind,
      fileCount: files.length,
    })),
    pending: {
      configs: actions.pending.configs.map(({ id, name }) => ({ id, name })),
      settings: actions.pending.settings.map(({ ns }) => ({ ns })),
      inserts: actions.pending.inserts.map(({ id, name }) => ({ id, name })),
      rows: actions.pending.rows.map(({ patchId, moduleName, enabled }) => ({
        patchId,
        moduleName,
        enabled,
      })),
      summary: {
        configs: actions.pending.configs.length,
        settings: actions.pending.settings.length,
        inserts: actions.pending.inserts.length,
        rows: actions.pending.rows.length,
      },
    },
    manual: manualActions,
    conflicts,
    skipped,
    warnings,
    summary,
  }

  return { input, actions, display }
}
