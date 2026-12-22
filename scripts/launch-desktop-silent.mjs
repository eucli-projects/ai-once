#!/usr/bin/env node
// 完整静默实机档启动器：把源应用目录复制到隔离临时目录，通过 CLI 参数静默拉起桌面客户端。
//
// 纯 Node ESM、零第三方依赖；支持 CLI 参数与环境变量（优先级 CLI > Env），绝不改写源应用目录。
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

function parseCliArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    const readVal = (flag) => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${flag} 缺少取值`)
      i += 1
      return argv[i]
    }
    if (token === '--app-dir') out.appDir = readVal('--app-dir')
    else if (token.startsWith('--app-dir=')) out.appDir = token.slice('--app-dir='.length)
    else if (token === '--temp-dir') out.tempDir = readVal('--temp-dir')
    else if (token.startsWith('--temp-dir=')) out.tempDir = token.slice('--temp-dir='.length)
    else if (token === '--data-dir') out.dataDir = readVal('--data-dir')
    else if (token.startsWith('--data-dir=')) out.dataDir = token.slice('--data-dir='.length)
    else if (token === '--instance') out.instance = readVal('--instance')
    else if (token.startsWith('--instance=')) out.instance = token.slice('--instance='.length)
    else if (token === '--cdp-port') out.cdpPort = readVal('--cdp-port')
    else if (token.startsWith('--cdp-port=')) out.cdpPort = token.slice('--cdp-port='.length)
    else throw new Error(`未知参数：${token}`)
  }
  return out
}

function readRequired(cliVal, envName) {
  const value = cliVal !== undefined ? String(cliVal).trim() : String(process.env[envName] ?? '').trim()
  if (!value) throw new Error(`缺少必需配置（CLI 或环境变量 ${envName}）`)
  return value
}

function readPort(cliVal, envName) {
  const raw = readRequired(cliVal, envName)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`端口配置不合法（${envName}）：${raw}`)
  }
  return port
}

function log(message) {
  process.stderr.write(`[launch-desktop-silent] ${message}\n`)
}

const cli = parseCliArgs(process.argv.slice(2))
const sourceAppDir = path.resolve(readRequired(cli.appDir, 'AI_ONCE_SILENT_APP_DIR'))
const tempDir = path.resolve(readRequired(cli.tempDir, 'AI_ONCE_SILENT_TEMP_DIR'))
const cdpPort = readPort(cli.cdpPort, 'AI_ONCE_SILENT_CDP_PORT')
const instance = readRequired(cli.instance, 'AI_ONCE_SILENT_INSTANCE')
const dataDir = path.resolve(readRequired(cli.dataDir, 'AI_ONCE_SILENT_DATA_DIR'))

const sourceExe = path.join(sourceAppDir, 'ai-once.exe')
if (!fs.existsSync(sourceExe) || !fs.statSync(sourceExe).isFile()) {
  throw new Error(`源应用目录缺少 ai-once.exe：${sourceAppDir}`)
}

const runDir = path.join(tempDir, 'app')
const targetExe = path.join(runDir, 'ai-once.exe')
const poisonWebviewEnvDir = path.join(tempDir, 'poison-webview2-env')

fs.rmSync(runDir, { recursive: true, force: true })
fs.rmSync(poisonWebviewEnvDir, { recursive: true, force: true })
fs.mkdirSync(runDir, { recursive: true })
fs.cpSync(sourceAppDir, runDir, { recursive: true })

log(`源应用目录：${sourceAppDir}`)
log(`隔离应用目录：${runDir}`)
log(`隔离数据目录：${dataDir}`)
log(`毒化 WebView2 环境变量（应被忽略）：${poisonWebviewEnvDir}`)
log(`CDP 端口：${cdpPort}`)

let child = null
let shuttingDown = false

function killProcessTree(target) {
  if (!target || target.exitCode !== null || target.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(target.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    return
  }
  try {
    target.kill('SIGTERM')
  } catch {
    // 子进程已退出时无需处理。
  }
}

function shutdown(exitCode) {
  if (shuttingDown) return
  shuttingDown = true
  killProcessTree(child)
  process.exit(exitCode)
}

process.on('SIGINT', () => {
  log('收到 SIGINT，回收桌面进程树')
  shutdown(0)
})
process.on('SIGTERM', () => {
  log('收到 SIGTERM，回收桌面进程树')
  shutdown(0)
})

child = spawn(
  targetExe,
  [
    '--instance',
    instance,
    '--data-dir',
    dataDir,
    '--cdp-port',
    String(cdpPort),
    '--fw-launched',
    '--fw-action',
    'hide',
  ],
  {
    cwd: runDir,
    env: {
      ...process.env,
      WEBVIEW2_USER_DATA_FOLDER: poisonWebviewEnvDir,
    },
    stdio: 'inherit',
    windowsHide: true,
  },
)

child.on('error', (error) => {
  log(`桌面客户端启动失败：${error.message}`)
  shutdown(1)
})
child.on('exit', (code, signal) => {
  if (shuttingDown) return
  log(`桌面客户端已退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`)
  shutdown(code && code > 0 ? code : 1)
})
