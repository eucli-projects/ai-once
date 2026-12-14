import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '..', '..')

const PROTOCOL_ID_PATTERN = /^[a-z]+(-[a-z]+)*\.[a-z]+(-[a-z]+)*$/
const STRICT_SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

async function collectFiles(dirPath, predicate) {
  const results = []
  const entries = await fs.readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      results.push(...(await collectFiles(fullPath, predicate)))
      continue
    }
    if (entry.isFile() && predicate(fullPath)) {
      results.push(fullPath)
    }
  }
  return results
}

function stripRustUnitTests(source) {
  const marker = source.indexOf('#[cfg(test)]')
  return marker >= 0 ? source.slice(0, marker) : source
}

test('fw-capabilities.json 存在、无 BOM 且符合宿主静态声明契约', async () => {
  const capabilitiesPath = path.join(repoRoot, 'fw-capabilities.json')
  const rawBytes = await fs.readFile(capabilitiesPath)
  assert.equal(
    rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf,
    false,
    'fw-capabilities.json 不得包含 UTF-8 BOM',
  )
  assert.ok(rawBytes.length <= 256 * 1024, 'fw-capabilities.json 不得超过 256 KiB')

  const doc = JSON.parse(rawBytes.toString('utf8'))
  assert.equal(doc.schemaVersion, '1.0.0', 'schemaVersion 必须为 1.0.0')
  assert.ok(Array.isArray(doc.services), 'services 必须是数组')

  const seen = new Set()
  for (const service of doc.services) {
    assert.equal(typeof service?.protocol, 'string', 'service.protocol 必须是字符串')
    assert.equal(typeof service?.version, 'string', 'service.version 必须是字符串')
    assert.match(service.protocol, PROTOCOL_ID_PATTERN, `protocol 格式不合法: ${service.protocol}`)
    assert.match(service.version, STRICT_SEMVER_PATTERN, `version 必须是严格 SemVer: ${service.version}`)
    const key = `${service.protocol}@${service.version}`
    assert.equal(seen.has(key), false, `禁止重复声明相同协议版本: ${key}`)
    seen.add(key)
  }

  assert.ok(
    doc.services.some(
      service => service.protocol === 'text-selection.actions' && service.version === '1.0.0',
    ),
    'fw-capabilities.json 必须声明 text-selection.actions@1.0.0',
  )
})

test('fw-app.json 仅保留宿主快捷命令并移除旧 ask-once 能力残留', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(repoRoot, 'fw-app.json'), 'utf8'))
  const commandIds = (manifest.commands || []).map(command => command.id)
  assert.deepEqual(
    commandIds,
    ['open-settings', 'new-prompt'],
    'fw-app.json commands 应仅保留宿主快捷命令，不得残留旧能力 ask-once',
  )
})

test('fw-app.build.json 的 release 与 dev 装配均包含 fw-capabilities.json', async () => {
  const buildConfig = JSON.parse(await fs.readFile(path.join(repoRoot, 'fw-app.build.json'), 'utf8'))
  for (const profileId of ['release', 'dev']) {
    const files = buildConfig.profiles?.[profileId]?.files || []
    assert.ok(
      files.some(file => file.from === 'fw-capabilities.json' && file.to === 'fw-capabilities.json'),
      `profiles.${profileId}.files 必须包含 fw-capabilities.json -> fw-capabilities.json`,
    )
  }
})

test('旧能力联动协议与转发胶水已彻底退役，且不存在面向具体消费方的硬编码', async () => {
  const retiredFiles = [
    'src-tauri/src/backend_control_client.rs',
    'src-tauri/src/control_http_client.rs',
    'backend-go/capability.go',
    'backend-go/capability_test.go',
  ]
  for (const relPath of retiredFiles) {
    const exists = await fs.access(path.join(repoRoot, relPath)).then(() => true).catch(() => false)
    assert.equal(exists, false, `旧协议文件必须退役删除: ${relPath}`)
  }

  const rustFiles = await collectFiles(
    path.join(repoRoot, 'src-tauri', 'src'),
    filePath => filePath.endsWith('.rs'),
  )
  const goFiles = await collectFiles(
    path.join(repoRoot, 'backend-go'),
    filePath => filePath.endsWith('.go') && !filePath.endsWith('_test.go'),
  )
  const tsFiles = await collectFiles(
    path.join(repoRoot, 'src'),
    filePath =>
      (filePath.endsWith('.ts') || filePath.endsWith('.tsx')) &&
      !filePath.endsWith('.test.ts') &&
      !filePath.endsWith('.test.tsx'),
  )

  const forbiddenPatterns = [
    { token: 'describeCapabilities', reason: '旧运行时能力枚举动作必须退役' },
    { token: 'invokeCapability', reason: '旧能力代理执行动作必须退役' },
    { token: 'queryCapabilityOptions', reason: '旧能力代理选项动作必须退役' },
    { token: 'FW_HOST_CAPABILITY_URL', reason: '旧宿主环境变量必须退役' },
    { token: 'FW_HOST_CAPABILITY_TOKEN', reason: '旧宿主环境变量必须退役' },
    { token: 'optionSource', reason: '旧 optionSource 字段必须退役' },
    { token: 'X-FW-Timeout-Ms', reason: '旧宿主转发超时头必须退役' },
    { token: 'handleControl', reason: '旧 Go 后端 /control 能力代理必须退役' },
    { token: 'quick-bar', reason: '提供方生产代码禁止针对具体消费方硬编码适配' },
    { token: 'Quick Bar', reason: '提供方生产代码禁止针对具体消费方硬编码适配' },
  ]

  for (const filePath of [...rustFiles, ...goFiles, ...tsFiles]) {
    const raw = await fs.readFile(filePath, 'utf8')
    const content = filePath.endsWith('.rs') ? stripRustUnitTests(raw) : raw
    const rel = path.relative(repoRoot, filePath).replaceAll('\\', '/')
    for (const { token, reason } of forbiddenPatterns) {
      assert.equal(
        content.includes(token),
        false,
        `${rel} 出现禁止残留 "${token}"（${reason}）`,
      )
    }
  }

  const controlServerSource = stripRustUnitTests(
    await fs.readFile(path.join(repoRoot, 'src-tauri', 'src', 'control_server.rs'), 'utf8'),
  )
  assert.ok(
    controlServerSource.includes('getServiceConnection'),
    'control_server.rs 必须实现 getServiceConnection 控制动作',
  )
  assert.ok(
    controlServerSource.includes('describeHostShortcuts'),
    'control_server.rs 必须保留 describeHostShortcuts 控制动作',
  )
  assert.ok(
    controlServerSource.includes('FW_APP_SERVICE_NOT_READY') &&
      controlServerSource.includes('FW_APP_SERVICE_UNAVAILABLE'),
    'control_server.rs 必须区分服务未就绪与不支持的协议错误码',
  )

  const backendSidecarSource = stripRustUnitTests(
    await fs.readFile(path.join(repoRoot, 'src-tauri', 'src', 'backend_sidecar.rs'), 'utf8'),
  )
  assert.ok(
    backendSidecarSource.includes('#[serde(skip_serializing)]') &&
      backendSidecarSource.includes('service_connections'),
    'backend_sidecar.rs 必须捕获 service_connections 且禁止经 WebView IPC 序列化泄露',
  )

  for (const filePath of goFiles) {
    const content = await fs.readFile(filePath, 'utf8')
    const rel = path.relative(repoRoot, filePath).replaceAll('\\', '/')
    assert.equal(
      /,\s*_\s*:?=\s*io\.ReadAll\b/.test(content),
      false,
      `${rel} 禁止丢弃 io.ReadAll 读取错误（必须处理取消、超时与截断错误）`,
    )
  }
})

test('对外文档说明服务协议且不含具体消费方硬编码', async () => {
  const readme = await fs.readFile(path.join(repoRoot, 'README.md'), 'utf8')
  const serviceDoc = await fs.readFile(path.join(repoRoot, 'docs', 'text-selection-service.md'), 'utf8')

  for (const [label, content] of [
    ['README.md', readme],
    ['docs/text-selection-service.md', serviceDoc],
  ]) {
    assert.equal(content.includes('Quick Bar'), false, `${label} 不得硬编码消费方名称 Quick Bar`)
    assert.equal(content.includes('quick-bar'), false, `${label} 不得硬编码消费方标识 quick-bar`)
  }
  assert.ok(
    serviceDoc.includes('text-selection.actions') && serviceDoc.includes('ask-once'),
    'docs/text-selection-service.md 必须说明 text-selection.actions 与 ask-once 动作',
  )
})
