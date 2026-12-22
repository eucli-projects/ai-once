#!/usr/bin/env node
// 轻量快检档开发桥接：拉起 Go 侧车，解析就绪帧后启动 Vite 开发服务器。
//
// 纯 Node ESM、零第三方依赖；支持 CLI 参数与环境变量（优先级 CLI > Env），
// 所有运行数据与 Vite 缓存收口在调用方传入的隔离目录内，绝不污染源码仓。
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseCliArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    const readVal = (flag) => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${flag} 缺少取值`)
      i += 1
      return argv[i]
    }
    if (token === '--web-port') out.webPort = readVal('--web-port')
    else if (token.startsWith('--web-port=')) out.webPort = token.slice('--web-port='.length)
    else if (token === '--data-dir') out.dataDir = readVal('--data-dir')
    else if (token.startsWith('--data-dir=')) out.dataDir = token.slice('--data-dir='.length)
    else if (token === '--temp-dir') out.tempDir = readVal('--temp-dir')
    else if (token.startsWith('--temp-dir=')) out.tempDir = token.slice('--temp-dir='.length)
    else if (token === '--backend-exe') out.backendExe = readVal('--backend-exe')
    else if (token.startsWith('--backend-exe=')) out.backendExe = token.slice('--backend-exe='.length)
    else if (token === '--vite-cache-dir') out.viteCacheDir = readVal('--vite-cache-dir')
    else if (token.startsWith('--vite-cache-dir=')) out.viteCacheDir = token.slice('--vite-cache-dir='.length)
    else if (token === '--backend-port') out.backendPort = readVal('--backend-port')
    else if (token.startsWith('--backend-port=')) out.backendPort = token.slice('--backend-port='.length)
    else throw new Error(`未知参数：${token}`)
  }
  return out
}

function readRequired(cliVal, envName) {
  const raw = cliVal !== undefined ? String(cliVal).trim() : String(process.env[envName] ?? '').trim()
  if (!raw) throw new Error(`缺少必需配置（CLI 或环境变量 ${envName}）`)
  return raw
}

function readPort(cliVal, envName, { allowZero = false, optional = false } = {}) {
  const raw = cliVal !== undefined ? String(cliVal).trim() : String(process.env[envName] ?? '').trim()
  if (!raw) {
    if (optional) return null
    throw new Error(`缺少必需端口配置（CLI 或环境变量 ${envName}）`)
  }
  const port = Number(raw)
  const valid = Number.isInteger(port) && ((port >= 1 && port <= 65535) || (allowZero && port === 0))
  if (!valid) {
    throw new Error(`端口配置不合法（${envName}）：${raw}`)
  }
  return port
}

function log(message) {
  process.stderr.write(`[dev-web-harness] ${message}\n`)
}

const cli = parseCliArgs(process.argv.slice(2))
const webPort = readPort(cli.webPort, 'AI_ONCE_HARNESS_WEB_PORT')
const dataDir = path.resolve(readRequired(cli.dataDir, 'AI_ONCE_HARNESS_DATA_DIR'))
const tempDir = path.resolve(readRequired(cli.tempDir, 'AI_ONCE_HARNESS_TEMP_DIR'))
const backendExe = path.resolve(readRequired(cli.backendExe, 'AI_ONCE_HARNESS_BACKEND_EXE'))
const backendPort = readPort(cli.backendPort, 'AI_ONCE_HARNESS_BACKEND_PORT', {
  allowZero: true,
  optional: true,
})
const viteCacheDir = path.resolve(
  cli.viteCacheDir !== undefined && String(cli.viteCacheDir).trim() !== ''
    ? String(cli.viteCacheDir).trim()
    : process.env.AI_ONCE_VITE_CACHE_DIR || path.join(tempDir, 'vite-cache'),
)

if (!fs.existsSync(backendExe) || !fs.statSync(backendExe).isFile()) {
  throw new Error(`侧车可执行文件不存在：${backendExe}`)
}

const sessionToken = crypto.randomBytes(32).toString('hex')
const viteEntry = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
if (!fs.existsSync(viteEntry)) {
  throw new Error(`Vite 入口不存在：${viteEntry}；请先运行 pnpm install`)
}

let backend = null
let vite = null
let backendReady = false
let shuttingDown = false

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    return
  }
  try {
    child.kill('SIGTERM')
  } catch {
    // 子进程已退出时无需处理。
  }
}

function shutdown(exitCode) {
  if (shuttingDown) return
  shuttingDown = true
  killProcessTree(vite)
  killProcessTree(backend)
  process.exit(exitCode)
}

function startVite(backendUrl) {
  if (vite || shuttingDown) return
  log(`侧车就绪：${backendUrl}；启动 Vite（端口 ${webPort}）`)
  vite = spawn(
    process.execPath,
    [viteEntry, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        AI_ONCE_DEV_BACKEND_URL: backendUrl,
        AI_ONCE_DEV_BACKEND_TOKEN: sessionToken,
        AI_ONCE_DEV_DATA_DIR: dataDir,
        AI_ONCE_VITE_CACHE_DIR: viteCacheDir,
      },
      stdio: 'inherit',
      windowsHide: true,
    },
  )
  vite.on('error', (error) => {
    log(`Vite 启动失败：${error.message}`)
    shutdown(1)
  })
  vite.on('exit', (code, signal) => {
    if (shuttingDown) return
    log(`Vite 已退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`)
    shutdown(code && code > 0 ? code : 1)
  })
}

function handleBackendLine(line) {
  if (!line) return
  let frame = null
  try {
    frame = JSON.parse(line)
  } catch {
    log(`侧车输出：${line}`)
    return
  }
  if (frame?.type !== 'ready') {
    log(`侧车输出：${line}`)
    return
  }
  const url = String(frame?.ipc?.url ?? '')
  if (!url.startsWith('ws://127.0.0.1:')) {
    log(`侧车就绪帧的 url 不合法：${url || '(空)'}`)
    shutdown(1)
    return
  }
  backendReady = true
  startVite(url)
}

function startBackend() {
  log(`启动侧车：${backendExe}`)
  log(`隔离数据目录：${dataDir}`)
  log(`隔离临时目录：${tempDir}`)
  const backendArgs = ['-data-dir', dataDir, '-token', sessionToken]
  if (backendPort !== null) {
    backendArgs.push('-port', String(backendPort))
  }
  backend = spawn(backendExe, backendArgs, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      FW_APP_SESSION_TOKEN: sessionToken,
      FW_APP_DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let buffer = ''
  backend.stdout.setEncoding('utf8')
  backend.stdout.on('data', (chunk) => {
    buffer += chunk
    let newlineIndex = buffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim()
      buffer = buffer.slice(newlineIndex + 1)
      handleBackendLine(line)
      newlineIndex = buffer.indexOf('\n')
    }
  })
  backend.stderr.setEncoding('utf8')
  backend.stderr.on('data', (chunk) => {
    process.stderr.write(chunk)
  })
  backend.on('error', (error) => {
    log(`侧车启动失败：${error.message}`)
    shutdown(1)
  })
  backend.on('exit', (code, signal) => {
    if (shuttingDown) return
    if (buffer.trim()) handleBackendLine(buffer.trim())
    log(
      `${backendReady ? '侧车意外退出' : '侧车启动阶段退出'}（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`,
    )
    shutdown(code && code > 0 ? code : 1)
  })
}

process.on('SIGINT', () => {
  log('收到 SIGINT，回收进程树')
  shutdown(0)
})
process.on('SIGTERM', () => {
  log('收到 SIGTERM，回收进程树')
  shutdown(0)
})

try {
  startBackend()
} catch (error) {
  log(String(error?.message || error))
  shutdown(1)
}
