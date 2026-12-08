import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MAX_EXPORT_SKILLS_BYTES, MAX_SKILL_FILES, MAX_SKILL_FILE_BYTES } from '../lib/constants.js'
import { applySkills, collectSkills } from '../lib/skills.js'

test('skills round-trip into an empty user root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-skills-'))
  const source = join(root, 'source')
  const dshHome = join(source, 'dsh')
  const agentsHome = join(source, 'agents')
  const target = join(root, 'target')
  await mkdir(join(dshHome, 'skills', 'keeper'), { recursive: true })
  await writeFile(join(dshHome, 'skills', 'keeper', 'SKILL.md'), '# keeper\n')
  await mkdir(join(agentsHome, 'skills'), { recursive: true })
  await writeFile(join(agentsHome, 'skills', 'flat.md'), '# flat\n')
  try {
    const collected = await collectSkills({ dshHome, agentsHome })
    assert.equal(collected.skills.length, 2)
    assert.equal(collected.skills.find((skill) => skill.name === 'keeper').kind, 'bundle')

    const targetDsh = join(target, 'dsh')
    const targetAgents = join(target, 'agents')
    const report = await applySkills({ dshHome: targetDsh, agentsHome: targetAgents }, collected.skills)
    assert.equal(report.written.length, 2)
    assert.equal(await readFile(join(targetDsh, 'skills', 'keeper', 'SKILL.md'), 'utf8'), '# keeper\n')
    assert.equal(await readFile(join(targetAgents, 'skills', 'flat.md'), 'utf8'), '# flat\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('skills are never overwritten', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-skills-'))
  const dshHome = join(root, 'dsh')
  await mkdir(join(dshHome, 'skills', 'keeper'), { recursive: true })
  await writeFile(join(dshHome, 'skills', 'keeper', 'SKILL.md'), '# local\n')
  try {
    const report = await applySkills(
      { dshHome, agentsHome: join(root, 'agents') },
      [
        {
          root: 'dsh',
          name: 'keeper',
          kind: 'bundle',
          files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# imported\n' }],
        },
      ],
    )
    assert.equal(report.skipped.length, 1)
    assert.equal(await readFile(join(dshHome, 'skills', 'keeper', 'SKILL.md'), 'utf8'), '# local\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('unsafe skill names and paths are refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-skills-'))
  try {
    const report = await applySkills(
      { dshHome: root, agentsHome: join(root, 'agents') },
      [
        { root: 'dsh', name: '../evil', kind: 'file', files: [{ path: 'x.md', content: 'x' }] },
        { root: 'dsh', name: 'ok', kind: 'bundle', files: [{ path: '../escape', content: 'x' }] },
      ],
    )
    assert.equal(report.written.length, 0)
    assert.equal(report.failed.length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('collectSkills strips .md case-insensitively and skips unsupported names with warnings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-skills-names-'))
  const source = join(root, 'source')
  const dshHome = join(source, 'dsh')
  const agentsHome = join(source, 'agents')
  const target = join(root, 'target')
  await mkdir(join(dshHome, 'skills', 'bad name'), { recursive: true })
  await writeFile(join(dshHome, 'skills', 'bad name', 'SKILL.md'), '# space bundle\n')
  await mkdir(join(dshHome, 'skills', '中文技能'), { recursive: true })
  await writeFile(join(dshHome, 'skills', '中文技能', 'SKILL.md'), '# unicode bundle\n')
  await mkdir(join(agentsHome, 'skills'), { recursive: true })
  await writeFile(join(agentsHome, 'skills', 'Upper.MD'), '# upper\n')
  await writeFile(join(agentsHome, 'skills', 'Mixed.Md'), '# mixed\n')
  await writeFile(join(agentsHome, 'skills', 'has space.md'), '# invalid flat\n')
  await writeFile(join(agentsHome, 'skills', '中文.md'), '# invalid unicode flat\n')
  try {
    const collected = await collectSkills({ dshHome, agentsHome })
    assert.deepEqual(
      collected.skills.map((skill) => skill.name).sort(),
      ['Mixed', 'Upper'],
    )
    assert.equal(
      collected.warnings.filter((w) => w.includes('unsupported name')).length,
      4,
    )

    const targetDsh = join(target, 'dsh')
    const targetAgents = join(target, 'agents')
    const report = await applySkills({ dshHome: targetDsh, agentsHome: targetAgents }, collected.skills)
    assert.equal(report.failed.length, 0)
    assert.equal(report.written.length, 2)
    assert.equal(await readFile(join(targetAgents, 'skills', 'Upper.md'), 'utf8'), '# upper\n')
    assert.equal(await readFile(join(targetAgents, 'skills', 'Mixed.md'), 'utf8'), '# mixed\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('collectSkills skips truncated or empty bundles when export byte budget is exhausted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-skills-budget-'))
  const source = join(root, 'source')
  const dshHome = join(source, 'dsh')
  const agentsHome = join(source, 'agents')
  const target = join(root, 'target')
  const chunk = 'a'.repeat(500 * 1024)

  // Two bundles in dsh/skills whose combined size exceeds the 8MB export budget,
  // plus a small skill in agents/skills that must not be added once budget is exhausted.
  const bundleA = join(dshHome, 'skills', 'bundle-a')
  const bundleB = join(dshHome, 'skills', 'bundle-b')
  await mkdir(bundleA, { recursive: true })
  await mkdir(bundleB, { recursive: true })
  await writeFile(join(bundleA, 'SKILL.md'), '# bundle A\n')
  for (let i = 0; i < 15; i += 1) {
    await writeFile(join(bundleA, `part-${i}.txt`), chunk)
  }
  await writeFile(join(bundleB, 'SKILL.md'), '# bundle B\n')
  for (let i = 0; i < 2; i += 1) {
    await writeFile(join(bundleB, `part-${i}.txt`), chunk)
  }
  await mkdir(join(agentsHome, 'skills'), { recursive: true })
  await writeFile(join(agentsHome, 'skills', 'after-budget.md'), '# after\n')

  try {
    const collected = await collectSkills({ dshHome, agentsHome })
    assert.equal(collected.skills.length, 1)
    const exported = collected.skills[0]
    assert.equal(exported.kind, 'bundle')
    assert.ok(exported.files.length > 0)
    // Whichever bundle was read first must be completely intact (not truncated).
    const expectedFiles = exported.name === 'bundle-a' ? 16 : 3
    assert.equal(exported.files.length, expectedFiles)
    assert.equal(
      collected.skills.some((s) => s.name === 'after-budget'),
      false,
    )
    assert.ok(collected.warnings.some((w) => w.includes('budget reached')))

    const report = await applySkills(
      { dshHome: join(target, 'dsh'), agentsHome: join(target, 'agents') },
      collected.skills,
    )
    assert.equal(report.failed.length, 0)
    assert.equal(report.written.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('collectSkills skips bundles whose files are all excluded instead of emitting empty bundles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-skills-empty-'))
  const dshHome = join(root, 'dsh')
  const agentsHome = join(root, 'agents')
  const bundleDir = join(dshHome, 'skills', 'oversized-only')
  await mkdir(bundleDir, { recursive: true })
  await writeFile(join(bundleDir, 'SKILL.md'), 'x'.repeat(600 * 1024))
  try {
    const collected = await collectSkills({ dshHome, agentsHome })
    assert.equal(collected.skills.length, 0)
    assert.ok(collected.warnings.some((w) => w.includes('empty skill bundle')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('applySkills rejects bundles exceeding MAX_SKILL_FILES and files exceeding MAX_SKILL_FILE_BYTES without disk writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-skills-limits-'))
  const dshHome = join(root, 'dsh')
  const agentsHome = join(root, 'agents')
  const tooManyFiles = Array.from({ length: MAX_SKILL_FILES + 1 }, (_, index) => ({
    path: index === 0 ? 'SKILL.md' : `file-${index}.txt`,
    encoding: 'utf8',
    content: 'ok',
  }))
  const oversizedUtf8 = 'x'.repeat(MAX_SKILL_FILE_BYTES + 1)
  const oversizedBase64 = Buffer.alloc(MAX_SKILL_FILE_BYTES + 1, 0x61).toString('base64')

  try {
    const report = await applySkills({ dshHome, agentsHome }, [
      { root: 'dsh', name: 'too-many', kind: 'bundle', files: tooManyFiles },
      { root: 'dsh', name: 'too-big-utf8', kind: 'file', files: [{ path: 'too-big-utf8.md', encoding: 'utf8', content: oversizedUtf8 }] },
      {
        root: 'agents',
        name: 'too-big-b64',
        kind: 'bundle',
        files: [{ path: 'SKILL.md', encoding: 'base64', content: oversizedBase64 }],
      },
      { root: 'agents', name: 'valid-small', kind: 'file', files: [{ path: 'valid-small.md', encoding: 'utf8', content: '# ok\n' }] },
    ])

    assert.deepEqual(report.written, [{ root: 'agents', name: 'valid-small' }])
    assert.equal(report.failed.length, 3)
    assert.deepEqual(
      report.failed.map((item) => item.name).sort(),
      ['too-big-b64', 'too-big-utf8', 'too-many'],
    )
    assert.deepEqual(await readdir(join(agentsHome, 'skills')), ['valid-small.md'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('applySkills enforces MAX_EXPORT_SKILLS_BYTES total budget and does not charge skipped skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-skills-import-budget-'))
  const dshHome = join(root, 'dsh')
  const agentsHome = join(root, 'agents')
  const chunk = 'a'.repeat(500 * 1024) // 500 KiB per file (under MAX_SKILL_FILE_BYTES)
  const makeBundleFiles = (fileCount) => [
    { path: 'SKILL.md', encoding: 'utf8', content: '# skill\n' },
    ...Array.from({ length: fileCount }, (_, index) => ({
      path: `part-${index}.txt`,
      encoding: 'utf8',
      content: chunk,
    })),
  ]

  // Pre-seed an existing 4 MiB skill so we verify skipped skills do not consume import budget.
  await mkdir(join(dshHome, 'skills', 'existing-huge'), { recursive: true })
  await writeFile(join(dshHome, 'skills', 'existing-huge', 'SKILL.md'), '# local\n')

  try {
    const report = await applySkills({ dshHome, agentsHome }, [
      { root: 'dsh', name: 'existing-huge', kind: 'bundle', files: makeBundleFiles(8) }, // ~4 MiB -> skipped
      { root: 'dsh', name: 'first-fit', kind: 'bundle', files: makeBundleFiles(10) }, // ~5 MiB -> written
      { root: 'agents', name: 'exceeds-total', kind: 'bundle', files: makeBundleFiles(7) }, // ~3.5 MiB -> fails (5 + 3.5 > 8 MiB)
      { root: 'agents', name: 'small-fit', kind: 'file', files: [{ path: 'small-fit.md', encoding: 'utf8', content: '# small\n' }] },
    ])

    assert.deepEqual(report.skipped, [{ root: 'dsh', name: 'existing-huge', reason: 'already-exists' }])
    assert.deepEqual(report.written, [
      { root: 'dsh', name: 'first-fit' },
      { root: 'agents', name: 'small-fit' },
    ])
    assert.equal(report.failed.length, 1)
    assert.equal(report.failed[0].name, 'exceeds-total')
    assert.ok(report.failed[0].reason.includes(String(MAX_EXPORT_SKILLS_BYTES)))
    assert.deepEqual(await readdir(join(agentsHome, 'skills')), ['small-fit.md'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('collectSkills degrades ENOTDIR and EACCES errors into warnings across both roots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-skills-degrade-'))
  const dshHomeFile = join(root, 'dsh-as-file')
  const agentsHome = join(root, 'agents')
  const lockedRoot = join(root, 'dsh-locked')
  const lockedHome = join(root, 'dsh-home-locked')
  await writeFile(dshHomeFile, 'not a directory')
  await mkdir(join(agentsHome, 'skills', 'readable-skill'), { recursive: true })
  await writeFile(join(agentsHome, 'skills', 'readable-skill', 'SKILL.md'), '# readable\n')

  try {
    // ENOTDIR when dshHome itself is a regular file: agentsHome skills still export.
    const enotdirResult = await collectSkills({ dshHome: dshHomeFile, agentsHome })
    assert.deepEqual(
      enotdirResult.skills.map((skill) => ({ root: skill.root, name: skill.name })),
      [{ root: 'agents', name: 'readable-skill' }],
    )
    assert.ok(enotdirResult.warnings.some((warning) => warning.includes('Cannot access')))

    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }

    // EACCES on a locked bundle dir inside dsh/skills.
    const lockedBundle = join(lockedRoot, 'skills', 'locked-bundle')
    const okBundle = join(lockedRoot, 'skills', 'ok-bundle')
    await mkdir(lockedBundle, { recursive: true })
    await writeFile(join(lockedBundle, 'SKILL.md'), '# locked\n')
    await mkdir(okBundle, { recursive: true })
    await writeFile(join(okBundle, 'SKILL.md'), '# ok\n')
    await chmod(lockedBundle, 0o000)

    const eaccesBundleResult = await collectSkills({ dshHome: lockedRoot, agentsHome })
    assert.deepEqual(
      eaccesBundleResult.skills.map((skill) => ({ root: skill.root, name: skill.name })).sort((a, b) => a.name.localeCompare(b.name)),
      [
        { root: 'dsh', name: 'ok-bundle' },
        { root: 'agents', name: 'readable-skill' },
      ],
    )
    assert.ok(eaccesBundleResult.warnings.some((warning) => warning.includes('locked-bundle')))

    // EACCES on dshHome itself so pathExists(root.path, warnings) hits EACCES.
    await mkdir(join(lockedHome, 'skills'), { recursive: true })
    await chmod(lockedHome, 0o000)
    const eaccesRootResult = await collectSkills({ dshHome: lockedHome, agentsHome })
    assert.deepEqual(
      eaccesRootResult.skills.map((skill) => ({ root: skill.root, name: skill.name })),
      [{ root: 'agents', name: 'readable-skill' }],
    )
    assert.ok(eaccesRootResult.warnings.some((warning) => warning.includes('Cannot access')))
  } finally {
    await chmod(join(lockedRoot, 'skills', 'locked-bundle'), 0o755).catch(() => undefined)
    await chmod(lockedHome, 0o755).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test('collectSkills and applySkills preserve executable file mode on POSIX and omit executable when false', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-skills-exec-'))
  const source = join(root, 'source')
  const dshHome = join(source, 'dsh')
  const agentsHome = join(source, 'agents')
  const target = join(root, 'target')
  await mkdir(join(dshHome, 'skills', 'runner', 'bin'), { recursive: true })
  await writeFile(join(dshHome, 'skills', 'runner', 'SKILL.md'), '# runner\n', { mode: 0o644 })
  await writeFile(join(dshHome, 'skills', 'runner', 'bin', 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 })
  await mkdir(join(agentsHome, 'skills'), { recursive: true })
  await writeFile(join(agentsHome, 'skills', 'exec-flat.md'), '# exec flat\n', { mode: 0o755 })
  await writeFile(join(agentsHome, 'skills', 'plain-flat.md'), '# plain flat\n', { mode: 0o644 })

  if (process.platform !== 'win32') {
    await chmod(join(dshHome, 'skills', 'runner', 'SKILL.md'), 0o644)
    await chmod(join(dshHome, 'skills', 'runner', 'bin', 'run.sh'), 0o755)
    await chmod(join(agentsHome, 'skills', 'exec-flat.md'), 0o755)
    await chmod(join(agentsHome, 'skills', 'plain-flat.md'), 0o644)
  }

  try {
    const collected = await collectSkills({ dshHome, agentsHome })
    const runner = collected.skills.find((skill) => skill.name === 'runner')
    const skillDoc = runner.files.find((file) => file.path === 'SKILL.md')
    const script = runner.files.find((file) => file.path === 'bin/run.sh')
    const execFlat = collected.skills.find((skill) => skill.name === 'exec-flat')
    const plainFlat = collected.skills.find((skill) => skill.name === 'plain-flat')

    assert.equal(Object.hasOwn(skillDoc, 'executable'), false)
    assert.equal(Object.hasOwn(plainFlat.files[0], 'executable'), false)
    if (process.platform !== 'win32') {
      assert.equal(script.executable, true)
      assert.equal(execFlat.files[0].executable, true)
    }

    const targetDsh = join(target, 'dsh')
    const targetAgents = join(target, 'agents')
    const report = await applySkills({ dshHome: targetDsh, agentsHome: targetAgents }, collected.skills)
    assert.equal(report.failed.length, 0)
    assert.equal(report.written.length, 3)

    if (process.platform !== 'win32') {
      const docInfo = await stat(join(targetDsh, 'skills', 'runner', 'SKILL.md'))
      const scriptInfo = await stat(join(targetDsh, 'skills', 'runner', 'bin', 'run.sh'))
      const execFlatInfo = await stat(join(targetAgents, 'skills', 'exec-flat.md'))
      const plainFlatInfo = await stat(join(targetAgents, 'skills', 'plain-flat.md'))
      assert.equal(docInfo.mode & 0o111, 0)
      assert.notEqual(scriptInfo.mode & 0o111, 0)
      assert.notEqual(execFlatInfo.mode & 0o111, 0)
      assert.equal(plainFlatInfo.mode & 0o111, 0)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('applySkills retries rename on transient Windows lock errors and fails cleanly when exhausted or non-lock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-skills-rename-retry-'))
  const dshHome = join(root, 'dsh')
  const agentsHome = join(root, 'agents')
  const makeLockError = (code) => Object.assign(new Error(`simulated ${code}`), { code })

  try {
    const transientCodes = ['EACCES', 'EBUSY', 'EPERM']
    let retryCalls = 0
    const retryDelays = []
    const successReport = await applySkills(
      { dshHome, agentsHome },
      [{ root: 'dsh', name: 'retried', kind: 'file', files: [{ path: 'retried.md', encoding: 'utf8', content: '# ok\n' }] }],
      {
        rename: async (src, dst) => {
          const index = retryCalls
          retryCalls += 1
          if (index < transientCodes.length) throw makeLockError(transientCodes[index])
          return rename(src, dst)
        },
        delay: async (ms) => {
          retryDelays.push(ms)
        },
      },
    )

    assert.equal(retryCalls, 4)
    assert.deepEqual(retryDelays, [25, 50, 75])
    assert.deepEqual(successReport.written, [{ root: 'dsh', name: 'retried' }])
    assert.equal(successReport.failed.length, 0)
    assert.equal(await readFile(join(dshHome, 'skills', 'retried.md'), 'utf8'), '# ok\n')

    let exhaustedCalls = 0
    const exhaustedDelays = []
    const exhaustedReport = await applySkills(
      { dshHome, agentsHome },
      [{ root: 'agents', name: 'always-locked', kind: 'bundle', files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# lock\n' }] }],
      {
        rename: async () => {
          exhaustedCalls += 1
          throw makeLockError('EBUSY')
        },
        delay: async (ms) => {
          exhaustedDelays.push(ms)
        },
      },
    )

    assert.equal(exhaustedCalls, 6)
    assert.deepEqual(exhaustedDelays, [25, 50, 75, 100, 125])
    assert.equal(exhaustedReport.written.length, 0)
    assert.equal(exhaustedReport.failed.length, 1)
    assert.equal(exhaustedReport.failed[0].name, 'always-locked')
    assert.deepEqual(await readdir(join(agentsHome, 'skills')), [])

    let nonLockCalls = 0
    const nonLockDelays = []
    const nonLockReport = await applySkills(
      { dshHome, agentsHome },
      [{ root: 'agents', name: 'non-lock', kind: 'file', files: [{ path: 'non-lock.md', encoding: 'utf8', content: '# fail\n' }] }],
      {
        rename: async () => {
          nonLockCalls += 1
          throw makeLockError('ENOENT')
        },
        delay: async (ms) => {
          nonLockDelays.push(ms)
        },
      },
    )

    assert.equal(nonLockCalls, 1)
    assert.deepEqual(nonLockDelays, [])
    assert.equal(nonLockReport.failed.length, 1)
    assert.equal(nonLockReport.failed[0].name, 'non-lock')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
