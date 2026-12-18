/**
 * Execute a reviewed import plan.
 *
 * Order matters: install packages first, write structural insert rows next,
 * then apply row enablement and configuration, and finally user skills.
 * Anything that cannot be applied yet is left in the durable pending queue.
 */

import { setTimeout as delay } from 'node:timers/promises'
import { applyInsertRows, commitPatchDocument, loadPatchDocument, patchInsertRows } from './patch.js'
import { applySkills } from './skills.js'
import { isDeepStrictEqual } from 'node:util'
import { preserveSecretFields, restoreRedacted } from './sanitize.js'
import { SANITIZED_INSERT_ROW, restoreInsertRow } from './plan.js'
import { clearPending, pendingCounts, readPending, writePending } from './pending.js'

const READINESS_POLL_INTERVAL_MS = 100
const READINESS_POLL_TIMEOUT_MS = 1200

async function waitForReadiness({
  pluginManager,
  configEditor,
  settings,
  rows = [],
  configs = [],
  settingsTargets = [],
  intervalMs = READINESS_POLL_INTERVAL_MS,
  timeoutMs = READINESS_POLL_TIMEOUT_MS,
}) {
  const checkRows = rows.length > 0 && typeof pluginManager?.listPlugins === 'function'
  const checkConfigs = configs.length > 0 && configEditor !== undefined
  const checkSettings = settingsTargets.length > 0 && settings !== undefined
  if (!checkRows && !checkConfigs && !checkSettings) return

  const isReady = async () => {
    if (checkRows) {
      try {
        const plugins = await pluginManager.listPlugins()
        const entryIds = new Set()
        const patchIds = new Set()
        const moduleNames = new Set()
        for (const plugin of Array.isArray(plugins) ? plugins : []) {
          if (typeof plugin?.entryId === 'string') entryIds.add(plugin.entryId)
          if (typeof plugin?.patchId === 'string') patchIds.add(plugin.patchId)
          if (typeof plugin?.moduleName === 'string') moduleNames.add(plugin.moduleName)
        }
        for (const row of rows) {
          const matched =
            (typeof row?.entryId === 'string' && entryIds.has(row.entryId)) ||
            (typeof row?.patchId === 'string' && patchIds.has(row.patchId)) ||
            (typeof row?.moduleName === 'string' && moduleNames.has(row.moduleName))
          if (!matched) return false
        }
      } catch {
        return false
      }
    }
    if (checkConfigs) {
      try {
        const index = indexConfiguration(configEditor)
        for (const config of configs) {
          if (findEntry(index, config.id, config.name) === undefined) return false
        }
      } catch {
        return false
      }
    }
    if (checkSettings) {
      try {
        const descriptors = settings.describe({ redactSecrets: false })
        const namespaces = new Set(
          (Array.isArray(descriptors) ? descriptors : [])
            .map((item) => item?.ns)
            .filter((ns) => typeof ns === 'string'),
        )
        for (const target of settingsTargets) {
          if (!namespaces.has(target.ns)) return false
        }
      } catch {
        return false
      }
    }
    return true
  }

  const deadline = Date.now() + timeoutMs
  while (true) {
    if (await isReady()) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    await delay(Math.min(intervalMs, remaining))
  }
}

function isTransientError(error) {
  const message = error instanceof Error ? error.message : String(error)
  return /no longer available|changed during reload|no longer active|not[- ]active|not[- ]loaded|waiting for|not[- ]found|unknown[- ]plugin|no[- ]such[- ]entry/iu.test(
    message,
  )
}

function isTransientFailure(failure) {
  if (failure === undefined || failure === null) return false
  return (
    (typeof failure.code === 'string' && isTransientError(failure.code)) ||
    (typeof failure.diagnostic === 'string' && isTransientError(failure.diagnostic))
  )
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function describeChange(result) {
  if (result === undefined || result === null) return 'applied'
  if (result.application === 'failed') return 'failed'
  if (result.application === 'overridden') return 'overridden'
  if (result.application === 'restart-required') return 'restart-required'
  if (result.application === 'cancelled') return 'cancelled'
  return 'applied'
}

function describeFailure(result) {
  if (result?.error === undefined || result.error === null) return undefined
  return {
    code: result.error.code ?? 'failed',
    diagnostic: result.error.diagnostic ?? null,
  }
}

function mergePending(...queues) {
  const merged = { inserts: [], configs: [], settings: [], rows: [] }
  for (const queue of queues) {
    if (queue === undefined || queue === null) continue
    if (Array.isArray(queue.inserts)) merged.inserts.push(...queue.inserts)
    if (Array.isArray(queue.configs)) merged.configs.push(...queue.configs)
    if (Array.isArray(queue.settings)) merged.settings.push(...queue.settings)
    if (Array.isArray(queue.rows)) merged.rows.push(...queue.rows)
  }
  return merged
}

function dedupe(list, keyOf) {
  const map = new Map()
  for (const item of list) {
    const key = keyOf(item)
    if (key === undefined) continue
    map.set(key, item)
  }
  return [...map.values()]
}

function configPendingKey(config) {
  if (typeof config?.id === 'string') return config.id
  if (typeof config?.name === 'string') return `name:${config.name}`
  return undefined
}

function rowPendingKey(row) {
  if (typeof row?.patchId === 'string') return row.patchId
  if (typeof row?.moduleName === 'string') return `module:${row.moduleName}`
  return undefined
}

function compactPending(pending) {
  return {
    inserts: dedupe(pending.inserts, (row) => (typeof row?.id === 'string' ? row.id : undefined)),
    configs: dedupe(pending.configs, configPendingKey),
    settings: dedupe(pending.settings, (setting) => (typeof setting?.ns === 'string' ? setting.ns : undefined)),
    rows: dedupe(pending.rows, rowPendingKey),
  }
}

function indexConfiguration(configEditor) {
  const items = configEditor.configuration().map((item) => ({
    entry: item.entry,
    id: item.entry?.options?.id,
    name: item.entry?.options?.name,
    override: item.override,
  }))
  const byId = new Map(items.filter((item) => typeof item.id === 'string').map((item) => [item.id, item]))
  const byName = new Map()
  const duplicates = new Set()
  for (const item of items) {
    if (typeof item.name !== 'string') continue
    if (byName.has(item.name)) duplicates.add(item.name)
    else byName.set(item.name, item)
  }
  for (const duplicate of duplicates) byName.delete(duplicate)
  return { items, byId, byName }
}

function findEntry(index, id, name) {
  if (typeof id === 'string') {
    const byId = index.byId.get(id)
    if (byId !== undefined) return byId
  }
  if (typeof name === 'string') return index.byName.get(name)
  return undefined
}

function sanitizeInsertForPending(row) {
  if (row !== null && typeof row === 'object' && row[SANITIZED_INSERT_ROW] !== undefined) {
    return row[SANITIZED_INSERT_ROW]
  }
  return row
}

async function applyInsertBatch(ctx, profile, rows) {
  if (rows.length === 0) return { changed: 0, conflicts: [], live: false }
  const document = await loadPatchDocument(profile.patchPath)
  const existingRows = await patchInsertRows(document)
  const existingById = new Map(existingRows.map((row) => [row.id, row]))
  const resolvedRows = rows.map((row) => {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string') return row
    const existingPatchRow = existingById.get(row.id)
    if (existingPatchRow === undefined) return row
    if (existingPatchRow.name !== row.name) return row
    if ((existingPatchRow.group === true) !== (row.group === true)) return row
    return restoreInsertRow(row, existingPatchRow)
  })
  const result = await applyInsertRows(document, resolvedRows)
  if (result.changed === 0) return { changed: 0, conflicts: result.conflicts, live: false }
  const committed = await commitPatchDocument(ctx, profile.patchPath, document)
  return { changed: result.changed, conflicts: result.conflicts, live: committed.live }
}

async function applyPendingConfig(configEditor, config) {
  let index
  try {
    index = indexConfiguration(configEditor)
  } catch (error) {
    return { status: 'pending', reason: errorText(error) }
  }
  const entry = findEntry(index, config.id, config.name)
  if (entry === undefined) return { status: 'pending', reason: 'entry-not-live' }
  const currentOverride = entry.override ?? {}
  const next = preserveSecretFields(
    restoreRedacted(config.config ?? {}, Array.isArray(config.redacted) ? config.redacted : [], currentOverride),
    currentOverride,
  )
  if (isDeepStrictEqual(next, currentOverride)) return { status: 'applied', changed: false }
  try {
    await configEditor.edit(entry.entry, () => structuredClone(next))
    return { status: 'applied', changed: true }
  } catch (error) {
    return {
      status: isTransientError(error) ? 'pending' : 'failed',
      reason: errorText(error),
    }
  }
}

async function applyPendingSetting(settings, setting) {
  let descriptors
  try {
    descriptors = settings.describe({ redactSecrets: false })
  } catch (error) {
    return { status: 'pending', reason: errorText(error) }
  }
  const descriptor = (Array.isArray(descriptors) ? descriptors : []).find(
    (item) => item?.ns === setting.ns,
  )
  if (descriptor === undefined) return { status: 'pending', reason: 'namespace-not-live' }
  const current = descriptor.user !== null && typeof descriptor.user === 'object' ? descriptor.user : {}
  const next = preserveSecretFields(
    structuredClone(
      restoreRedacted(setting.user ?? {}, Array.isArray(setting.redacted) ? setting.redacted : [], current),
    ),
    current,
  )
  if (isDeepStrictEqual(next, current)) return { status: 'applied', changed: false }
  try {
    await settings.update(setting.ns, structuredClone(next), descriptor.revision)
    return { status: 'applied', changed: true }
  } catch (error) {
    return {
      status: isTransientError(error) ? 'pending' : 'failed',
      reason: errorText(error),
    }
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

async function indexPlugins(pluginManager) {
  const byPatchId = new Map()
  const byModule = new Map()
  if (typeof pluginManager?.listPlugins !== 'function') return { byPatchId, byModule }
  try {
    const plugins = await pluginManager.listPlugins()
    const duplicateModules = new Set()
    for (const plugin of Array.isArray(plugins) ? plugins : []) {
      if (plugin === null || typeof plugin !== 'object') continue
      const entryId = nonEmptyString(plugin.entryId)
      const patchId = nonEmptyString(plugin.patchId)
      if (entryId === undefined && patchId === undefined) continue
      if (patchId !== undefined) byPatchId.set(patchId, plugin)
      const moduleName = nonEmptyString(plugin.moduleName)
      if (moduleName !== undefined) {
        if (byModule.has(moduleName)) duplicateModules.add(moduleName)
        else byModule.set(moduleName, plugin)
      }
    }
    for (const name of duplicateModules) byModule.delete(name)
    return { byPatchId, byModule }
  } catch {
    return { byPatchId, byModule }
  }
}

async function applyPendingRow(pluginManager, row, pluginIndex) {
  const index = pluginIndex ?? (await indexPlugins(pluginManager))
  const rowPatchId = nonEmptyString(row?.patchId)
  const rowModuleName = nonEmptyString(row?.moduleName)
  let matched = rowPatchId !== undefined ? index.byPatchId.get(rowPatchId) : undefined
  if (matched === undefined && rowModuleName !== undefined) {
    matched = index.byModule.get(rowModuleName)
  }
  const targetId =
    nonEmptyString(matched?.entryId) ??
    nonEmptyString(matched?.patchId) ??
    nonEmptyString(row?.entryId) ??
    rowPatchId
  if (targetId === undefined) {
    if (rowModuleName === undefined) {
      return { status: 'failed', reason: 'row-not-addressable' }
    }
    return { status: 'pending', reason: 'row-not-live' }
  }
  try {
    const result = await pluginManager.setPluginEnabled(targetId, row.enabled === true)
    const outcome = describeChange(result)
    if (outcome === 'failed') {
      const failure = describeFailure(result)
      if (isTransientFailure(failure)) {
        return { status: 'pending', reason: failure?.diagnostic ?? failure?.code ?? 'row-not-live' }
      }
      return { status: 'failed', reason: failure?.diagnostic ?? failure?.code ?? 'failed' }
    }
    return { status: 'applied', changed: result?.changed !== false, outcome }
  } catch (error) {
    return {
      status: isTransientError(error) ? 'pending' : 'failed',
      reason: errorText(error),
    }
  }
}

/**
 * Attempt every queued action once. Used at activation and after a reload.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ dshHome: string, agentsHome: string }} homes
 * @param {{ resetAttempts?: boolean }} [options]
 */
export async function retryPending(ctx, homes, options = {}) {
  const details = {
    insertsWritten: [],
    conflicts: [],
    rowChanges: [],
    configsApplied: [],
    configsFailed: [],
    settingsApplied: [],
    settingsFailed: [],
    warnings: [],
  }
  const existing = await readPending(homes)
  if (existing === undefined) return { pending: undefined, applied: 0, failed: 0, restartRequired: false, details }
  const attempts = options.resetAttempts === true ? 0 : (existing.attempts ?? 0) + 1
  if (attempts > 8) return { pending: existing, applied: 0, failed: 0, suspended: true, restartRequired: false, details }

  const remaining = { inserts: [], configs: [], settings: [], rows: [] }
  let applied = 0
  let failed = 0
  let restartRequired = false

  const profile = ctx.get('profileContext')
  if (existing.inserts.length > 0 && profile !== undefined) {
    try {
      const result = await applyInsertBatch(ctx, profile, existing.inserts)
      applied += result.changed
      failed += result.conflicts.length
      if (result.changed > 0) {
        details.insertsWritten.push(
          ...existing.inserts
            .filter((row) => result.conflicts.every((conflict) => conflict.id !== row.id))
            .map((row) => ({ id: row.id, name: row.name })),
        )
      }
      details.conflicts.push(...result.conflicts.map((conflict) => ({ kind: 'insert', ...conflict })))
      if (!result.live && result.changed > 0) restartRequired = true
    } catch (error) {
      remaining.inserts = existing.inserts
    }
  } else {
    remaining.inserts = existing.inserts
  }

  const pluginManager = ctx.get('pluginManager')
  if (existing.rows.length > 0 && pluginManager !== undefined) {
    const pluginIndex = await indexPlugins(pluginManager)
    for (const row of existing.rows) {
      const result = await applyPendingRow(pluginManager, row, pluginIndex)
      if (result.status === 'applied') {
        applied += 1
        details.rowChanges.push({ ...row, outcome: result.outcome })
        if (result.outcome === 'restart-required') restartRequired = true
        else if (result.outcome === 'overridden') {
          details.warnings.push(`Plugin ${row.moduleName ?? row.patchId ?? 'unknown'} is overridden by a higher layer`)
        }
      } else if (result.status === 'failed') {
        failed += 1
        details.rowChanges.push({ ...row, outcome: 'failed', error: result.reason ?? 'failed' })
        details.warnings.push(`Plugin ${row.moduleName ?? row.patchId ?? 'unknown'} could not be toggled`)
      } else {
        remaining.rows.push(row)
      }
    }
  } else {
    remaining.rows = existing.rows
  }

  const configEditor = ctx.get('configEditor')
  if (existing.configs.length > 0 && configEditor !== undefined) {
    for (const config of existing.configs) {
      try {
        const result = await applyPendingConfig(configEditor, config)
        if (result.status === 'applied') {
          applied += 1
          details.configsApplied.push({ id: config.id, name: config.name, changed: result.changed === true })
        } else if (result.status === 'failed') {
          failed += 1
          details.configsFailed.push({ id: config.id, name: config.name, error: result.reason ?? 'failed' })
        } else {
          remaining.configs.push(config)
        }
      } catch {
        remaining.configs.push(config)
      }
    }
  } else {
    remaining.configs = existing.configs
  }

  const settings = ctx.get('settings')
  if (existing.settings.length > 0 && settings !== undefined) {
    for (const setting of existing.settings) {
      try {
        const result = await applyPendingSetting(settings, setting)
        if (result.status === 'applied') {
          applied += 1
          details.settingsApplied.push({ ns: setting.ns, changed: result.changed === true })
        } else if (result.status === 'failed') {
          failed += 1
          details.settingsFailed.push({ ns: setting.ns, error: result.reason ?? 'failed' })
        } else {
          remaining.settings.push(setting)
        }
      } catch {
        remaining.settings.push(setting)
      }
    }
  } else {
    remaining.settings = existing.settings
  }

  const compacted = compactPending(remaining)
  const counts = pendingCounts(compacted)
  if (counts.total === 0) {
    await clearPending(homes)
    return { pending: undefined, applied, failed, total: 0, restartRequired, details }
  }
  const nextAttempts = applied > 0 ? 0 : attempts
  await writePending(homes, { ...compacted, attempts: nextAttempts })
  return { pending: { ...compacted, attempts: nextAttempts }, applied, failed, total: counts.total, restartRequired, details }
}

/**
 * Execute a plan.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ dshHome: string, agentsHome: string }} homes
 * @param {Awaited<ReturnType<import('./plan.js').buildPlan>>} built
 * @param {(progress: { step: number, total: number, message: string }) => void} progress
 */
export async function runImport(ctx, homes, built, progress) {
  const { actions, input } = built
  const report = {
    installed: [],
    failedInstalls: [],
    bundleChanges: [],
    rowChanges: [],
    insertsWritten: [],
    configsApplied: [],
    configsFailed: [],
    settingsApplied: [],
    settingsFailed: [],
    skills: { written: [], skipped: [], failed: [] },
    pending: { inserts: 0, configs: 0, settings: 0, rows: 0, total: 0 },
    manual: [...(built.display?.manual ?? [])],
    conflicts: [...(built.display?.conflicts ?? [])],
    warnings: [...(built.display?.warnings ?? [])],
    restartRequired: false,
    source: built.display?.source ?? {},
  }

  const total =
    actions.installs.length +
    actions.enableBundles.length +
    actions.disableBundles.length +
    (actions.inserts.length > 0 ? 1 : 0) +
    actions.enableRows.length +
    actions.disableRows.length +
    actions.configs.length +
    actions.settings.length +
    actions.skills.length +
    1
  let step = 0
  const tick = (message) => {
    step += 1
    progress({ step, total, message })
  }

  const pluginManager = ctx.get('pluginManager')
  const configEditor = ctx.get('configEditor')
  const settings = ctx.get('settings')
  const profile = ctx.get('profileContext')
  if (profile === undefined) throw new Error('profileContext is unavailable in this composition')

  const pending = mergePending(actions.pending)

  // 1. Installs -------------------------------------------------------------
  if (actions.installs.length > 0 && pluginManager === undefined) {
    report.failedInstalls.push({
      name: '*',
      error: 'pluginManager-unavailable',
      diagnostic: 'This composition cannot install plugins.',
    })
  }
  for (const install of actions.installs) {
    if (pluginManager === undefined) break
    tick(`Installing ${install.name}@${install.version ?? 'latest'}`)
    try {
      const result = await pluginManager.installBundle(install.spec, {
        enabled: install.enabled !== false,
        saveExact: true,
      })
      const outcome = describeChange(result)
      if (outcome === 'failed') {
        const failure = describeFailure(result)
        const errorCode = failure?.code ?? 'failed'
        report.failedInstalls.push({
          name: install.name,
          error: errorCode,
          diagnostic: failure?.diagnostic ?? null,
        })
        if (errorCode === 'incompatible-version') {
          report.manual.push({
            kind: 'install',
            name: install.name,
            detail: `Plugin ${install.name} does not declare compatibility with this DSH version. Update the plugin or grant a version exemption in DSH Plugin Manager (dsh plugin allow-version ${install.name}).`,
          })
        }
      } else {
        report.installed.push({
          name: install.name,
          spec: install.spec,
          version: result?.version ?? install.version ?? null,
          application: outcome,
          warnings: Array.isArray(result?.warnings) ? result.warnings : [],
        })
      }
      if (outcome === 'restart-required') report.restartRequired = true
      if (Array.isArray(result?.pendingBuilds) && result.pendingBuilds.length > 0) {
        report.manual.push({
          kind: 'build-approval',
          name: install.name,
          detail: `Build scripts need approval: ${result.pendingBuilds.join(', ')}`,
        })
      }
    } catch (error) {
      report.failedInstalls.push({ name: install.name, error: errorText(error), diagnostic: null })
      if (error?.code === 'incompatible-version') {
        report.manual.push({
          kind: 'install',
          name: install.name,
          detail: `Plugin ${install.name} does not declare compatibility with this DSH version. Update the plugin or grant a version exemption in DSH Plugin Manager (dsh plugin allow-version ${install.name}).`,
        })
      }
    }
  }
  if (report.installed.length > 0) {
    await waitForReadiness({
      pluginManager,
      configEditor,
      settings,
      rows: [...actions.enableRows, ...actions.disableRows, ...pending.rows],
      configs: [...actions.configs, ...pending.configs],
      settingsTargets: [...actions.settings, ...pending.settings],
    })
  }

  // 2. Bundle enablement ----------------------------------------------------
  if (pluginManager !== undefined) {
    for (const name of actions.enableBundles) {
      tick(`Enabling bundle ${name}`)
      try {
        const result = await pluginManager.setBundleEnabled(name, true)
        const outcome = describeChange(result)
        report.bundleChanges.push({ name, enabled: true, outcome })
        if (result?.application === 'restart-required') report.restartRequired = true
        if (outcome === 'failed') {
          report.warnings.push(`Bundle ${name} could not be enabled`)
        } else if (outcome === 'overridden') {
          report.warnings.push(`Bundle ${name} is overridden by a higher layer`)
        }
      } catch (error) {
        report.warnings.push(`Cannot enable bundle ${name}: ${errorText(error)}`)
      }
    }
    for (const name of actions.disableBundles) {
      tick(`Disabling bundle ${name}`)
      try {
        const result = await pluginManager.setBundleEnabled(name, false)
        const outcome = describeChange(result)
        report.bundleChanges.push({ name, enabled: false, outcome })
        if (result?.application === 'restart-required') report.restartRequired = true
        if (outcome === 'failed') {
          report.warnings.push(`Bundle ${name} could not be disabled`)
        } else if (outcome === 'overridden') {
          report.warnings.push(`Bundle ${name} is overridden by a higher layer`)
        }
      } catch (error) {
        report.warnings.push(`Cannot disable bundle ${name}: ${errorText(error)}`)
      }
    }
  }

  // 3. Structural insert rows ----------------------------------------------
  if (actions.inserts.length > 0) {
    tick(`Writing ${actions.inserts.length} inserted plugin entr${actions.inserts.length === 1 ? 'y' : 'ies'}`)
    try {
      const result = await applyInsertBatch(ctx, profile, actions.inserts)
      report.insertsWritten = actions.inserts
        .filter((row) => result.conflicts.every((conflict) => conflict.id !== row.id))
        .map((row) => ({ id: row.id, name: row.name }))
      report.conflicts.push(...result.conflicts.map((conflict) => ({ kind: 'insert', ...conflict })))
      if (!result.live && result.changed > 0) report.restartRequired = true
      if (result.changed > 0 && result.live) {
        await waitForReadiness({
          pluginManager,
          configEditor,
          settings,
          rows: [...actions.enableRows, ...actions.disableRows, ...pending.rows],
          configs: [...actions.configs, ...pending.configs],
          settingsTargets: [...actions.settings, ...pending.settings],
        })
      }
    } catch (error) {
      pending.inserts.push(...actions.inserts.map(sanitizeInsertForPending))
      report.warnings.push(`Cannot write inserted plugin entries: ${errorText(error)}`)
    }
  }

  // 4. Row enablement -------------------------------------------------------
  if (pluginManager !== undefined) {
    for (const row of [...actions.enableRows, ...actions.disableRows]) {
      tick(`${row.enabled ? 'Enabling' : 'Disabling'} plugin ${row.moduleName}`)
      try {
        const result = await pluginManager.setPluginEnabled(nonEmptyString(row.entryId) ?? row.patchId, row.enabled)
        const outcome = describeChange(result)
        report.rowChanges.push({ ...row, outcome })
        if (result?.application === 'restart-required') report.restartRequired = true
        if (outcome === 'failed') {
          report.warnings.push(`Plugin ${row.moduleName} could not be toggled`)
        } else if (outcome === 'overridden') {
          report.warnings.push(`Plugin ${row.moduleName} is overridden by a higher layer`)
        }
      } catch (error) {
        pending.rows.push(row)
        report.warnings.push(`Cannot change ${row.moduleName}: ${errorText(error)}`)
      }
    }
  } else {
    pending.rows.push(...actions.enableRows, ...actions.disableRows)
  }

  // 5. Configuration --------------------------------------------------------
  if (actions.configs.length > 0 && configEditor !== undefined) {
    let index
    try {
      index = indexConfiguration(configEditor)
    } catch (error) {
      pending.configs.push(...actions.configs)
      report.warnings.push(`Cannot read current configuration: ${errorText(error)}`)
    }
    if (index !== undefined) {
      for (const config of actions.configs) {
        tick(`Applying settings for ${config.name ?? config.id}`)
        const entry = findEntry(index, config.id, config.name)
        if (entry === undefined) {
          pending.configs.push(config)
          continue
        }
        const currentOverride = entry.override ?? {}
        const next = preserveSecretFields(
          restoreRedacted(
            config.config ?? {},
            Array.isArray(config.redacted) ? config.redacted : [],
            currentOverride,
          ),
          currentOverride,
        )
        if (isDeepStrictEqual(next, currentOverride)) {
          report.configsApplied.push({ id: config.id, name: config.name, changed: false })
          continue
        }
        try {
          await configEditor.edit(entry.entry, () => structuredClone(next))
          report.configsApplied.push({ id: config.id, name: config.name, changed: true })
        } catch (error) {
          if (isTransientError(error)) {
            pending.configs.push(config)
            try {
              index = indexConfiguration(configEditor)
            } catch (indexError) {
              index = { items: [], byId: new Map(), byName: new Map() }
              report.warnings.push(`Cannot refresh configuration during reload: ${errorText(indexError)}`)
            }
          } else {
            report.configsFailed.push({ id: config.id, name: config.name, error: errorText(error) })
          }
        }
      }
    }
  } else if (actions.configs.length > 0) {
    pending.configs.push(...actions.configs)
    report.warnings.push('configEditor is unavailable; configuration was queued for later')
  }

  // 6. Settings namespaces --------------------------------------------------
  if (actions.settings.length > 0 && settings !== undefined) {
    for (const setting of actions.settings) {
      tick(`Applying settings namespace ${setting.ns}`)
      try {
        const result = await applyPendingSetting(settings, setting)
        if (result.status === 'applied') {
          report.settingsApplied.push({ ns: setting.ns, changed: result.changed === true })
        } else if (result.status === 'pending') {
          pending.settings.push(setting)
        } else {
          report.settingsFailed.push({ ns: setting.ns, error: result.reason ?? 'failed' })
        }
      } catch (error) {
        if (isTransientError(error)) pending.settings.push(setting)
        else report.settingsFailed.push({ ns: setting.ns, error: errorText(error) })
      }
    }
  } else if (actions.settings.length > 0) {
    pending.settings.push(...actions.settings)
    report.warnings.push('settings service is unavailable; settings namespaces were queued for later')
  }

  // 7. Skills ---------------------------------------------------------------
  if (actions.skills.length > 0) {
    tick(`Importing ${actions.skills.length} user skill${actions.skills.length === 1 ? '' : 's'}`)
    try {
      report.skills = await applySkills(homes, actions.skills)
    } catch (error) {
      report.skills.failed.push({ name: '*', reason: errorText(error) })
    }
  }

  // 8. Persist anything still queued ---------------------------------------
  const existingPending = await readPending(homes)
  const appliedInsertIds = new Set(report.insertsWritten.map((row) => row.id))
  const appliedRowPatchIds = new Set(
    report.rowChanges
      .filter((row) => row.outcome !== 'failed' && typeof row.patchId === 'string')
      .map((row) => row.patchId),
  )
  const appliedRowModules = new Set(
    report.rowChanges
      .filter((row) => row.outcome !== 'failed' && typeof row.moduleName === 'string')
      .map((row) => row.moduleName),
  )
  const appliedConfigIds = new Set(report.configsApplied.filter((c) => typeof c.id === 'string').map((c) => c.id))
  const appliedConfigNames = new Set(report.configsApplied.filter((c) => typeof c.name === 'string').map((c) => c.name))
  const appliedSettingNs = new Set(report.settingsApplied.map((s) => s.ns))

  const carriedPending = existingPending
    ? {
        inserts: existingPending.inserts.filter((row) => !appliedInsertIds.has(row?.id)),
        rows: existingPending.rows.filter(
          (row) =>
            !(typeof row?.patchId === 'string' && appliedRowPatchIds.has(row.patchId)) &&
            !(typeof row?.moduleName === 'string' && appliedRowModules.has(row.moduleName)),
        ),
        configs: existingPending.configs.filter(
          (config) =>
            !(typeof config?.id === 'string' && appliedConfigIds.has(config.id)) &&
            !(typeof config?.name === 'string' && appliedConfigNames.has(config.name)),
        ),
        settings: existingPending.settings.filter((setting) => !appliedSettingNs.has(setting?.ns)),
      }
    : undefined

  const compacted = compactPending(mergePending(carriedPending, pending))
  const counts = pendingCounts(compacted)
  tick('Finishing')
  if (counts.total > 0) {
    await writePending(homes, { ...compacted, attempts: 0 })
    // Give HMR one chance to publish entries the import just created, then
    // apply whatever is now reachable. Anything left stays queued for restart.
    const retried = await retryPending(ctx, homes, { resetAttempts: true }).catch(() => undefined)
    if (retried === undefined) {
      report.pending = counts
    } else {
      if (retried.details) {
        report.insertsWritten.push(...retried.details.insertsWritten)
        report.conflicts.push(...retried.details.conflicts)
        report.rowChanges.push(...retried.details.rowChanges)
        report.configsApplied.push(...retried.details.configsApplied)
        report.configsFailed.push(...retried.details.configsFailed)
        report.settingsApplied.push(...retried.details.settingsApplied)
        report.settingsFailed.push(...retried.details.settingsFailed)
        report.warnings.push(...retried.details.warnings)
      }
      if (retried.restartRequired) report.restartRequired = true
      if (retried.pending === undefined) {
        report.pending = { inserts: 0, configs: 0, settings: 0, rows: 0, total: 0 }
      } else {
        report.pending = pendingCounts(retried.pending)
      }
    }
    report.restartRequired = report.pending.total > 0 || report.restartRequired
  } else {
    await clearPending(homes)
    report.pending = counts
  }

  report.exportedAt = input.source?.exportedAt ?? null
  return report
}
