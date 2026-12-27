import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assertDataPayload,
  assertHealthPayload,
  assertHistoryEntryPayload,
  assertHistoryImages,
  assertHistoryPayload,
  decodeHistoryImageDataUrl,
  isPngBuffer,
  parseJsonOutput,
} from './run.mjs'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function createTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-once-verify-testdata-unit-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function fakePng(seed = 1) {
  return Buffer.concat([PNG_SIGNATURE, Buffer.from([seed, 2, 3, 4])])
}

function createExpectedData() {
  return {
    version: 4,
    settings: {
      providers: [
        {
          id: 'prov-b001-01',
          name: '默认供应商',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: '',
          modelsCache: { items: [], fetchedAt: 0 },
        },
      ],
      activeProviderId: 'prov-b001-01',
      imageMaxCount: 6,
      imageMaxMb: 8,
      history: { enabled: true, limit: 50 },
      timeouts: { modelRequestTimeoutSeconds: 600 },
    },
    spaces: [
      {
        id: 'space-b001-01',
        name: '默认空间',
        createdAt: 1767312000000,
        updatedAt: 1767312000000,
        defaultModelByProvider: {},
        activeTemplateId: 'tpl-b001-01',
        templates: [{ id: 'tpl-b001-01', name: '默认', systemPrompt: '提示词' }],
        history: { override: false, enabled: true, limit: 50 },
      },
    ],
  }
}

function createExpectedHistory() {
  return {
    schemaVersion: 1,
    dataVersion: 4,
    items: [
      {
        id: 'hist-b001-0001',
        spaceId: 'space-b001-01',
        templateId: 'tpl-b001-01',
        providerId: 'prov-b001-01',
        model: 'demo-model',
        input: '问题',
        output: '回答',
        images: [],
        createdAt: '2026-01-02T00:00:00.000Z',
      },
    ],
  }
}

test('parseJsonOutput 解析单行与多行 JSON，空输出与坏 JSON 显式报错', () => {
  assert.deepEqual(parseJsonOutput('{"ok":true}\n', '单行输出'), { ok: true })
  assert.deepEqual(parseJsonOutput('{\n  "ok": true\n}\n', '多行输出'), { ok: true })

  assert.throws(() => parseJsonOutput('', '空输出'), /为空/u)
  assert.throws(() => parseJsonOutput('not-json', '坏输出'), /不是合法 JSON/u)
})

test('assertHealthPayload 校验 ok、version 与 dataDir', () => {
  assert.deepEqual(
    assertHealthPayload({ ok: true, version: 4, dataDir: '/tmp/data' }, 4),
    { ok: true, version: 4, dataDir: '/tmp/data' },
  )
  assert.throws(() => assertHealthPayload({ ok: false, version: 4, dataDir: 'x' }, 4), /ok 应为 true/u)
  assert.throws(() => assertHealthPayload({ ok: true, version: 3, dataDir: 'x' }, 4), /version 应为 4/u)
  assert.throws(() => assertHealthPayload({ ok: true, dataDir: 'x' }, 4), /version 应为安全整数/u)
  assert.throws(() => assertHealthPayload({ ok: true, version: 4, dataDir: '' }, 4), /dataDir 必须是非空字符串/u)
  assert.throws(() => assertHealthPayload(null, 4), /不是对象/u)
})

test('assertDataPayload 严格比对生成器落盘文档', () => {
  const expected = createExpectedData()
  assert.deepEqual(assertDataPayload(structuredClone(expected), expected), {
    version: 4,
    providerCount: 1,
    spaceCount: 1,
    templateCount: 1,
  })

  const mismatched = structuredClone(expected)
  mismatched.spaces[0].name = '被篡改的空间'
  assert.throws(() => assertDataPayload(mismatched, expected), /deepStrictEqual|Expected values/u)

  assert.throws(() => assertDataPayload(null, expected), /不是对象/u)
  assert.throws(() => assertDataPayload(expected, null), /期望的 data.json 不是对象/u)
})

test('assertHistoryPayload 严格比对历史文档并统计图片', () => {
  const expected = createExpectedHistory()
  expected.items[0].images = [
    { id: 'img-b001-0001', name: '附件.png', type: 'image/png', size: 12, fileName: 'img-b001-0001.png' },
  ]
  assert.deepEqual(assertHistoryPayload(structuredClone(expected), expected), {
    schemaVersion: 1,
    dataVersion: 4,
    itemCount: 1,
    imageCount: 1,
  })

  const mismatched = structuredClone(expected)
  mismatched.dataVersion = 5
  assert.throws(() => assertHistoryPayload(mismatched, expected), /dataVersion 应为 4/u)
  assert.throws(() => assertHistoryPayload(null, expected), /不是对象/u)
})

test('assertHistoryEntryPayload 校验水合图片的 dataUrl、字节与 size', () => {
  const bytes = fakePng(7)
  const expectedEntry = {
    id: 'hist-b001-0001',
    spaceId: 'space-b001-01',
    templateId: 'tpl-b001-01',
    providerId: 'prov-b001-01',
    model: 'demo-model',
    input: '问题',
    output: '回答',
    images: [
      {
        id: 'img-b001-0001',
        name: '附件.png',
        type: 'image/png',
        size: bytes.length,
        fileName: 'img-b001-0001.png',
      },
    ],
    createdAt: '2026-01-02T00:00:00.000Z',
  }
  const actualEntry = structuredClone(expectedEntry)
  actualEntry.images[0].dataUrl = `data:image/png;base64,${bytes.toString('base64')}`

  assert.deepEqual(
    assertHistoryEntryPayload(actualEntry, expectedEntry, () => bytes),
    { id: 'hist-b001-0001', imageCount: 1, imageBytes: bytes.length },
  )

  const wrongBytes = fakePng(8)
  assert.throws(
    () => assertHistoryEntryPayload(actualEntry, expectedEntry, () => wrongBytes),
    /与磁盘字节不一致/u,
  )

  const missingDataUrl = structuredClone(expectedEntry)
  assert.throws(
    () => assertHistoryEntryPayload(missingDataUrl, expectedEntry, () => bytes),
    /dataUrl 必须以/u,
  )

  const wrongSize = structuredClone(actualEntry)
  wrongSize.images[0].size = bytes.length + 1
  assert.throws(
    () => assertHistoryEntryPayload(wrongSize, expectedEntry, () => bytes),
    /图片 size 与解码字节长度不一致|size/u,
  )

  const modifiedField = structuredClone(actualEntry)
  modifiedField.input = '被篡改的问题'
  assert.throws(
    () => assertHistoryEntryPayload(modifiedField, expectedEntry, () => bytes),
    /deepStrictEqual|Expected values/u,
  )
})

test('decodeHistoryImageDataUrl 校验类型前缀', () => {
  const bytes = fakePng(1)
  assert.deepEqual(
    decodeHistoryImageDataUrl({ type: 'image/png', dataUrl: `data:image/png;base64,${bytes.toString('base64')}` }),
    bytes,
  )
  assert.throws(
    () => decodeHistoryImageDataUrl({ type: 'image/jpeg', dataUrl: `data:image/png;base64,${bytes.toString('base64')}` }),
    /dataUrl 必须以/u,
  )
})

test('isPngBuffer 与 assertHistoryImages 校验文件头、数量与文件名', (t) => {
  assert.equal(isPngBuffer(fakePng()), true)
  assert.equal(isPngBuffer(Buffer.from('not-a-png')), false)

  const dataDir = createTempDir(t)
  const imageDir = path.join(dataDir, 'history-images')
  fs.mkdirSync(imageDir)
  fs.writeFileSync(path.join(imageDir, 'img-b001-0001.png'), fakePng(1))
  fs.writeFileSync(path.join(imageDir, 'img-b001-0002.png'), fakePng(2))

  assert.deepEqual(assertHistoryImages(dataDir, 2), {
    count: 2,
    fileNames: ['img-b001-0001.png', 'img-b001-0002.png'],
  })
  assert.throws(() => assertHistoryImages(dataDir, 3), /历史图片数量应为 3/u)

  fs.writeFileSync(path.join(imageDir, 'broken.png'), Buffer.from('not-a-png'))
  assert.throws(() => assertHistoryImages(dataDir), /不是合法 PNG/u)
  fs.writeFileSync(path.join(imageDir, 'bad name.png'), fakePng(3))
  fs.writeFileSync(path.join(imageDir, 'broken.png'), fakePng(4))
  assert.throws(() => assertHistoryImages(dataDir), /文件名不合法/u)
})
