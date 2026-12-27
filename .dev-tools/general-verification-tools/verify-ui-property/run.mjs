#!/usr/bin/env node
// 界面级随机属性探索原子（零外部依赖原生 CDP + 仓内自隔离会话）。
//
// 以确定性 Mulberry32 伪随机序列驱动无头 Chromium/Edge 连续执行加权交互动作，
// 每一步校验硬不变量；失败时保留故障截图、完整动作轨迹与可复现命令。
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
  pressKey,
  reload,
  reserveLoopbackPort,
  resolveBrowserExecutable,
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
const REPORT_NAME = 'verify-ui-property.report.json'
const FINAL_SCREENSHOT_NAME = 'ui-property-final.png'
const FAILURE_SCREENSHOT_NAME = 'ui-property-failure.png'

const DEFAULT_SEED = 20261210
const DEFAULT_STEPS = 24
const MIN_STEPS = 1
const MAX_STEPS = 500
const MAX_SPACES = 8
const SEED_LIMIT = Number.MAX_SAFE_INTEGER

const HELP_TEXT = `界面级随机属性探索（verify-ui-property）

用法：
  node .dev-tools/general-verification-tools/verify-ui-property/run.mjs [选项]

选项：
  --seed <safeInt>      非负安全整数伪随机种子，默认 ${DEFAULT_SEED}
  --steps <1..${MAX_STEPS}>  随机交互步数，默认 ${DEFAULT_STEPS}
  --backend-exe <path>  复用指定 ${SIDECAR_EXE_NAME}；缺省在临时隔离会话内现场编译
  -h, --help            显示本帮助

同一 seed 与 steps 会得到完全相同的动作序列；失败报告包含可直接复现的命令。
`

function parseSafeInt(raw, label, { min, max }) {
  const text = String(raw)
  if (!/^\d+$/.test(text)) throw new Error(`参数 ${label} 必须是十进制非负整数，收到：${text}`)
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`参数 ${label} 超出允许范围 ${min}..${max}：${text}`)
  }
  return value
}

export function parseArgs(argv = []) {
  const options = {
    seed: DEFAULT_SEED,
    steps: DEFAULT_STEPS,
    backendExe: '',
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--seed' || arg === '--steps' || arg === '--backend-exe') {
      const value = argv[index + 1]
      if (!value || value.startsWith('-')) throw new Error(`参数 ${arg} 缺少取值`)
      if (arg === '--seed') options.seed = parseSafeInt(value, '--seed', { min: 0, max: SEED_LIMIT })
      if (arg === '--steps') options.steps = parseSafeInt(value, '--steps', { min: MIN_STEPS, max: MAX_STEPS })
      if (arg === '--backend-exe') options.backendExe = value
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
  process.stdout.write('[verify-ui-property] 编译最新 Go 侧车到临时目录\n')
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

/** 纯确定性伪随机数生成器：同一 seed 必然产生同一序列。 */
export function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const INIT_ERROR_CAPTURE_SCRIPT = `
window.__aiOncePropertyErrors = []
window.addEventListener('error', (event) => {
  window.__aiOncePropertyErrors.push({ type: 'error', message: String(event.message || event.error || '') })
})
window.addEventListener('unhandledrejection', (event) => {
  window.__aiOncePropertyErrors.push({ type: 'unhandledrejection', message: String(event.reason || '') })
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

const UNCAUGHT_ERRORS_EXPRESSION = `Array.isArray(window.__aiOncePropertyErrors) ? window.__aiOncePropertyErrors : []`
const DIALOG_STATE_EXPRESSION = `(() => { const dialog = document.querySelector('[role=dialog]'); return { open: !!dialog, text: dialog ? String(dialog.innerText || '').slice(0, 200) : '' }; })()`
const DIALOG_INPUT_READY_EXPRESSION = `!!document.querySelector('[role=dialog] input')`
const DIALOG_CLOSED_EXPRESSION = `!document.querySelector('[role=dialog]')`
const SPACE_COUNT_EXPRESSION = `Array.from(document.querySelectorAll('[aria-label]')).filter(item => (item.getAttribute('aria-label') || '').startsWith('打开空间 ')).length`
const VIEWPORT_EXPRESSION = `({ width: window.innerWidth, height: window.innerHeight })`
const PAGE_STATE_EXPRESSION = `(() => {
  const topbar = document.querySelector('[data-area=topbar]')
  const content = document.querySelector('[data-area=content]')
  const bodyText = String(document.body?.innerText || '').trim()
  const root = document.documentElement
  return {
    topbarHeight: topbar ? topbar.getBoundingClientRect().height : 0,
    contentHeight: content ? content.getBoundingClientRect().height : 0,
    bodyTextLength: bodyText.length,
    startupFailed: bodyText.includes('后台启动失败'),
    overflowX: Math.max(0, root.scrollWidth - root.clientWidth),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    visibleButtons: Array.from(document.querySelectorAll('button')).filter(item => item.offsetParent !== null).length,
    dialogOpen: !!document.querySelector('[role=dialog]'),
  }
})()`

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

async function dispatchNavigationKey(connection, key) {
  if (key === 'Shift+Tab') {
    await connection.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9,
      modifiers: 8,
    })
    await connection.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9,
      modifiers: 8,
    })
    return
  }
  await pressKey(connection, key)
}

async function waitForReady(connection) {
  return waitForCondition(
    '主界面就绪',
    async () => {
      const state = await evaluate(connection, READY_EXPRESSION)
      return state?.ready === true ? state : null
    },
    { timeoutMs: 60_000, intervalMs: 200 },
  )
}

async function waitForDialogOpen(connection) {
  return waitForCondition(
    '对话框打开',
    async () => {
      const state = await evaluate(connection, DIALOG_STATE_EXPRESSION)
      return state?.open === true ? state : null
    },
    { timeoutMs: 20_000, intervalMs: 150 },
  )
}

async function waitForDialogInput(connection) {
  return waitForCondition(
    '对话框输入框就绪',
    async () => (await evaluate(connection, DIALOG_INPUT_READY_EXPRESSION)) === true,
    { timeoutMs: 20_000, intervalMs: 150 },
  )
}

async function waitForDialogClosed(connection) {
  return waitForCondition(
    '对话框关闭',
    async () => (await evaluate(connection, DIALOG_CLOSED_EXPRESSION)) === true,
    { timeoutMs: 20_000, intervalMs: 150 },
  )
}

const VIEWPORTS = [
  [1280, 800],
  [1100, 780],
  [920, 860],
  [1440, 900],
  [760, 720],
]

const NAVIGATION_KEYS = ['Tab', 'Shift+Tab', 'Escape', 'ArrowDown', 'ArrowUp']

const SETTINGS_TARGETS = [
  { open: '供应商设置', close: '取消' },
  { open: '应用设置', close: '关闭' },
]

const ACTION_WEIGHTS = [
  { name: 'open_create_space_and_cancel', weight: 3 },
  { name: 'create_space_or_fill_name', weight: 3 },
  { name: 'toggle_settings_dialog', weight: 2 },
  { name: 'reload_page', weight: 1 },
  { name: 'resize_viewport', weight: 2 },
  { name: 'press_navigation_key', weight: 2 },
]

async function actionOpenCreateSpaceAndCancel({ connection }) {
  const before = await evaluate(connection, SPACE_COUNT_EXPRESSION)
  await clickVisibleButton(connection, '新建空间')
  await waitForDialogInput(connection)
  await clickVisibleButton(connection, '取消', "[role='dialog']")
  await waitForDialogClosed(connection)
  const after = await evaluate(connection, SPACE_COUNT_EXPRESSION)
  if (after !== before) {
    throw new Error(`取消新建空间后空间数量变化：${before} -> ${after}`)
  }
  return { mode: 'cancel', spaceCount: before }
}

async function actionCreateSpaceOrFillName({ connection, step }) {
  const before = await evaluate(connection, SPACE_COUNT_EXPRESSION)
  await clickVisibleButton(connection, '新建空间')
  await waitForDialogInput(connection)
  const name = `属性空间-${String(step).padStart(3, '0')}`
  await fillSelector(connection, "[role='dialog'] input", name)

  if (before >= MAX_SPACES) {
    await clickVisibleButton(connection, '取消', "[role='dialog']")
    await waitForDialogClosed(connection)
    const after = await evaluate(connection, SPACE_COUNT_EXPRESSION)
    if (after !== before) {
      throw new Error(`空间数量达到上限后取消仍发生变化：${before} -> ${after}`)
    }
    return { mode: 'cancel-at-cap', name, spaceCount: before }
  }

  await clickVisibleButton(connection, '创建', "[role='dialog']")
  await waitForCondition(
    '空间创建完成',
    async () => {
      const state = await evaluate(connection, DIALOG_STATE_EXPRESSION)
      const count = await evaluate(connection, SPACE_COUNT_EXPRESSION)
      return state?.open === false && count === before + 1 ? { dialog: state, count } : null
    },
    { timeoutMs: 20_000, intervalMs: 150 },
  )
  return { mode: 'create', name, spaceCount: before + 1 }
}

async function actionToggleSettingsDialog({ connection, rng }) {
  const target = SETTINGS_TARGETS[Math.floor(rng() * SETTINGS_TARGETS.length)]
  await clickVisibleButton(connection, target.open)
  const opened = await waitForDialogOpen(connection)
  await clickVisibleButton(connection, target.close, "[role='dialog']")
  await waitForDialogClosed(connection)
  return { opened: target.open, closedBy: target.close, dialogText: opened?.text ?? '' }
}

async function actionResizeViewport({ connection, rng }) {
  const [width, height] = VIEWPORTS[Math.floor(rng() * VIEWPORTS.length)]
  await setViewport(connection, width, height)
  const applied = await waitForCondition(
    `视口调整为 ${width}x${height}`,
    async () => {
      const size = await evaluate(connection, VIEWPORT_EXPRESSION)
      return Math.abs(size.width - width) <= 1 && Math.abs(size.height - height) <= 1 ? size : null
    },
    { timeoutMs: 15_000, intervalMs: 100 },
  )
  return { requested: { width, height }, applied }
}

async function actionPressNavigationKey({ connection, rng }) {
  const key = NAVIGATION_KEYS[Math.floor(rng() * NAVIGATION_KEYS.length)]
  await dispatchNavigationKey(connection, key)
  return { key }
}

async function actionReloadPage({ connection }) {
  const spaceCountBefore = await evaluate(connection, SPACE_COUNT_EXPRESSION)
  await reload(connection, { ignoreCache: true })
  await waitForReady(connection)
  const persisted = await waitForCondition(
    '刷新后空间列表恢复',
    async () => {
      const spaceCount = await evaluate(connection, SPACE_COUNT_EXPRESSION)
      return spaceCount === spaceCountBefore ? spaceCount : null
    },
    { timeoutMs: 20_000, intervalMs: 150 },
  )
  return { reloaded: true, spaceCount: persisted }
}

const ACTION_HANDLERS = {
  open_create_space_and_cancel: actionOpenCreateSpaceAndCancel,
  create_space_or_fill_name: actionCreateSpaceOrFillName,
  toggle_settings_dialog: actionToggleSettingsDialog,
  resize_viewport: actionResizeViewport,
  press_navigation_key: actionPressNavigationKey,
  reload_page: actionReloadPage,
}

function pickWeightedAction(rng) {
  const total = ACTION_WEIGHTS.reduce((sum, action) => sum + action.weight, 0)
  let cursor = rng() * total
  for (const action of ACTION_WEIGHTS) {
    cursor -= action.weight
    if (cursor < 0) return action
  }
  return ACTION_WEIGHTS[ACTION_WEIGHTS.length - 1]
}

async function collectInvariants(connection, diagnostics) {
  const pageState = await evaluate(connection, PAGE_STATE_EXPRESSION)
  const uncaughtErrors = [
    ...(await evaluate(connection, UNCAUGHT_ERRORS_EXPRESSION)),
    ...diagnostics.pageErrors,
  ]
  const consoleErrorCount = diagnostics.consoleErrors.length
  const overflowTolerance = Math.max(24, Math.ceil(pageState.viewportWidth * 0.02))
  const checks = {
    noUncaughtErrors: uncaughtErrors.length === 0,
    noConsoleErrors: consoleErrorCount === 0,
    topbarMounted: pageState.topbarHeight > 20,
    contentMounted: pageState.contentHeight > 0,
    notStartupFailed: pageState.startupFailed === false && pageState.bodyTextLength > 20,
    noHorizontalOverflow: pageState.overflowX <= overflowTolerance,
    interactiveControls: pageState.visibleButtons > 0,
  }
  const failed = Object.entries(checks)
    .filter(([, passed]) => passed !== true)
    .map(([name]) => name)
  return { checks, failed, pageState, uncaughtErrors, consoleErrorCount }
}

async function runVerification(options) {
  const { seed, steps } = options
  const reproduceCommand = `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed ${seed} --steps ${steps}`
  const session = createSession('ai-once-ui-property', { repoRoot: REPO_ROOT })
  let browser = null
  let connection = null
  let diagnostics = null
  let keepOnFailure = false

  const report = {
    ok: false,
    seed,
    steps,
    sessionId: session.id,
    pageUrl: null,
    dataDir: session.dataDir,
    actionSpace: ACTION_WEIGHTS.map((action) => ({ name: action.name, weight: action.weight })),
    trace: [],
    failedStep: null,
    consoleErrorCount: 0,
    uncaughtErrors: [],
    screenshot: null,
    reproduceCommand,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  }

  const rng = mulberry32(seed)

  try {
    let backendExe = options.backendExe ? path.resolve(options.backendExe) : ''
    if (backendExe) {
      if (!fs.existsSync(backendExe) || !fs.statSync(backendExe).isFile()) {
        throw new Error(`--backend-exe 指向的文件不存在：${backendExe}`)
      }
      process.stdout.write(`[verify-ui-property] 复用侧车：${backendExe}\n`)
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

    const endpoint = await waitForCondition(
      'dev-web 开发桥接端点',
      async () => {
        if (harness.exited()) {
          throw new Error(`dev-web-harness 提前退出：\n${harness.stderr() || harness.stdout()}`)
        }
        try {
          const response = await fetch(`http://127.0.0.1:${webPort}${DEV_ENDPOINT_ROUTE}`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(DEV_ENDPOINT_REQUEST_TIMEOUT_MS),
          })
          return response.ok ? await response.json() : null
        } catch {
          return null
        }
      },
      { timeoutMs: 60_000, intervalMs: 250 },
    )
    const wsPort = Number(new URL(String(endpoint.url)).port)
    if (Number.isInteger(wsPort) && wsPort > 0) session.trackPort(wsPort)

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
    await waitForReady(connection)

    for (let step = 1; step <= steps; step += 1) {
      const action = pickWeightedAction(rng)
      const enteredAt = new Date().toISOString()
      const entry = {
        step,
        action: action.name,
        weight: action.weight,
        detail: null,
        checks: null,
        pageState: null,
        uncaughtErrors: [],
        consoleErrorCount: 0,
        error: null,
        enteredAt,
        finishedAt: null,
      }
      report.trace.push(entry)
      try {
        entry.detail = await ACTION_HANDLERS[action.name]({ connection, rng, step })
        await waitForReady(connection)
        const invariants = await collectInvariants(connection, diagnostics)
        entry.checks = invariants.checks
        entry.pageState = invariants.pageState
        entry.uncaughtErrors = invariants.uncaughtErrors
        entry.consoleErrorCount = invariants.consoleErrorCount
        report.consoleErrorCount = Math.max(report.consoleErrorCount, invariants.consoleErrorCount)
        if (invariants.uncaughtErrors.length > 0) {
          report.uncaughtErrors.push(...invariants.uncaughtErrors)
        }
        if (invariants.failed.length > 0) {
          throw new Error(
            `第 ${step} 步（${action.name}）不变量未通过：${invariants.failed.join('、')}；状态：${JSON.stringify(invariants.pageState)}`,
          )
        }
      } catch (error) {
        entry.error = String(error?.message || error)
        entry.finishedAt = new Date().toISOString()
        report.failedStep = step
        throw error
      }
      entry.finishedAt = new Date().toISOString()
    }

    const screenshotBytes = await captureScreenshot(
      connection,
      path.join(session.evidenceDir, FINAL_SCREENSHOT_NAME),
    )
    report.screenshot = { file: FINAL_SCREENSHOT_NAME, bytes: screenshotBytes }
    if (screenshotBytes <= 1024) {
      throw new Error(`终态截图小于 1KB（${screenshotBytes} 字节）`)
    }

    diagnostics.dispose()
    diagnostics = null
    connection.close()
    connection = null
    await browser.close()
    browser = null

    await session.stopAll()
    await session.assertTrackedPortsClosed()
    session.assertSentinelClean('verify-ui-property')
    session.assertWorkspaceClean('verify-ui-property')

    report.ok = true
    report.finishedAt = new Date().toISOString()
    session.writeEvidenceJson(REPORT_NAME, report)
    process.stdout.write(
      `[verify-ui-property] 全部通过：seed=${seed} steps=${steps} session=${session.id} screenshot=${screenshotBytes}B\n`,
    )
    return 0
  } catch (error) {
    keepOnFailure = true
    report.error = String(error?.message || error)
    if (connection) {
      try {
        const bytes = await captureScreenshot(
          connection,
          path.join(session.evidenceDir, FAILURE_SCREENSHOT_NAME),
        )
        report.screenshot = { file: FAILURE_SCREENSHOT_NAME, bytes }
      } catch (screenshotError) {
        process.stderr.write(
          `[verify-ui-property] 故障截图失败：${String(screenshotError?.message || screenshotError)}\n`,
        )
      }
    }
    report.finishedAt = new Date().toISOString()
    const reportPath = session.writeEvidenceJson(REPORT_NAME, report)
    process.stderr.write(`[verify-ui-property] 探索失败：${report.error}\n`)
    process.stderr.write(`[verify-ui-property] 故障留证：${reportPath}\n`)
    process.stderr.write(`[verify-ui-property] 复现命令：${reproduceCommand}\n`)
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
      process.stderr.write(`[verify-ui-property] ${String(error?.message || error)}\n`)
      process.exitCode = 2
    })
}
