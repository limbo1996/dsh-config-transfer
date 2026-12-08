import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const clientSource = await readFile(join(root, 'client.js'), 'utf8')

const Fragment = Symbol('Fragment')

function createClientHarness({ fetchImpl } = {}) {
  const states = []
  const refs = []
  const effects = []
  let stateIdx = 0
  let refIdx = 0
  let effectIdx = 0
  let mounted = false

  const intervals = new Map()
  let nextIntervalId = 1

  const React = {
    Fragment,
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true)
      return { type, props: { ...(props || {}), children: flat } }
    },
    useState(initial) {
      const idx = stateIdx++
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next
      }
      return [states[idx], setState]
    },
    useRef(initial) {
      const idx = refIdx++
      if (!(idx in refs)) {
        refs[idx] = { current: initial }
      }
      return refs[idx]
    },
    useEffect(fn, deps) {
      const idx = effectIdx++
      const prev = effects[idx]
      const changed =
        !prev ||
        deps === undefined ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        effects[idx] = { fn, deps, cleanup: prev?.cleanup, pending: true }
      }
    },
  }

  let loadedModule = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) {
          loadedModule = mod
        },
      },
    },
    fetch: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => ({ ok: true, state: { phase: 'idle' } }) })),
    setInterval(fn, ms) {
      const id = nextIntervalId++
      intervals.set(id, { fn, ms })
      return id
    },
    clearInterval(id) {
      intervals.delete(id)
    },
    setTimeout,
    clearTimeout,
    URL,
    Blob,
    document: {
      createElement() {
        return { click() {} }
      },
    },
    console,
  }

  vm.runInNewContext(clientSource, sandbox, { filename: 'client.js' })
  assert.ok(loadedModule && typeof loadedModule.factory === 'function', 'client.js should register module')

  const plugin = loadedModule.factory((id) => {
    if (id === 'react') return React
    throw new Error(`Unexpected require: ${id}`)
  })

  const locales = {}
  let registeredComponent = null
  const ctx = {
    effect(fn) {
      fn()
    },
    locale: {
      register(_ns, lang, dict) {
        locales[lang] = dict
      },
      bind(_ns) {
        return (key, vars) => {
          const dict = locales.en || {}
          let text = dict[key] ?? key
          if (vars) {
            for (const [k, v] of Object.entries(vars)) {
              text = text.replaceAll(`{${k}}`, String(v))
            }
          }
          return text
        }
      },
    },
    slots: {
      inject(_name, fn) {
        fn()
      },
      register(_meta, component) {
        registeredComponent = component
      },
    },
  }

  plugin.apply(ctx)
  assert.equal(typeof registeredComponent, 'function', 'ConfigSyncPage should be registered')

  const t = ctx.locale.bind('dsh-config-transfer')

  function expand(node) {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') {
      return expand(node.type(node.props))
    }
    return {
      ...node,
      props: {
        ...node.props,
        children: (node.props.children || []).map(expand),
      },
    }
  }

  function render() {
    stateIdx = 0
    refIdx = 0
    effectIdx = 0
    const rootEl = expand(React.createElement(registeredComponent, { t }))
    if (!mounted) mounted = true
    for (const eff of effects) {
      if (eff && eff.pending) {
        eff.pending = false
        if (typeof eff.cleanup === 'function') eff.cleanup()
        eff.cleanup = eff.fn()
      }
    }
    return rootEl
  }

  function unmount() {
    for (const eff of effects) {
      if (eff && typeof eff.cleanup === 'function') eff.cleanup()
    }
  }

  async function flushMicrotasks() {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve()
    }
  }

  async function tickInterval() {
    const active = [...intervals.values()]
    for (const entry of active) {
      await entry.fn()
    }
    await flushMicrotasks()
  }

  return {
    locales,
    t,
    render,
    unmount,
    flushMicrotasks,
    tickInterval,
    activeIntervalCount: () => intervals.size,
  }
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.props && Array.isArray(node.props.children)) {
    for (const child of node.props.children) findAll(child, predicate, out)
  }
  return out
}

function textContent(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textContent).join('')
  if (typeof node === 'object' && node.props && Array.isArray(node.props.children)) {
    return node.props.children.map(textContent).join('')
  }
  return ''
}

test('DetailList guards null/non-object items and renders both plan.conflicts and report.conflicts', async () => {
  const planResponse = {
    ok: true,
    plan: {
      summary: { bundlesToInstall: 1 },
      installs: [{ name: 'pkg-a', version: '1.2.3', spec: 'npm:pkg-a' }],
      conflicts: [
        null,
        undefined,
        { kind: 'insert', id: 'row-1', detail: 'Plugin name mismatch' },
        { kind: 'insert', id: 'row-2', reason: 'name-conflict' },
        42,
        'plain conflict note',
      ],
      warnings: [null, 'careful warning'],
    },
  }

  const stateResponse = {
    ok: true,
    state: {
      phase: 'done',
      report: {
        installed: [],
        failedInstalls: [],
        conflicts: [
          null,
          undefined,
          { kind: 'insert', id: 'mcp-server', reason: 'already-exists' },
        ],
        pending: { total: 0 },
      },
    },
  }

  const harness = createClientHarness({
    fetchImpl: async (url) => {
      if (url === '/api/dsh-config-transfer/state') {
        return { ok: true, status: 200, json: async () => stateResponse }
      }
      if (url === '/api/dsh-config-transfer/plan') {
        return { ok: true, status: 200, json: async () => planResponse }
      }
      throw new Error(`Unexpected fetch: ${url}`)
    },
  })

  // Initial mount loads state with report.conflicts
  harness.render()
  await harness.flushMicrotasks()
  const reportTree = harness.render()

  const reportDetails = findAll(reportTree, (n) => n.type === 'details')
  const reportConflictBlock = reportDetails.find((d) => textContent(d).includes('Conflicts (1)'))
  assert.ok(reportConflictBlock, 'report.conflicts should skip null/undefined and show count (1)')
  const reportConflictItems = findAll(reportConflictBlock, (n) => n.type === 'li')
  assert.equal(reportConflictItems.length, 1)
  assert.equal(textContent(reportConflictItems[0]), 'mcp-server — already-exists')

  // Trigger file selection to render PlanView with mixed conflicts
  const fileInput = findAll(reportTree, (n) => n.type === 'input' && n.props.type === 'file')[0]
  assert.ok(fileInput, 'file input should exist')
  fileInput.props.onChange({
    target: {
      files: [{ name: 'backup.json', size: 100, text: async () => '{}' }],
      value: 'backup.json',
    },
  })
  await harness.flushMicrotasks()
  const planTree = harness.render()

  const planDetails = findAll(planTree, (n) => n.type === 'details')
  const planConflictBlock = planDetails.find((d) => textContent(d).includes('Conflicts (4)'))
  assert.ok(planConflictBlock, 'plan.conflicts should skip null/undefined and show 4 valid items')
  const planConflictItems = findAll(planConflictBlock, (n) => n.type === 'li').map(textContent)
  assert.deepEqual(planConflictItems, [
    'row-1 — Plugin name mismatch',
    'row-2 — name-conflict',
    '42',
    'plain conflict note',
  ])

  const installBlock = planDetails.find((d) => textContent(d).includes('Install plugins (1)'))
  assert.ok(installBlock, 'installs DetailList should render')
  const installItems = findAll(installBlock, (n) => n.type === 'li').map(textContent)
  assert.deepEqual(installItems, ['pkg-a — @1.2.3 npm:pkg-a'])

  harness.unmount()
})

test('startPolling stops, unlocks UI, and informs user when host resets to idle without report', async () => {
  let pollCount = 0
  const harness = createClientHarness({
    fetchImpl: async (url) => {
      assert.equal(url, '/api/dsh-config-transfer/state')
      pollCount += 1
      if (pollCount === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            state: { phase: 'running', step: 1, total: 4, message: 'Installing plugins' },
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          state: {
            phase: 'idle',
            report: null,
            pending: { inserts: 0, configs: 0, settings: 0, rows: 0, total: 0 },
          },
        }),
      }
    },
  })

  harness.render()
  await harness.flushMicrotasks()
  const runningTree = harness.render()
  assert.equal(harness.activeIntervalCount(), 1, 'polling should be active while running')
  const runningButtons = findAll(runningTree, (n) => n.type === 'button')
  assert.ok(runningButtons.length > 0 && runningButtons.every((b) => b.props.disabled === true), 'buttons should be disabled while running')

  // Host restarts/reloads and /state returns idle
  await harness.tickInterval()
  const idleTree = harness.render()
  assert.equal(harness.activeIntervalCount(), 0, 'polling should stop when phase resets to idle')
  const unlockedButtons = findAll(idleTree, (n) => n.type === 'button')
  assert.ok(unlockedButtons.length > 0 && unlockedButtons.every((b) => !b.props.disabled), 'buttons should be unlocked after idle reset')

  const errorBanners = findAll(idleTree, (n) => n.props?.className?.includes('dsh-config-transfer-banner-error'))
  assert.equal(errorBanners.length, 1, 'should inform user that import was interrupted')
  assert.match(textContent(errorBanners[0]), /restarted or reloaded/i)

  harness.unmount()
})

test('startPolling stops and shows pending card when host resets to idle with pending items', async () => {
  let pollCount = 0
  const harness = createClientHarness({
    fetchImpl: async () => {
      pollCount += 1
      if (pollCount === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            state: { phase: 'running', step: 2, total: 4, message: 'Applying configs' },
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          state: {
            phase: 'idle',
            report: null,
            pending: { inserts: 1, configs: 2, settings: 0, rows: 0, total: 3 },
          },
        }),
      }
    },
  })

  harness.render()
  await harness.flushMicrotasks()
  harness.render()
  assert.equal(harness.activeIntervalCount(), 1)

  await harness.tickInterval()
  const idleTree = harness.render()
  assert.equal(harness.activeIntervalCount(), 0, 'polling should stop on idle with pending items')
  const buttons = findAll(idleTree, (n) => n.type === 'button')
  assert.ok(buttons.length > 0 && buttons.every((b) => !b.props.disabled), 'buttons should unlock')
  assert.ok(textContent(idleTree).includes('Remaining after restart'), 'pending card should be visible')
  const errorBanners = findAll(idleTree, (n) => n.props?.className?.includes('dsh-config-transfer-banner-error'))
  assert.equal(errorBanners.length, 0, 'should not show error banner when pending items explain the state')

  harness.unmount()
})

async function renderReport(report) {
  const harness = createClientHarness({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, state: { phase: 'done', report } }),
    }),
  })
  harness.render()
  await harness.flushMicrotasks()
  const tree = harness.render()
  harness.unmount()
  return tree
}

test('ReportView treats configsFailed, settingsFailed, and skills.failed as issues and renders skills.failed', async () => {
  const cases = [
    {
      label: 'configsFailed',
      report: { configsFailed: [{ name: 'plugin-a', error: 'schema mismatch' }], pending: { total: 0 } },
    },
    {
      label: 'settingsFailed',
      report: { settingsFailed: [{ ns: 'editor', error: 'readonly' }], pending: { total: 0 } },
    },
    {
      label: 'skills.failed',
      report: { skills: { written: [], skipped: [], failed: [{ name: 'bad-skill', reason: 'EACCES' }] }, pending: { total: 0 } },
    },
  ]

  for (const { label, report } of cases) {
    const tree = await renderReport(report)
    const errorBanners = findAll(tree, (n) => n.props?.className?.includes('dsh-config-transfer-banner-error'))
    const successBanners = findAll(tree, (n) => n.props?.className?.includes('dsh-config-transfer-banner-success'))
    assert.equal(errorBanners.length, 1, `${label} must trigger error banner`)
    assert.equal(successBanners.length, 0, `${label} must not show success banner`)
    assert.equal(textContent(errorBanners[0]), 'Import finished with issues')

    if (label === 'skills.failed') {
      const details = findAll(tree, (n) => n.type === 'details')
      const skillFailBlock = details.find((d) => textContent(d).includes('Skill failures (1)'))
      assert.ok(skillFailBlock, 'skills.failed DetailList should be rendered')
      assert.equal(skillFailBlock.props.open, true, 'skills.failed DetailList should be expanded')
      const items = findAll(skillFailBlock, (n) => n.type === 'li').map(textContent)
      assert.deepEqual(items, ['bad-skill — EACCES'])
    }
  }

  const cleanTree = await renderReport({ pending: { total: 0 } })
  assert.equal(
    findAll(cleanTree, (n) => n.props?.className?.includes('dsh-config-transfer-banner-success')).length,
    1,
    'clean report should show success banner',
  )
})

test('ReportView shows both issues banner and restart notice when restartRequired and hasIssues are both true', async () => {
  const tree = await renderReport({
    restartRequired: true,
    failedInstalls: [{ name: 'pkg-missing', error: '404 Not Found' }],
    skills: { written: [], skipped: [], failed: [{ name: 's1', reason: 'disk full' }] },
    pending: { total: 1 },
  })

  const errorBanners = findAll(tree, (n) => n.props?.className?.includes('dsh-config-transfer-banner-error'))
  const warnBanners = findAll(tree, (n) => n.props?.className?.includes('dsh-config-transfer-banner-warn'))
  const successBanners = findAll(tree, (n) => n.props?.className?.includes('dsh-config-transfer-banner-success'))

  assert.equal(errorBanners.length, 1, 'issues banner must not be suppressed by restartRequired')
  assert.equal(warnBanners.length, 1, 'restart banner must still be shown')
  assert.equal(successBanners.length, 0, 'success banner must not be shown')
  assert.equal(textContent(errorBanners[0]), 'Import finished with issues')
  assert.match(textContent(warnBanners[0]), /Restart required/)
})
