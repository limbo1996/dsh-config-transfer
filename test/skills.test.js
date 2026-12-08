import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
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
