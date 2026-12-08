import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  applyInsertRows,
  commitPatchDocument,
  loadPatchDocument,
  patchInsertRows,
} from '../lib/patch.js'

async function withTempFile(content) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-patch-'))
  const path = join(dir, 'cordis.patch.yml')
  await writeFile(path, content, 'utf8')
  return { dir, path }
}

const mockCtx = { get: () => undefined }

test('patch inserts round-trip with comments and Loader expressions', async () => {
  const { dir, path } = await withTempFile(
    '# keep this comment\n- insert:\n    - id: mcp-test\n      name: "@scope/mcp"\n      config:\n        command: echo\n',
  )
  try {
    const document = await loadPatchDocument(path)
    const before = await patchInsertRows(document)
    assert.equal(before.length, 1)
    assert.equal(before[0].id, 'mcp-test')

    const result = await applyInsertRows(document, [
      {
        id: 'mcp-test',
        name: '@scope/mcp',
        config: {
          command: 'node',
          env: { ZOTERO_LOCAL: 'true' },
          expression: { __jsExpr: 'ctx.foo' },
        },
      },
      {
        id: 'mcp-new',
        name: '@scope/new',
        config: { command: 'new' },
      },
    ])
    assert.equal(result.conflicts.length, 0)
    assert.equal(result.changed, 2)
    await commitPatchDocument(mockCtx, path, document)

    const text = await readFile(path, 'utf8')
    assert.ok(text.includes('# keep this comment'))
    assert.ok(text.includes('!!js ctx.foo'))
    assert.ok(text.includes('mcp-new'))

    const reloaded = await patchInsertRows(await loadPatchDocument(path))
    assert.equal(reloaded.length, 2)
    const updated = reloaded.find((row) => row.id === 'mcp-test')
    assert.deepEqual(updated.config, {
      command: 'node',
      env: { ZOTERO_LOCAL: 'true' },
      expression: { __jsExpr: 'ctx.foo' },
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('patch insert refuses a local plugin path and a name conflict', async () => {
  const { dir, path } = await withTempFile(
    '- insert:\n    - id: local\n      name: ./local.mjs\n    - id: conflict\n      name: "@scope/one"\n',
  )
  try {
    const document = await loadPatchDocument(path)
    const result = await applyInsertRows(document, [
      { id: 'local', name: './local.mjs' },
      { id: 'conflict', name: '@scope/two' },
      { id: 'added', name: '@scope/three' },
    ])
    assert.equal(result.changed, 1)
    assert.equal(result.conflicts.length, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('missing patch file is treated as an empty list', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-config-transfer-patch-'))
  try {
    const document = await loadPatchDocument(join(dir, 'missing.yml'))
    const result = await applyInsertRows(document, [{ id: 'x', name: '@scope/x' }])
    assert.equal(result.changed, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('updating an existing insert row converts !!js markers in all fields and syncs group/omitted keys', async () => {
  const { dir, path } = await withTempFile(
    [
      '- insert:',
      '    - id: expr-plugin',
      '      name: "@scope/expr"',
      '      disabled: false',
      '      inject:',
      '        - http',
      '      intercept:',
      '        oldKey: true',
      '      isolate:',
      '        oldIso: true',
      '      config:',
      '        mode: old',
      '',
    ].join('\n'),
  )
  try {
    const document = await loadPatchDocument(path)
    const first = await applyInsertRows(document, [
      {
        id: 'expr-plugin',
        name: '@scope/expr',
        disabled: { __jsExpr: 'ctx.isDisabled' },
        inject: { __jsExpr: 'ctx.injectExpr' },
        intercept: { cond: { __jsExpr: 'ctx.interceptExpr' } },
        isolate: { __jsExpr: 'ctx.isolateExpr' },
        group: true,
        config: { expr: { __jsExpr: 'ctx.configExpr' } },
      },
    ])
    assert.equal(first.conflicts.length, 0)
    assert.equal(first.changed, 1)
    await commitPatchDocument(mockCtx, path, document)

    const text1 = await readFile(path, 'utf8')
    assert.equal(text1.includes('__jsExpr'), false)
    assert.ok(text1.includes('!!js ctx.isDisabled'))
    assert.ok(text1.includes('!!js ctx.injectExpr'))
    assert.ok(text1.includes('!!js ctx.interceptExpr'))
    assert.ok(text1.includes('!!js ctx.isolateExpr'))
    assert.ok(text1.includes('!!js ctx.configExpr'))

    const reloaded1 = await patchInsertRows(await loadPatchDocument(path))
    assert.deepEqual(reloaded1, [
      {
        id: 'expr-plugin',
        name: '@scope/expr',
        disabled: { __jsExpr: 'ctx.isDisabled' },
        inject: { __jsExpr: 'ctx.injectExpr' },
        intercept: { cond: { __jsExpr: 'ctx.interceptExpr' } },
        isolate: { __jsExpr: 'ctx.isolateExpr' },
        group: true,
        config: { expr: { __jsExpr: 'ctx.configExpr' } },
      },
    ])

    // Now update the same row omitting disabled, inject, intercept, isolate, group, and config.
    const doc2 = await loadPatchDocument(path)
    const second = await applyInsertRows(doc2, [
      {
        id: 'expr-plugin',
        name: '@scope/expr',
      },
    ])
    assert.equal(second.conflicts.length, 0)
    assert.equal(second.changed, 1)
    await commitPatchDocument(mockCtx, path, doc2)

    const reloaded2 = await patchInsertRows(await loadPatchDocument(path))
    assert.deepEqual(reloaded2, [
      {
        id: 'expr-plugin',
        name: '@scope/expr',
      },
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('empty and comment-only patch files are treated as empty lists while preserving comments', async () => {
  for (const [label, content, expectedComment] of [
    ['empty', '', null],
    ['whitespace', '   \n\n', null],
    ['comments-only', '# profile patch header\n# keep me\n', '# profile patch header'],
    ['doc-marker-with-comment', '---\n# after marker\n', '# after marker'],
  ]) {
    const { dir, path } = await withTempFile(content)
    try {
      const document = await loadPatchDocument(path)
      assert.deepEqual(await patchInsertRows(document), [], label)

      const result = await applyInsertRows(document, [{ id: 'added', name: '@scope/added' }])
      assert.equal(result.conflicts.length, 0, label)
      assert.equal(result.changed, 1, label)
      await commitPatchDocument(mockCtx, path, document)

      const text = await readFile(path, 'utf8')
      if (expectedComment !== null) {
        assert.ok(text.includes(expectedComment), `${label}: expected comment to be preserved`)
      }
      const reloaded = await patchInsertRows(await loadPatchDocument(path))
      assert.deepEqual(reloaded, [{ id: 'added', name: '@scope/added' }], label)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})
