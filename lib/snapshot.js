/**
 * Collect the portable part of a DSH Desktop configuration.
 *
 * The snapshot intentionally excludes credentials, session logs, attachments,
 * caches, plugin runtime storage, and any file-level data that cannot be
 * reproduced through DSH's own configuration and plugin services.
 */

import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { FORMAT, FORMAT_VERSION } from './constants.js'
import { collectSkills } from './skills.js'
import { patchDisabledRows, patchInsertRows, isPortablePluginName } from './patch.js'
import { isEmptyValue, sanitizeValue, scrubText, scrubUrl } from './sanitize.js'

/** Config entries whose values are runtime snapshots rather than preferences. */
const TRANSIENT_CONFIG_IDS = new Set(['plugin-marketplace'])
const SELF_PACKAGE = 'dsh-config-transfer'

function isSelfPackage(value) {
  return value === SELF_PACKAGE
}

function scrubSpec(value) {
  if (typeof value !== 'string') return value
  return scrubText(scrubUrl(value))
}

function compactBundle(bundle) {
  const error = bundle.error
  const source = typeof bundle.source === 'string' ? scrubSpec(bundle.source) : null
  const hasValidTargetSpec =
    bundle.installTarget !== undefined &&
    bundle.installTarget !== null &&
    typeof bundle.installTarget === 'object' &&
    typeof bundle.installTarget.spec === 'string' &&
    bundle.installTarget.spec.length > 0
  return {
    name: String(bundle.name),
    version: typeof bundle.version === 'string' ? bundle.version : null,
    official: bundle.official === true,
    builtIn: bundle.availability === 'installation',
    availability: bundle.availability ?? null,
    enabled: bundle.enabled === true,
    installed: bundle.installed === true,
    optional: bundle.optional === true,
    removable: bundle.removable === true,
    source,
    installTarget: hasValidTargetSpec
      ? {
          spec: scrubSpec(bundle.installTarget.spec),
          version:
            typeof bundle.installTarget.version === 'string' ? bundle.installTarget.version : null,
        }
      : source !== null && source.length > 0
        ? {
            spec: source,
            version:
              typeof bundle.installTarget?.version === 'string'
                ? bundle.installTarget.version
                : typeof bundle.version === 'string'
                  ? bundle.version
                  : null,
          }
        : null,
    rows: Array.isArray(bundle.rows)
      ? bundle.rows
          .filter((row) => row !== null && typeof row === 'object' && !Array.isArray(row))
          .map((row) => ({
            rowId: row.rowId ?? null,
            moduleName: row.moduleName ?? null,
            entryId: row.entryId ?? null,
          }))
      : [],
    error:
      error === undefined || error === null || typeof error !== 'object'
        ? null
        : { code: error.code ?? null, diagnostic: error.diagnostic ?? null },
  }
}

function compactPlugin(plugin) {
  return {
    patchId: typeof plugin.patchId === 'string' ? plugin.patchId : null,
    moduleName: String(plugin.moduleName),
    enabled: plugin.enabled === true,
    fiberPhase: plugin.fiberPhase ?? null,
  }
}

async function readProfileManifest(profileDir, warnings) {
  try {
    const text = await readFile(join(profileDir, 'package.json'), 'utf8')
    const manifest = JSON.parse(text)
    if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
      throw new Error('profile manifest must be a JSON object')
    }
    const dependencies = {}
    if (manifest.dependencies !== null && typeof manifest.dependencies === 'object' && !Array.isArray(manifest.dependencies)) {
      for (const [depName, depSpec] of Object.entries(manifest.dependencies)) {
        if (isSelfPackage(depName)) continue
        dependencies[depName] = typeof depSpec === 'string' ? scrubSpec(depSpec) : depSpec
      }
    }
    const bundleOrder = Array.isArray(manifest.dsh?.profile?.bundles)
      ? manifest.dsh.profile.bundles.filter(
          (name) => typeof name === 'string' && !isSelfPackage(name),
        )
      : []
    return {
      profileName:
        typeof manifest.name === 'string' && manifest.name.startsWith('dsh-profile-')
          ? manifest.name.slice('dsh-profile-'.length)
          : (manifest.name ?? null),
      dependencies,
      bundleOrder,
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      warnings?.push(`Cannot read profile manifest: ${error?.message ?? String(error)}`)
    }
    return { profileName: null, dependencies: {}, bundleOrder: [] }
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ dshHome: string, agentsHome: string }} homes
 */
export async function collectSnapshot(ctx, homes) {
  const warnings = []
  const profile = ctx.get('profileContext')
  if (profile === undefined) throw new Error('profileContext is unavailable in this composition')

  const pluginManager = ctx.get('pluginManager')
  const configEditor = ctx.get('configEditor')
  const settings = ctx.get('settings')
  const manifest = await readProfileManifest(profile.dir, warnings)

  let bundles = []
  if (pluginManager !== undefined) {
    try {
      const selected = new Set(manifest.bundleOrder)
      bundles = (await pluginManager.listBundles())
        .filter(
          (bundle) =>
            !isSelfPackage(bundle.name) &&
            (selected.has(bundle.name) || bundle.enabled === true || bundle.installed === true),
        )
        .map(compactBundle)
    } catch (error) {
      warnings.push(`Cannot read bundle list: ${error.message}`)
    }
  } else {
    warnings.push('pluginManager is unavailable; installed plugins are not exported')
  }

  let plugins = []
  if (pluginManager !== undefined) {
    try {
      plugins = (await pluginManager.listPlugins())
        .filter(
          (plugin) =>
            plugin !== null &&
            typeof plugin === 'object' &&
            !isSelfPackage(plugin.patchId) &&
            !isSelfPackage(plugin.moduleName),
        )
        .map(compactPlugin)
    } catch (error) {
      warnings.push(`Cannot read plugin list: ${error.message}`)
    }
  }

  let insertRows = []
  let disabledRows = []
  try {
    const { loadPatchDocument } = await import('./patch.js')
    const document = await loadPatchDocument(profile.patchPath)
    insertRows = await patchInsertRows(document)
    disabledRows = await patchDisabledRows(document)
  } catch (error) {
    warnings.push(`Cannot read profile patch: ${error.message}`)
  }

  const inserts = []
  const insertIds = new Set()
  let insertAuxRedactionCount = 0
  for (const row of insertRows) {
    insertIds.add(row.id)
    const sanitized = sanitizeValue(row.config ?? {})
    const disabledSanitized = row.disabled === undefined ? undefined : sanitizeValue(row.disabled)
    const injectSanitized = row.inject === undefined ? undefined : sanitizeValue(row.inject)
    const interceptSanitized = row.intercept === undefined ? undefined : sanitizeValue(row.intercept)
    const isolateSanitized = row.isolate === undefined ? undefined : sanitizeValue(row.isolate)
    for (const aux of [disabledSanitized, injectSanitized, interceptSanitized, isolateSanitized]) {
      if (aux !== undefined) insertAuxRedactionCount += aux.redactions.length
    }
    inserts.push({
      id: row.id,
      name: row.name,
      config: sanitized.value,
      redacted: sanitized.redactions,
      ...(disabledSanitized === undefined ? {} : { disabled: disabledSanitized.value }),
      ...(row.group === true ? { group: true } : {}),
      ...(injectSanitized === undefined ? {} : { inject: injectSanitized.value }),
      ...(interceptSanitized === undefined ? {} : { intercept: interceptSanitized.value }),
      ...(isolateSanitized === undefined ? {} : { isolate: isolateSanitized.value }),
      portable: isPortablePluginName(row.name),
    })
  }

  const disabled = disabledRows.map((row) => {
    const sanitized = sanitizeValue(row.disabled)
    return {
      id: row.id,
      name: row.name ?? null,
      disabled: sanitized.value,
      redacted: sanitized.redactions,
    }
  })

  const configs = []
  if (configEditor !== undefined) {
    try {
      for (const item of configEditor.configuration()) {
        const id = item.entry?.options?.id
        const name = item.entry?.options?.name
        if (typeof id !== 'string' || id.length === 0) continue
        if (isSelfPackage(id) || isSelfPackage(name)) continue
        if (insertIds.has(id) || TRANSIENT_CONFIG_IDS.has(id)) continue
        if (isEmptyValue(item.override)) continue
        const sanitized = sanitizeValue(item.override)
        configs.push({
          id,
          name: typeof name === 'string' ? name : null,
          config: sanitized.value,
          redacted: sanitized.redactions,
        })
      }
    } catch (error) {
      warnings.push(`Cannot read plugin configuration: ${error.message}`)
    }
  } else {
    warnings.push('configEditor is unavailable; plugin configuration is not exported')
  }

  const settingsNamespaces = []
  if (settings !== undefined) {
    try {
      const describe = settings.describe({ redactSecrets: true })
      for (const descriptor of Array.isArray(describe) ? describe : []) {
        if (typeof descriptor?.ns !== 'string' || isSelfPackage(descriptor.ns)) continue
        if (insertIds.has(descriptor.ns) || TRANSIENT_CONFIG_IDS.has(descriptor.ns)) continue
        if (isEmptyValue(descriptor.user)) continue
        const sanitized = sanitizeValue(descriptor.user)
        settingsNamespaces.push({
          ns: descriptor.ns,
          user: sanitized.value,
          redacted: sanitized.redactions,
        })
      }
    } catch (error) {
      warnings.push(`Cannot read settings namespaces: ${error.message}`)
    }
  }

  const workspaces = []

  let skillSnapshot = { skills: [], warnings: [] }
  try {
    skillSnapshot = await collectSkills(homes)
    warnings.push(...skillSnapshot.warnings)
  } catch (error) {
    warnings.push(`Cannot read user skills: ${error.message}`)
  }

  let redactionCount = insertAuxRedactionCount
  for (const value of [...inserts, ...disabled, ...configs, ...settingsNamespaces]) {
    redactionCount += Array.isArray(value.redacted) ? value.redacted.length : 0
  }

  const snapshot = {
    format: FORMAT,
    version: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    source: {
      profile: manifest.profileName ?? process.env.DSH_PROFILE ?? basename(profile.dir),
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
    },
    profile: {
      name: manifest.profileName ?? process.env.DSH_PROFILE ?? basename(profile.dir),
      bundleOrder: manifest.bundleOrder,
      dependencies: manifest.dependencies,
      bundles,
      plugins,
      inserts,
      disabled,
      configs,
      settings: settingsNamespaces,
    },
    skills: { skills: skillSnapshot.skills },
    workspaces,
    excluded: [
      'credentials and API keys',
      'sessions, turns, goals, and schedule records',
      'attachments, caches, logs, and plugin runtime storage',
      'plugin source code and local link targets',
      'home-level cordis.patch.yml and machine-local .env',
    ],
    warnings,
  }

  const builtinBundles = bundles.filter((bundle) => bundle.builtIn === true).length
  const stats = {
    bundles: bundles.length,
    builtinBundles,
    thirdPartyBundles: bundles.length - builtinBundles,
    plugins: plugins.length,
    inserts: inserts.length,
    disabled: disabledRows.length,
    configs: configs.length,
    settings: settingsNamespaces.length,
    skills: skillSnapshot.skills.length,
    workspaces: 0,
    redactions: redactionCount,
  }
  return { snapshot, stats, warnings }
}
