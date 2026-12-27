#!/usr/bin/env node
// 轻量快检档界面自动化验收原子（零外部依赖原生 CDP + 仓内自隔离会话）。
//
// 在临时隔离会话内编译（或复用）最新 Go 侧车并拉起 dev-web-harness，用无头 Chromium/Edge
// 经原生 CDP 驱动真实页面，完成新建空间交互与刷新后持久化回环，断言无控制台错误与未捕获异常；
// 结束后硬核验端口关闭、哨兵主目录零越界与源码工作区零污染。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  addInitScript,
  attachPageTarget,
  captureScreenshot,
  collectDiagnostics,
  createSession,
  evaluate,
  fillSelector,
  launchHeadlessBrowser,
  navigate,
  reload,
  reserveLoopbackPort,
  resolveBrowserExecutable,
  samePath,
  setViewport,
  waitForCondition,
  waitForPageTarget,
} from '../../common/node-cdp/index.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const HARNESS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'dev-web-harness.mjs')
const IS_WINDOWS = process.platform === 'win32'

const DEV_ENDPOINT_ROUTE = '/__ai_once_dev_endpoint'
const DEV_ENDPOINT_REQUEST_TIMEOUT_MS = 5_000
const SIDECAR_EXE_NAME = IS_WINDOWS ? 'ai-once-backend.exe' : 'ai-once-backend'
const SCREENSHOT_NAME = 'ui-light-verified.png'
const REPORT_NAME = 'verify-ui-light.report.json'
const SMOKE_SPACE_NAME = '烟测空间-01'

const HELP_TEXT = `轻量快检档界面自动化验收（verify-ui-light）

用法：
  node .dev-tools/general-verification-tools/verify-ui-light/run.mjs [选项]

选项：
  --backend-exe <path>  复用指定 ${SIDECAR_EXE_NAME}；缺省在临时隔离会话内现场编译
  -h, --help            显示本帮助
`

export function parseArgs(argv = []) {
  const options = { backendExe: '', help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--backend-exe') {
      const value = argv[index + 1]
      if (!value || value.startsWith('-')) throw new Error('参数 --backend-exe 缺少取值')
      options.backendExe = value
      index += 1
      continue
    }
    if (arg === '-h' || arg === '--help') {
      options.help = true
      continue
    }
    throw new Error(`未知参数：${arg}；使用 --help 查看用法`)
  }
  return options
}

function buildBackend(tempDir) {
  const backendExe = path.join(tempDir, SIDECAR_EXE_NAME)
  process.stdout.write('[verify-ui-light] 编译最新 Go 侧车到临时目录\n')
  const result = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (result.error) throw new Error(`无法启动 go build：${result.error.message}`)
  if (result.status !== 0) throw new Error(`go build 失败（退出码 ${result.status}）`)
  if (!fs.existsSync(backendExe)) throw new Error(`go build 未产出侧车：${backendExe}`)
  return backendExe
}

const INIT_ERROR_CAPTURE_SCRIPT = `
window.__aiOnceVerifyErrors = []
window.addEventListener('error', (event) => {
  window.__aiOnceVerifyErrors.push({ type: 'error', message: String(event.message || event.error || '') })
})
window.addEventListener('unhandledrejection', (event) => {
  window.__aiOnceVerifyErrors.push({ type: 'unhandledrejection', message: String(event.reason || '') })
})
`

const READY_EXPRESSION = `(() => {
  const candidates = Array.from(document.querySelectorAll('button')).filter(item =>
    (item.getAttribute('aria-label') || '').includes('新建空间') ||
    (item.textContent || '').includes('新建空间')
  )
  const button = candidates.find(item => item.offsetParent !== null) || candidates[0]
  const visible = !!button && button.offsetParent !== null
  return {
    ready: visible && !button.disabled && !document.body.innerText.includes('后台启动失败'),
    visible,
    disabled: button ? button.disabled : null,
    text: document.body.innerText.slice(0, 300),
  }
})()`

const UNCAUGHT_ERRORS_EXPRESSION = `Array.isArray(window.__aiOnceVerifyErrors) ? window.__aiOnceVerifyErrors : []`

const SPACE_STATE_EXPRESSION = `(() => ({
  present: document.body.innerText.includes(${JSON.stringify(SMOKE_SPACE_NAME)}),
  inList: Array.from(document.querySelectorAll('[aria-label]')).some(
    item => item.getAttribute('aria-label') === ${JSON.stringify(`打开空间 ${SMOKE_SPACE_NAME}`)}
  ),
  dialogOpen: !!document.querySelector('[role=dialog]'),
}))()`

const DIALOG_READY_EXPRESSION = `!!document.querySelector('[role=dialog] input')`

async function clickVisibleButton(connection, label, scopeSelector = '') {
  const clicked = await evaluate(
    connection,
    `(() => {
      const root = ${scopeSelector ? `document.querySelector(${JSON.stringify(scopeSelector)})` : 'document'}
      if (!root) return false
      const candidates = Array.from(root.querySelectorAll('button')).filter(btn => {
        const text = (btn.textContent || '').trim()
        const aria = (btn.getAttribute('aria-label') || '').trim()
        return text.includes(${JSON.stringify(label)}) || aria.includes(${JSON.stringify(label)})
      })
      const target = candidates.find(btn => btn.offsetParent !== null && !btn.disabled) || candidates.find(btn => btn.offsetParent !== null)
      if (!target) return false
      if (typeof target.focus === 'function') target.focus()
      target.click()
      return true
    })()`,
  )
  if (clicked !== true) {
    throw new Error(`未找到可点击按钮：${scopeSelector ? `${scopeSelector} ` : ''}${label}`)
  }
}

async function waitForDevEndpoint(webPort, dataDir, harness) {
  const url = `http://127.0.0.1:${webPort}${DEV_ENDPOINT_ROUTE}`
  return waitForCondition(
    'dev-web 开发桥接端点',
    async () => {
      if (harness.exited()) {
        throw new Error(`dev-web-harness 提前退出：\n${harness.stderr() || harness.stdout()}`)
      }
      let response
      try {
        response = await fetch(url, {
          cache: 'no-store',
          signal: AbortSignal.timeout(DEV_ENDPOINT_REQUEST_TIMEOUT_MS),
        })
      } catch {
        return null
      }
      if (!response.ok) return null
      const cacheControl = String(response.headers.get('cache-control') ?? '')
      const endpoint = await response.json()
      const endpointUrl = String(endpoint?.url ?? '')
      const endpointToken = String(endpoint?.token ?? '')
      const endpointDataDir = String(endpoint?.dataDir ?? '')
      const valid =
        cacheControl.toLowerCase().includes('no-store') &&
        endpointUrl.startsWith('ws://127.0.0.1:') &&
        endpointToken.length > 0 &&
        endpointDataDir.length > 0 &&
        samePath(endpointDataDir, dataDir)
      if (!valid) {
        throw new Error(`开发桥接端点校验失败：${JSON.stringify({ status: response.status, cacheControl, endpoint })}`)
      }
      return {
        status: response.status,
        cacheControl,
        url: endpointUrl,
        dataDir: endpointDataDir,
        tokenPresent: true,
      }
    },
    { timeoutMs: 60_000, intervalMs: 250 },
  )
}

async function runVerification(options) {
  const session = createSession('ai-once-ui-light', { repoRoot: REPO_ROOT })
  let browser = null
  let connection = null
  let diagnostics = null
  let keepOnFailure = false

  const report = {
    ok: false,
    sessionId: session.id,
    pageUrl: null,
    dataDir: session.dataDir,
    endpoint: null,
    checks: {},
    details: {},
    consoleErrors: [],
    uncaughtErrors: [],
    screenshot: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  }

  try {
    let backendExe = options.backendExe ? path.resolve(options.backendExe) : ''
    if (backendExe) {
      if (!fs.existsSync(backendExe) || !fs.statSync(backendExe).isFile()) {
        throw new Error(`--backend-exe 指向的文件不存在：${backendExe}`)
      }
      process.stdout.write(`[verify-ui-light] 复用侧车：${backendExe}\n`)
    } else {
      backendExe = buildBackend(session.tempDir)
    }

    const webPort = session.trackPort(await reserveLoopbackPort())
    const pageUrl = `http://127.0.0.1:${webPort}/`
    report.pageUrl = pageUrl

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

    const endpoint = await waitForDevEndpoint(webPort, session.dataDir, harness)
    const wsPort = Number(new URL(endpoint.url).port)
    if (Number.isInteger(wsPort) && wsPort > 0) session.trackPort(wsPort)
    report.endpoint = endpoint
    report.checks.devEndpoint = true

    const browserPath = resolveBrowserExecutable()
    if (!browserPath) {
      throw new Error('未找到可用的 Chromium/Edge 可执行文件；可用 FAST_WINDOW_CDP_BROWSER 指定')
    }
    browser = await launchHeadlessBrowser({
      executablePath: browserPath,
      profileDir: path.join(session.tempDir, 'browser-profile'),
    })
    const targets = await waitForPageTarget(browser.port, { timeoutMs: 20_000 })
    connection = await attachPageTarget(targets[0])
    diagnostics = collectDiagnostics(connection)

    await setViewport(connection, 1280, 800)
    await addInitScript(connection, INIT_ERROR_CAPTURE_SCRIPT)
    await navigate(connection, pageUrl, { timeoutMs: 60_000 })

    const ready = await waitForCondition(
      '主界面就绪',
      async () => {
        const state = await evaluate(connection, READY_EXPRESSION)
        return state?.ready === true ? state : null
      },
      { timeoutMs: 60_000, intervalMs: 200 },
    )
    report.checks.mainReady = true
    report.details.mainReady = ready

    await clickVisibleButton(connection, '新建空间')
    await waitForCondition(
      '新建空间弹窗',
      async () => (await evaluate(connection, DIALOG_READY_EXPRESSION)) === true,
      { timeoutMs: 20_000, intervalMs: 150 },
    )
    await fillSelector(connection, "[role='dialog'] input", SMOKE_SPACE_NAME)
    await clickVisibleButton(connection, '创建', "[role='dialog']")

    const created = await waitForCondition(
      '空间创建结果',
      async () => {
        const state = await evaluate(connection, SPACE_STATE_EXPRESSION)
        return state?.present === true && state?.inList === true && state?.dialogOpen === false ? state : null
      },
      { timeoutMs: 20_000, intervalMs: 150 },
    )
    report.checks.spaceCreated = true
    report.details.spaceCreated = created

    const uncaughtBeforeReload = await evaluate(connection, UNCAUGHT_ERRORS_EXPRESSION)
    await reload(connection, { ignoreCache: true })
    await waitForCondition(
      '刷新后主界面就绪',
      async () => {
        const state = await evaluate(connection, READY_EXPRESSION)
        return state?.ready === true ? state : null
      },
      { timeoutMs: 60_000, intervalMs: 200 },
    )
    const persisted = await waitForCondition(
      '刷新后空间持久化',
      async () => {
        const state = await evaluate(connection, SPACE_STATE_EXPRESSION)
        return state?.present === true && state?.inList === true ? state : null
      },
      { timeoutMs: 20_000, intervalMs: 150 },
    )
    report.checks.spacePersistedAfterReload = true
    report.details.spacePersisted = persisted

    const uncaughtAfterReload = await evaluate(connection, UNCAUGHT_ERRORS_EXPRESSION)
    report.uncaughtErrors = [
      ...(Array.isArray(uncaughtBeforeReload) ? uncaughtBeforeReload : []),
      ...(Array.isArray(uncaughtAfterReload) ? uncaughtAfterReload : []),
      ...diagnostics.pageErrors,
    ]
    report.checks.noUncaughtErrors = report.uncaughtErrors.length === 0

    report.consoleErrors = diagnostics.consoleErrors.slice()
    report.checks.noConsoleErrors = report.consoleErrors.length === 0

    const screenshotBytes = await captureScreenshot(connection, path.join(session.evidenceDir, SCREENSHOT_NAME))
    report.screenshot = { file: SCREENSHOT_NAME, bytes: screenshotBytes }
    report.checks.screenshot = screenshotBytes > 1024

    const failedChecks = Object.entries(report.checks).filter(([, value]) => value !== true)
    if (failedChecks.length > 0) {
      throw new Error(`验收项未通过：${failedChecks.map(([name]) => name).join('、')}`)
    }

    diagnostics.dispose()
    diagnostics = null
    connection.close()
    connection = null
    await browser.close()
    browser = null

    await session.stopAll()
    await session.assertTrackedPortsClosed()
    session.assertSentinelClean('verify-ui-light')
    session.assertWorkspaceClean('verify-ui-light')

    report.ok = true
    report.finishedAt = new Date().toISOString()
    session.writeEvidenceJson(REPORT_NAME, report)
    process.stdout.write(
      `[verify-ui-light] 全部通过：session=${session.id} screenshot=${screenshotBytes}B\n`,
    )
    return 0
  } catch (error) {
    keepOnFailure = true
    report.error = String(error?.message || error)
    report.finishedAt = new Date().toISOString()
    const reportPath = session.writeEvidenceJson(REPORT_NAME, report)
    process.stderr.write(`[verify-ui-light] 验收失败：${report.error}\n`)
    process.stderr.write(`[verify-ui-light] 留证报告：${reportPath}\n`)
    return 1
  } finally {
    diagnostics?.dispose()
    connection?.close()
    if (browser) await browser.close()
    await session.close({ keepDir: keepOnFailure, verifyPorts: false })
  }
}

async function main(argv) {
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return 0
  }
  return await runVerification(options)
}

const isDirectRun =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      process.stderr.write(`[verify-ui-light] ${String(error?.message || error)}\n`)
      process.exitCode = 2
    })
}
