#!/usr/bin/env node
// verify-testdata：ai-once 测试数据生成器端到端验收原子。
//
// 场景 A（仓内自隔离全链路验收）：
//   在 localinst 临时隔离会话内用 eucli-testdata 灌入 showcase 预设，再以
//   --append --topics custom-inject 追加定向标记；通过 dev-web-harness.mjs 拉起真实
//   Go 侧车与 Vite 开发桥接，经真实 WebSocket RPC 逐项核验 aiOnce.health /
//   aiOnce.data.get / aiOnce.history.list / aiOnce.history.entry 的读取结果，并校验
//   history-images/ 下 PNG 附件文件头；最后断言端口关闭、哨兵主目录零越界、源码工作区零污染。
//
// 场景 B（冻结异常反证、旧版迁移与安全回收）：
//   用真实编译的 ai-once-backend 实测 corrupt-data 启动期显式失败且不静默覆盖原损坏字节；
//   实测 corrupt-history 同样在启动期显式失败；实测 legacy-settings 副本能被真实侧车迁移为
//   data.json + _migrations.json（不修改原冻结目录）；最后验证 eucli-testdata clean 的
//   安全回收与非生成器目录拒绝。
//
// 纯 Node ESM、零第三方依赖。

import nodeAssert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createSession,
  reserveLoopbackPort,
  samePath,
  waitForCondition,
} from '../../common/localinst/index.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const TESTDATA_CLI = path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'cli.mjs')
const HARNESS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'dev-web-harness.mjs')

const IS_WINDOWS = process.platform === 'win32'
const SIDECAR_EXE_NAME = IS_WINDOWS ? 'ai-once-backend.exe' : 'ai-once-backend'
const DEV_ENDPOINT_ROUTE = '/__ai_once_dev_endpoint'
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const E2E_SPACE_NAME = 'E2E 注入空间'
const E2E_TEMPLATE_NAME = 'E2E 注入模板'
const E2E_INPUT = 'E2E 注入问题'
const E2E_OUTPUT = 'E2E 注入回答'
const E2E_MODEL = 'demo-e2e-model'

const CUSTOM_INJECT_SPEC = JSON.stringify({
  spaces: [
    {
      name: E2E_SPACE_NAME,
      templates: [{ name: E2E_TEMPLATE_NAME, systemPrompt: '你是端到端验收注入的模板。' }],
      history: [
        {
          templateName: E2E_TEMPLATE_NAME,
          model: E2E_MODEL,
          input: E2E_INPUT,
          output: E2E_OUTPUT,
        },
      ],
    },
  ],
})

const BACKEND_BUILD_TIMEOUT_MS = 180_000
const SIDECAR_READY_TIMEOUT_MS = 20_000
const SIDECAR_EXIT_TIMEOUT_MS = 30_000
const DEV_ENDPOINT_TIMEOUT_MS = 60_000
const DEV_ENDPOINT_REQUEST_TIMEOUT_MS = 5_000
const RPC_CONNECT_TIMEOUT_MS = 10_000
const RPC_REQUEST_TIMEOUT_MS = 10_000
const STOP_CHILD_TIMEOUT_MS = 5_000

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-testdata] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[verify-testdata] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function compactOutput(text, limit = 3000) {
  const value = String(text || '').trim()
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function runProcess(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? 60_000,
    maxBuffer: 32 * 1024 * 1024,
    env: options.env ?? process.env,
  })
  if (result.error) throw new Error(`无法执行 ${command}：${errorText(result.error)}`)
  return result
}

export function parseJsonOutput(stdout, label = '命令输出') {
  const text = String(stdout ?? '').trim()
  assert(text !== '', `${label}为空，无法解析 JSON`)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}不是合法 JSON：${errorText(error)}\n原文：${compactOutput(text)}`)
  }
}

function runTestdata(args, label) {
  const result = runProcess(process.execPath, [TESTDATA_CLI, ...args], { timeoutMs: 120_000 })
  if (result.status !== 0) {
    throw new Error(
      `${label}失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr || result.stdout)}`,
    )
  }
  return parseJsonOutput(result.stdout, label)
}

function readJsonFile(filePath, label) {
  const text = fs.readFileSync(filePath, 'utf8')
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}不是合法 JSON：${filePath}：${errorText(error)}`)
  }
}

// ---------------------------------------------------------------------------
// 可独立测试的断言与解析
// ---------------------------------------------------------------------------

export function assertHealthPayload(result, expectedDataVersion) {
  assert(isPlainObject(result), 'aiOnce.health 结果不是对象')
  assert(result.ok === true, `aiOnce.health ok 应为 true，实际 ${String(result.ok)}`)
  assert(
    Number.isSafeInteger(result.version),
    `aiOnce.health version 应为安全整数，实际 ${String(result.version)}`,
  )
  assert(
    result.version === expectedDataVersion,
    `aiOnce.health version 应为 ${expectedDataVersion}，实际 ${result.version}`,
  )
  assert(
    typeof result.dataDir === 'string' && result.dataDir !== '',
    'aiOnce.health dataDir 必须是非空字符串',
  )
  return { ok: true, version: result.version, dataDir: result.dataDir }
}

export function assertDataPayload(result, expectedData) {
  assert(isPlainObject(expectedData), '期望的 data.json 不是对象')
  assert(isPlainObject(result), 'aiOnce.data.get 结果不是对象')
  assert(
    result.version === expectedData.version,
    `aiOnce.data.get version 应为 ${expectedData.version}，实际 ${String(result.version)}`,
  )
  nodeAssert.deepEqual(result, expectedData)
  return {
    version: result.version,
    providerCount: result.settings.providers.length,
    spaceCount: result.spaces.length,
    templateCount: result.spaces.reduce((total, space) => total + space.templates.length, 0),
  }
}

export function assertHistoryPayload(result, expectedHistory) {
  assert(isPlainObject(expectedHistory), '期望的 history.json 不是对象')
  assert(isPlainObject(result), 'aiOnce.history.list 结果不是对象')
  assert(
    result.schemaVersion === expectedHistory.schemaVersion,
    `history.list schemaVersion 应为 ${expectedHistory.schemaVersion}，实际 ${String(result.schemaVersion)}`,
  )
  assert(
    result.dataVersion === expectedHistory.dataVersion,
    `history.list dataVersion 应为 ${expectedHistory.dataVersion}，实际 ${String(result.dataVersion)}`,
  )
  nodeAssert.deepEqual(result, expectedHistory)
  const imageCount = result.items.reduce((total, item) => total + item.images.length, 0)
  return {
    schemaVersion: result.schemaVersion,
    dataVersion: result.dataVersion,
    itemCount: result.items.length,
    imageCount,
  }
}

export function decodeHistoryImageDataUrl(image, label = '历史图片') {
  assert(isPlainObject(image), `${label}不是对象`)
  assert(typeof image.type === 'string' && image.type !== '', `${label}.type 必须是非空字符串`)
  const prefix = `data:${image.type};base64,`
  assert(
    typeof image.dataUrl === 'string' && image.dataUrl.startsWith(prefix),
    `${label}.dataUrl 必须以 ${prefix} 开头`,
  )
  return Buffer.from(image.dataUrl.slice(prefix.length), 'base64')
}

export function isPngBuffer(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length > PNG_SIGNATURE.length &&
    buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  )
}

export function assertHistoryEntryPayload(entry, expectedEntry, readImageBytes) {
  assert(isPlainObject(expectedEntry), '期望的历史记录不是对象')
  assert(isPlainObject(entry), 'aiOnce.history.entry 结果不是对象')
  assert(readImageBytes instanceof Function, 'assertHistoryEntryPayload 需要 readImageBytes 回调')

  const { images: actualImages, ...actualRest } = entry
  const { images: expectedImages, ...expectedRest } = expectedEntry
  nodeAssert.deepEqual(actualRest, expectedRest)
  assert(Array.isArray(actualImages), 'history.entry images 必须是数组')
  nodeAssert.equal(actualImages.length, expectedImages.length, 'history.entry 图片数量不一致')

  let totalBytes = 0
  actualImages.forEach((actualImage, index) => {
    const expectedImage = expectedImages[index]
    const { dataUrl, ...actualImageRest } = actualImage
    const { dataUrl: expectedDataUrl, ...expectedImageRest } = expectedImage
    nodeAssert.equal(expectedDataUrl, undefined, '生成器不应预置 dataUrl')
    nodeAssert.deepEqual(actualImageRest, expectedImageRest)
    const buffer = decodeHistoryImageDataUrl(actualImage, `history.entry images[${index}]`)
    nodeAssert.ok(isPngBuffer(buffer), `history.entry images[${index}] 不是合法 PNG`)
    const fileBytes = readImageBytes(actualImage.fileName)
    nodeAssert.ok(buffer.equals(fileBytes), `history.entry images[${index}] 与磁盘字节不一致`)
    nodeAssert.equal(actualImage.size, buffer.length, '图片 size 与解码字节长度不一致')
    totalBytes += buffer.length
  })

  return { id: entry.id, imageCount: actualImages.length, imageBytes: totalBytes }
}

export function assertHistoryImages(dataDir, expectedCount) {
  const imageDir = path.join(dataDir, 'history-images')
  assert(fs.existsSync(imageDir) && fs.statSync(imageDir).isDirectory(), `历史图片目录不存在：${imageDir}`)
  const fileNames = fs
    .readdirSync(imageDir)
    .filter((name) => name.toLowerCase().endsWith('.png'))
    .sort()
  if (expectedCount !== undefined) {
    nodeAssert.equal(fileNames.length, expectedCount, `历史图片数量应为 ${expectedCount}，实际 ${fileNames.length}`)
  }
  for (const fileName of fileNames) {
    assert(/^[A-Za-z0-9_-]{1,64}\.png$/u.test(fileName), `历史图片文件名不合法：${fileName}`)
    const buffer = fs.readFileSync(path.join(imageDir, fileName))
    nodeAssert.ok(isPngBuffer(buffer), `历史图片不是合法 PNG：${fileName}`)
  }
  return { count: fileNames.length, fileNames }
}

// ---------------------------------------------------------------------------
// 侧车真实 WebSocket 帧客户端
// ---------------------------------------------------------------------------

class SidecarRpcClient {
  constructor(ws, timeoutMs) {
    this.ws = ws
    this.timeoutMs = timeoutMs
    this.pending = new Map()
    this.nextId = 1
    this.closed = false
    ws.addEventListener('message', (event) => this.handleMessage(event))
    ws.addEventListener('close', () => this.handleClose())
  }

  static connect(url, token, timeoutMs = RPC_CONNECT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const target = `${url}?token=${encodeURIComponent(token)}`
      const ws = new WebSocket(target)
      let settled = false
      let timer = null

      const onOpen = () => settle(null)
      const onError = () => settle(new Error(`无法连接侧车 WebSocket：${url}`))
      const settle = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
        if (error) {
          try {
            ws.close()
          } catch {}
          reject(error)
          return
        }
        resolve(new SidecarRpcClient(ws, RPC_REQUEST_TIMEOUT_MS))
      }

      timer = setTimeout(
        () => settle(new Error(`连接侧车 WebSocket 超时（${timeoutMs}ms）：${url}`)),
        timeoutMs,
      )
      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
    })
  }

  handleMessage(event) {
    const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')
    let frame = null
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!isPlainObject(frame) || frame.type !== 'response' || typeof frame.id !== 'string') return
    const entry = this.pending.get(frame.id)
    if (!entry) return
    this.pending.delete(frame.id)
    clearTimeout(entry.timer)
    entry.resolve(frame)
  }

  handleClose() {
    this.closed = true
    const error = new Error('侧车 WebSocket 已关闭')
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('侧车 WebSocket 已关闭'))
    const id = `verify-${this.nextId}`
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`RPC 超时（${this.timeoutMs}ms）：${method}`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, type: 'request', method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`发送 RPC 失败：${errorText(error)}`))
      }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {}
    this.handleClose()
  }
}

async function requestOk(rpc, method, params, label) {
  const frame = await rpc.request(method, params)
  if (frame.ok !== true) {
    const code = frame.error?.code || 'UNKNOWN'
    const message = frame.error?.message || '(无错误信息)'
    throw new Error(`${label} 返回错误：${code} ${message}`)
  }
  return frame.result
}

// ---------------------------------------------------------------------------
// 记录与报告
// ---------------------------------------------------------------------------

const checks = []

function recordCheck(name, detail) {
  checks.push({ name, detail })
  log(`PASS ${name}：${JSON.stringify(detail)}`)
}

// ---------------------------------------------------------------------------
// 场景 A：仓内自隔离会话 + 开发桥接 + 真实本地侧车 RPC
// ---------------------------------------------------------------------------

function generateManagedFixtures(dataDir) {
  const showcase = runTestdata(
    ['generate', '--out', dataDir, '--preset', 'showcase', '--json'],
    'showcase 批次生成',
  )
  assert(showcase.ok === true, 'showcase 批次未返回 ok: true')
  assert(Array.isArray(showcase.topics), 'showcase 批次缺少 topics')
  assert(showcase.topics.includes('base') && showcase.topics.includes('workspace-showcase'), 'showcase 未展开演示主题')
  const showcaseCounts = showcase.counts?.['workspace-showcase'] ?? {}
  assert(Number.isInteger(showcaseCounts.images) && showcaseCounts.images > 0, 'showcase 未产出历史图片')

  const append = runTestdata(
    [
      'generate',
      '--out',
      dataDir,
      '--append',
      '--topics',
      'custom-inject',
      '--custom-json',
      CUSTOM_INJECT_SPEC,
      '--json',
    ],
    'custom-inject 追加批次生成',
  )
  assert(append.ok === true, 'custom-inject 追加批次未返回 ok: true')
  assert(append.reused === true, 'custom-inject 追加批次未复用已有基底')
  const injectCounts = append.counts?.['custom-inject'] ?? {}
  assert(injectCounts.spaces === 1, 'custom-inject 未注入 1 个空间')
  assert(injectCounts.historyEntries === 1, 'custom-inject 未注入 1 条历史记录')

  const expectedData = readJsonFile(path.join(dataDir, 'data.json'), '生成的 data.json')
  const expectedHistory = readJsonFile(path.join(dataDir, 'history.json'), '生成的 history.json')
  assert(
    expectedData.spaces.some((space) => space.name === E2E_SPACE_NAME),
    `生成的 data.json 缺少注入空间：${E2E_SPACE_NAME}`,
  )
  assert(
    expectedHistory.items.some((item) => item.input === E2E_INPUT),
    `生成的 history.json 缺少注入记录：${E2E_INPUT}`,
  )

  return {
    dataVersion: showcase.dataVersion,
    showcaseCounts,
    injectCounts,
    expectedData,
    expectedHistory,
  }
}

async function waitForDevEndpoint(port, expectedDataDir, harnessProc) {
  const endpointUrl = `http://127.0.0.1:${port}${DEV_ENDPOINT_ROUTE}`
  return waitForCondition(
    'dev-web 开发桥接端点',
    async () => {
      if (harnessProc.exited()) {
        throw new Error(`dev-web-harness 提前退出：${compactOutput(harnessProc.stderr() || harnessProc.stdout())}`)
      }
      let response
      try {
        response = await fetch(endpointUrl, {
          cache: 'no-store',
          signal: AbortSignal.timeout(DEV_ENDPOINT_REQUEST_TIMEOUT_MS),
        })
      } catch {
        return null
      }
      if (response.status !== 200) {
        throw new Error(`开发桥接端点状态码应为 200，实际 ${response.status}`)
      }
      const cacheControl = String(response.headers.get('cache-control') || '')
      assert(
        cacheControl.toLowerCase().includes('no-store'),
        `开发桥接端点 Cache-Control 缺少 no-store：${cacheControl || '(空)'}`,
      )
      const payload = await response.json()
      const url = String(payload?.url || '').trim()
      const token = String(payload?.token || '').trim()
      const dataDir = String(payload?.dataDir || '').trim()
      assert(url.startsWith('ws://127.0.0.1:'), `开发桥接端点 url 不是本机 WebSocket 地址：${url || '(空)'}`)
      assert(token !== '', '开发桥接端点 token 为空')
      assert(dataDir !== '', '开发桥接端点 dataDir 为空')
      assert(samePath(dataDir, expectedDataDir), `开发桥接端点 dataDir 与隔离目录不一致：${dataDir} ≠ ${expectedDataDir}`)
      return { url, token, dataDir, endpointUrl, cacheControl }
    },
    { timeoutMs: DEV_ENDPOINT_TIMEOUT_MS, intervalMs: 250 },
  )
}

async function verifySidecarRpc(endpoint, fixture) {
  const rpc = await SidecarRpcClient.connect(endpoint.url, endpoint.token)
  try {
    const health = await requestOk(rpc, 'aiOnce.health', {}, 'aiOnce.health')
    recordCheck('health', assertHealthPayload(health, fixture.dataVersion))

    const data = await requestOk(rpc, 'aiOnce.data.get', {}, 'aiOnce.data.get')
    recordCheck('data.get', assertDataPayload(data, fixture.expectedData))

    const history = await requestOk(rpc, 'aiOnce.history.list', {}, 'aiOnce.history.list')
    recordCheck('history.list', assertHistoryPayload(history, fixture.expectedHistory))

    let matchedEntries = 0
    let matchedImages = 0
    for (const expectedEntry of fixture.expectedHistory.items) {
      const entry = await requestOk(
        rpc,
        'aiOnce.history.entry',
        { id: expectedEntry.id },
        `aiOnce.history.entry(${expectedEntry.id})`,
      )
      const detail = assertHistoryEntryPayload(
        entry,
        expectedEntry,
        (fileName) => fs.readFileSync(path.join(endpoint.dataDir, 'history-images', fileName)),
      )
      matchedEntries += 1
      matchedImages += detail.imageCount
    }
    recordCheck('history.entry', { entries: matchedEntries, images: matchedImages })
  } finally {
    rpc.close()
  }
}

async function runManagedScenario(backendExe) {
  const session = createSession('ai-once-verify-testdata', { repoRoot: REPO_ROOT })
  try {
    const webPort = session.trackPort(await reserveLoopbackPort())
    const fixture = generateManagedFixtures(session.dataDir)
    recordCheck('generate-fixtures', {
      dataVersion: fixture.dataVersion,
      showcase: fixture.showcaseCounts,
      inject: fixture.injectCounts,
    })

    const harness = session.spawn(
      'dev-web-harness',
      process.execPath,
      [
        HARNESS_SCRIPT,
        '--web-port',
        String(webPort),
        '--data-dir',
        session.dataDir,
        '--temp-dir',
        session.tempDir,
        '--backend-exe',
        backendExe,
        '--vite-cache-dir',
        path.join(session.tempDir, 'vite-cache'),
      ],
      {
        cwd: REPO_ROOT,
        env: session.isolatedEnv(),
      },
    )
    recordCheck('instance-up', { sessionId: session.id, webPort })

    const endpoint = await waitForDevEndpoint(webPort, session.dataDir, harness)
    const wsPort = Number(new URL(endpoint.url).port)
    if (Number.isInteger(wsPort) && wsPort > 0) session.trackPort(wsPort)
    recordCheck('dev-endpoint', {
      url: endpoint.url,
      dataDir: endpoint.dataDir,
      cacheControl: endpoint.cacheControl,
    })

    await verifySidecarRpc(endpoint, fixture)

    const images = assertHistoryImages(session.dataDir, fixture.showcaseCounts.images)
    recordCheck('history-images', images)

    await session.stopAll()
    await session.assertTrackedPortsClosed()
    session.assertSentinelClean('verify-testdata')
    session.assertWorkspaceClean('verify-testdata')
    recordCheck('isolation-clean', { portsClosed: true, sentinelClean: true, workspaceClean: true })
  } finally {
    await session.close({ verifyPorts: false })
  }
}

// ---------------------------------------------------------------------------
// 场景 B：冻结异常样本反证、旧版迁移与 clean 安全回收
// ---------------------------------------------------------------------------

function waitForSidecarReady(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let settled = false
    const timer = setTimeout(() => settle(new Error(`等待侧车 ready 帧超时（${timeoutMs}ms）`)), timeoutMs)

    function settle(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
      if (error) reject(error)
      else resolve(value)
    }

    function onData(chunk) {
      buffer += chunk.toString('utf8')
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (line === '') continue
        let frame = null
        try {
          frame = JSON.parse(line)
        } catch {
          continue
        }
        if (frame?.type !== 'ready') continue
        const url = String(frame?.ipc?.url || '').trim()
        if (!url.startsWith('ws://127.0.0.1:')) {
          settle(new Error(`侧车 ready 帧的 ipc.url 不合法：${url || '(空)'}`))
          return
        }
        settle(null, { url })
      }
    }

    function onExit(code, signal) {
      settle(new Error(`侧车在就绪前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`))
    }

    function onError(error) {
      settle(new Error(`侧车启动失败：${errorText(error)}`))
    }

    child.stdout.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
  })
}

function stopSidecar(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
    }, STOP_CHILD_TIMEOUT_MS)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      child.kill()
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

function copyDirectory(sourceDir, targetDir) {
  fs.cpSync(sourceDir, targetDir, { recursive: true })
}

function assertStartupRejected(backendExe, sourceDir, workRoot, variantName, corruptFileName) {
  const dataDir = path.join(workRoot, `${variantName}-copy`)
  copyDirectory(sourceDir, dataDir)
  const corruptPath = path.join(dataDir, corruptFileName)
  const originalBytes = fs.readFileSync(corruptPath)
  const token = crypto.randomBytes(32).toString('hex')

  const result = spawnSync(backendExe, ['-data-dir', dataDir, '-token', token], {
    cwd: REPO_ROOT,
    env: process.env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: SIDECAR_EXIT_TIMEOUT_MS,
  })
  if (result.error) throw new Error(`${variantName} 侧车无法执行：${errorText(result.error)}`)
  const stderr = String(result.stderr || '')
  assert(
    result.status !== 0 && result.status !== null,
    `${variantName} 侧车应显式失败，实际退出码 ${result.status ?? 'null'}`,
  )
  assert(
    stderr.includes('unexpected end of JSON input'),
    `${variantName} 侧车 stderr 未报告 JSON 解析失败：${compactOutput(stderr)}`,
  )
  const afterBytes = fs.readFileSync(corruptPath)
  nodeAssert.ok(afterBytes.equals(originalBytes), `${variantName} 的损坏字节被侧车静默覆盖`)
  return { status: result.status, errorLine: compactOutput(stderr, 300) }
}

async function runLegacyMigration(backendExe, sourceDir, workRoot, expectedDataVersion) {
  const dataDir = path.join(workRoot, 'legacy-settings-copy')
  copyDirectory(sourceDir, dataDir)
  assert(
    fs.readdirSync(dataDir).length === 1 && fs.existsSync(path.join(dataDir, 'settings.json')),
    '迁移副本初始状态必须是仅含 settings.json',
  )

  const token = crypto.randomBytes(32).toString('hex')
  const child = spawn(backendExe, ['-data-dir', dataDir, '-token', token], {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })

  let rpc = null
  try {
    const ready = await waitForSidecarReady(child, SIDECAR_READY_TIMEOUT_MS)
    rpc = await SidecarRpcClient.connect(ready.url, token)
    const health = await requestOk(rpc, 'aiOnce.health', {}, 'aiOnce.health（legacy-settings）')
    assertHealthPayload(health, expectedDataVersion)
    const data = await requestOk(rpc, 'aiOnce.data.get', {}, 'aiOnce.data.get（legacy-settings）')
    return { data }
  } catch (error) {
    throw new Error(`${errorText(error)}${stderr ? `\n侧车 stderr：${compactOutput(stderr)}` : ''}`)
  } finally {
    if (rpc) rpc.close()
    await stopSidecar(child)
  }
}

function assertMigratedDocuments(dataDir, expectedDataVersion) {
  for (const fileName of ['data.json', '_migrations.json', '_meta.json', 'history.json']) {
    assert(fs.existsSync(path.join(dataDir, fileName)), `迁移后缺少文件：${fileName}`)
  }
  const data = readJsonFile(path.join(dataDir, 'data.json'), '迁移后的 data.json')
  const provider = data.settings.providers[0]
  const space = data.spaces[0]
  const migrations = readJsonFile(path.join(dataDir, '_migrations.json'), '迁移后的 _migrations.json')

  nodeAssert.equal(data.version, expectedDataVersion)
  nodeAssert.equal(provider.name, '历史迁移供应商')
  nodeAssert.equal(provider.baseUrl, 'http://127.0.0.1:19001/v1')
  nodeAssert.equal(provider.apiKey, 'td-legacy-placeholder-key')
  nodeAssert.equal(space.defaultModelByProvider[provider.id], 'legacy-demo-model')
  nodeAssert.equal(space.templates[0].systemPrompt, '你是一个历史迁移样本助手。')
  nodeAssert.equal(migrations.items.length, 1)
  nodeAssert.equal(migrations.items[0].id, `to-data-v${expectedDataVersion}`)
  nodeAssert.equal(migrations.items[0].source, 'settings.json/history.json')
  return data
}

async function runLegacyScenario(backendExe, tempRoot) {
  const outDir = path.join(tempRoot, 'frozen')
  const generated = runTestdata(
    ['generate', '--out', outDir, '--topics', 'corrupt-and-legacy', '--json'],
    'corrupt-and-legacy 生成',
  )
  assert(generated.ok === true, 'corrupt-and-legacy 生成未返回 ok: true')
  const variantCounts = generated.counts?.['corrupt-and-legacy'] ?? {}
  for (const variant of ['corrupt-data', 'corrupt-history', 'legacy-settings']) {
    assert(fs.existsSync(path.join(outDir, variant)), `缺少冻结变体目录：${variant}`)
  }
  recordCheck('legacy-generate', {
    topics: generated.topics,
    variants: variantCounts.variants,
    files: variantCounts.files,
  })

  const legacySource = path.join(outDir, 'legacy-settings')
  const legacySourceBytes = fs.readFileSync(path.join(legacySource, 'settings.json'))
  const legacy = await runLegacyMigration(backendExe, legacySource, tempRoot, generated.dataVersion)
  const migratedData = assertMigratedDocuments(
    path.join(tempRoot, 'legacy-settings-copy'),
    generated.dataVersion,
  )
  nodeAssert.deepEqual(legacy.data, migratedData, '迁移后的 RPC 读回结果与磁盘文件不一致')
  nodeAssert.equal(fs.readdirSync(legacySource).length, 1, '原冻结目录不应被迁移过程修改')
  nodeAssert.ok(
    fs.readFileSync(path.join(legacySource, 'settings.json')).equals(legacySourceBytes),
    '原冻结目录的 settings.json 字节不应变化',
  )
  recordCheck('legacy-migrated', {
    version: migratedData.version,
    provider: migratedData.settings.providers[0].name,
    source: 'settings.json/history.json',
  })

  const corruptData = assertStartupRejected(
    backendExe,
    path.join(outDir, 'corrupt-data'),
    tempRoot,
    'corrupt-data',
    'data.json',
  )
  recordCheck('corrupt-data-rejected', corruptData)

  const corruptHistory = assertStartupRejected(
    backendExe,
    path.join(outDir, 'corrupt-history'),
    tempRoot,
    'corrupt-history',
    'history.json',
  )
  recordCheck('corrupt-history-rejected', corruptHistory)

  const cleaned = runTestdata(['clean', '--out', outDir, '--json'], '测试数据清理')
  assert(cleaned.ok === true, 'eucli-testdata clean 未返回 ok: true')
  assert(cleaned.removed === true, 'eucli-testdata clean 未返回 removed: true')
  assert(!fs.existsSync(outDir), `eucli-testdata clean 后目录仍然存在：${outDir}`)
  recordCheck('clean-removed', { outDir, removed: cleaned.removed })

  const plainDir = path.join(tempRoot, 'plain-dir')
  const keepPath = path.join(plainDir, 'keep.txt')
  fs.mkdirSync(plainDir, { recursive: true })
  fs.writeFileSync(keepPath, 'keep')
  const refused = runProcess(process.execPath, [TESTDATA_CLI, 'clean', '--out', plainDir, '--json'], {
    timeoutMs: 60_000,
  })
  assert(refused.status === 1, `非生成器目录 clean 应失败，实际退出码 ${refused.status ?? 'null'}`)
  const refusedPayload = parseJsonOutput(refused.stderr, 'clean 拒绝输出')
  assert(refusedPayload.ok === false, 'clean 拒绝输出应包含 ok: false')
  assert(/清单/u.test(String(refusedPayload.error)), `clean 拒绝原因未指向清单：${String(refusedPayload.error)}`)
  nodeAssert.equal(fs.readFileSync(keepPath, 'utf8'), 'keep')
  recordCheck('clean-refused', { error: refusedPayload.error })
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

function buildBackend(tempDir) {
  const backendExe = path.join(tempDir, SIDECAR_EXE_NAME)
  log('现场编译最新 backend-go 侧车到临时目录…')
  const build = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
    timeout: BACKEND_BUILD_TIMEOUT_MS,
    env: process.env,
  })
  if (build.error) throw new Error(`无法执行 go 编译：${errorText(build.error)}`)
  if (build.status !== 0) throw new Error(`go build 失败（退出码 ${build.status ?? 'null'}）`)
  assert(fs.existsSync(backendExe) && fs.statSync(backendExe).size > 0, `go build 未产出有效侧车：${backendExe}`)
  return backendExe
}

async function main() {
  if (process.argv.includes('-h') || process.argv.includes('--help')) {
    process.stdout.write(
      '用法：node .dev-tools/general-verification-tools/verify-testdata/run.mjs\n' +
        '说明：在仓内自隔离会话内端到端验证 eucli-testdata、真实侧车 RPC、异常样本反证与旧版迁移。\n',
    )
    return 0
  }
  const startedAt = Date.now()
  let tempRoot = ''
  try {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-once-verify-testdata-'))
    log(`临时目录：${tempRoot}`)

    const backendExe = buildBackend(tempRoot)
    recordCheck('backend-build', { backendExe })

    await runManagedScenario(backendExe)
    await runLegacyScenario(backendExe, tempRoot)

    log(`PASS：verify-testdata 全部 ${checks.length} 项检查通过（总耗时 ${Date.now() - startedAt}ms）`)
    return 0
  } catch (error) {
    warn(`失败：${errorText(error)}`)
    return 1
  } finally {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
      log(`已清理临时目录：${tempRoot}`)
    }
  }
}

const invokedUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
const isMain = IS_WINDOWS
  ? invokedUrl.toLowerCase() === import.meta.url.toLowerCase()
  : invokedUrl === import.meta.url

if (isMain) {
  main().then((code) => {
    process.exitCode = code
  })
}
