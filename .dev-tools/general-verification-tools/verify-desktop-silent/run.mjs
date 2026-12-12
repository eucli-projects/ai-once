#!/usr/bin/env node
// 完整静默实机档桌面验收原子。
//
// 外层：定位（或按需构建）开发态应用包，交给 eucli-inst 在临时租约内拉起静默桌面副本，
// 结束后硬核验进程树清零、CDP 端口关闭与零污染。
// 内层（--inner）：核验 CDP 目标、Win32 隐藏窗口、真机运行时与隔离断言、控制台与未捕获异常，
// 并输出留证报告。
//
// 纯 Node ESM、零第三方依赖；所有等待均为带上限的条件轮询，不使用盲目 sleep。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const SCRIPT_PATH = fileURLToPath(import.meta.url)
const IS_WINDOWS = process.platform === 'win32'

const MANIFEST_REL = 'launch/eucli-inst-desktop.toml'
const REPORT_NAME = 'verify-desktop-silent.report.json'
const SCREENSHOT_NAME = 'desktop-silent.png'
const APP_DIR_CANDIDATES = [
  'dist-app/v5-windows/package',
  'dist-app/v5-windows-dev/package',
]
const APP_PAGE_URL_PREFIXES = ['http://tauri.localhost', 'http://127.0.0.1']
const INFRA_WINDOW_CLASSES = ['Tao Thread Event Target', 'IME', 'MSCTFIME UI']

const HELP_TEXT = `完整静默实机档桌面验收（verify-desktop-silent）

用法：
  node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs [选项]

选项：
  --app-dir <dir>      指定已装配的应用目录（需包含 ai-once.exe）
  --build-if-missing   缺省应用包不存在时执行 pnpm run build:app:dev
  -h, --help           显示本帮助

外层通过 eucli-inst run 托管 launch/eucli-inst-desktop.toml，内层自动以 --inner 运行。
`

function parseArgs(argv) {
  const options = { appDir: '', buildIfMissing: false, inner: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--build-if-missing') {
      options.buildIfMissing = true
      continue
    }
    if (arg === '--app-dir') {
      const value = argv[index + 1]
      if (!value || value.startsWith('-')) throw new Error('参数 --app-dir 缺少取值')
      options.appDir = value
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

// Windows 下 playwright-cli / chrome-devtools / pnpm 是 .cmd 启动器，必须经 cmd.exe 解析。
function quoteCommandArg(value) {
  const text = String(value)
  if (text === '') return '""'
  if (!/[^A-Za-z0-9_./:=+\\-]/.test(text)) return text
  return `"${text.replaceAll('"', '\\"')}"`
}

function runCommand(command, args, options = {}) {
  const { cwd = REPO_ROOT, ...rest } = options
  const common = {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    ...rest,
  }
  if (IS_WINDOWS) {
    const line = [command, ...args].map(quoteCommandArg).join(' ')
    return spawnSync(line, { ...common, shell: true })
  }
  return spawnSync(command, args, common)
}

function formatCommandFailure(label, result) {
  const stdout = String(result.stdout ?? '').trim()
  const stderr = String(result.stderr ?? '').trim()
  const parts = [`${label} 执行失败（status=${result.status ?? 'null'}）`]
  if (result.error) parts.push(`error=${result.error.message}`)
  if (stderr) parts.push(`stderr:\n${stderr}`)
  if (stdout) parts.push(`stdout:\n${stdout}`)
  return parts.join('\n')
}

async function waitFor(label, probe, { timeoutMs = 60_000, intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastState
  while (Date.now() < deadline) {
    lastState = await probe()
    if (lastState?.ok) return lastState
    await delay(intervalMs)
  }
  throw new Error(`${label} 超时（${timeoutMs}ms）；最后状态：${JSON.stringify(lastState)}`)
}

function readRequiredEnv(name) {
  const value = String(process.env[name] ?? '').trim()
  if (!value) throw new Error(`缺少环境变量 ${name}`)
  return value
}

function readPortEnv(name) {
  const raw = readRequiredEnv(name)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`环境变量 ${name} 不是合法端口：${raw}`)
  }
  return port
}

function sessionName(leaseId) {
  const safe = leaseId.replace(/[^A-Za-z0-9_-]/g, '_')
  return `ai-once-desktop-silent-${safe}`
}

function isAppPageUrl(url) {
  return APP_PAGE_URL_PREFIXES.some((prefix) => String(url ?? '').startsWith(prefix))
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function fetchJson(url, timeoutMs = 10_000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`)
  return response.json()
}

const READY_EXPRESSION = `() => { const candidates = Array.from(document.querySelectorAll('button')).filter(item => (item.getAttribute('aria-label') || '').includes('新建空间') || (item.textContent || '').includes('新建空间')); const button = candidates.find(item => item.offsetParent !== null) || candidates[0]; const visible = !!button && button.offsetParent !== null; return { ready: visible && !button.disabled && !document.body.innerText.includes('后台启动失败'), visible, disabled: button ? button.disabled : null, text: document.body.innerText.slice(0, 300) }; }`

const ENSURE_LISTENERS_EXPRESSION = `() => { if (!Array.isArray(window.__aiOnceVerifyErrors)) { window.__aiOnceVerifyErrors = []; window.addEventListener('error', event => { window.__aiOnceVerifyErrors.push({ type: 'error', message: String(event.message || event.error || '') }) }); window.addEventListener('unhandledrejection', event => { window.__aiOnceVerifyErrors.push({ type: 'unhandledrejection', message: String(event.reason || '') }) }) } return true }`

const UNCAUGHT_ERRORS_EXPRESSION = `() => Array.isArray(window.__aiOnceVerifyErrors) ? window.__aiOnceVerifyErrors : []`

const TAURI_INTERNALS_EXPRESSION = `() => typeof window.__TAURI_INTERNALS__`

function evalWithPlaywright(session, expression) {
  const result = runPlaywrightJson(session, ['eval', expression])
  const raw = typeof result.result === 'string' ? result.result : JSON.stringify(result.result)
  if (raw === 'undefined') return undefined
  return JSON.parse(raw)
}

function runPlaywrightRaw(session, args, options = {}) {
  return runCommand(
    'playwright-cli',
    ['--json', `-s=${session}`, ...args],
    { cwd: process.cwd(), timeout: 120_000, ...options },
  )
}

function runPlaywrightJson(session, args, options = {}) {
  const result = runPlaywrightRaw(session, args, options)
  if (result.error) throw new Error(formatCommandFailure(`playwright-cli ${args[0]}`, result))
  if (result.status !== 0) throw new Error(formatCommandFailure(`playwright-cli ${args[0]}`, result))
  const payload = JSON.parse(String(result.stdout ?? '').trim() || '{}')
  if (payload.isError) {
    throw new Error(`playwright-cli ${args[0]} 失败：${payload.error ?? '未知错误'}`)
  }
  return payload
}

function countPlaywrightConsoleErrors(session) {
  const payload = runPlaywrightJson(session, ['console', 'error'])
  const text = String(payload.result ?? '')
  const match = /Errors:\s*(\d+)/.exec(text)
  if (!match) throw new Error(`无法解析控制台错误统计：${text}`)
  return Number(match[1])
}

function createPlaywrightDriver(session, cdpUrl) {
  let attached = false
  return {
    kind: 'playwright-cli',
    async attach() {
      const result = runPlaywrightRaw(session, ['attach', '--cdp', cdpUrl])
      if (result.error) throw new Error(formatCommandFailure('playwright-cli attach', result))
      if (result.status !== 0) {
        throw new Error(formatCommandFailure('playwright-cli attach', result))
      }
      attached = true
      const tabs = runPlaywrightJson(session, ['tab-list'])
      const text = String(tabs.result ?? '')
      const targetLine = text
        .split('\n')
        .find((line) => line.includes('tauri.localhost') || line.includes('127.0.0.1'))
      const match = targetLine ? /^-\s+(\d+):/.exec(targetLine) : null
      if (match) runPlaywrightJson(session, ['tab-select', match[1]])
      return { tabs: text }
    },
    eval(expression) {
      return evalWithPlaywright(session, expression)
    },
    consoleErrorCount() {
      return countPlaywrightConsoleErrors(session)
    },
    screenshot(fileName) {
      runPlaywrightJson(session, ['screenshot', '--filename', fileName])
      const filePath = path.resolve(process.cwd(), fileName)
      return fs.existsSync(filePath) ? fs.statSync(filePath).size : 0
    },
    close() {
      if (!attached) return
      const result = runPlaywrightRaw(session, ['detach'], { timeout: 30_000 })
      if (result.error || result.status !== 0) {
        process.stderr.write(
          `[verify-desktop-silent] playwright detach 告警：${formatCommandFailure('playwright-cli detach', result)}\n`,
        )
      }
    },
  }
}

function createChromeDevtoolsDriver(cdpPort) {
  let stopRequired = false
  let pageId = null
  const run = (args, options = {}) => {
    const result = runCommand('chrome-devtools', args, { timeout: 120_000, ...options })
    if (result.error) throw new Error(formatCommandFailure(`chrome-devtools ${args[0]}`, result))
    if (result.status !== 0) {
      throw new Error(formatCommandFailure(`chrome-devtools ${args[0]}`, result))
    }
    return result
  }
  const runJson = (args) => JSON.parse(String(run(args).stdout ?? '').trim() || '{}')
  return {
    kind: 'chrome-devtools',
    async attach() {
      stopRequired = true
      run(['start', '--browserUrl', `http://127.0.0.1:${cdpPort}`, '--headless'])
      const pagesState = await waitFor('chrome-devtools 页面目标', async () => {
        try {
          const payload = runJson(['list_pages', '--output-format', 'json'])
          const pages = Array.isArray(payload.pages) ? payload.pages : []
          const page = pages.find((item) => isAppPageUrl(item.url))
          if (page) pageId = page.id
          return { ok: Boolean(page), pages }
        } catch (error) {
          return { ok: false, error: String(error?.message || error) }
        }
      })
      return pagesState
    },
    eval(expression) {
      if (pageId === null) throw new Error('chrome-devtools 尚未绑定页面目标')
      const payload = runJson([
        'evaluate_script',
        '--pageId',
        String(pageId),
        '--output-format',
        'json',
        expression,
      ])
      const message = String(payload.message ?? '')
      if (message.startsWith('Error:')) throw new Error(message)
      const fenced = /```json\n([\s\S]*?)\n```/.exec(message)
      if (!fenced) throw new Error(`无法解析 evaluate_script 结果：${message}`)
      return JSON.parse(fenced[1])
    },
    consoleErrorCount() {
      if (pageId === null) throw new Error('chrome-devtools 尚未绑定页面目标')
      const payload = runJson([
        'list_console_messages',
        String(pageId),
        '--output-format',
        'json',
      ])
      const messages = Array.isArray(payload.consoleMessages) ? payload.consoleMessages : []
      return messages.filter((message) => message.type === 'error').length
    },
    screenshot(fileName) {
      if (pageId === null) throw new Error('chrome-devtools 尚未绑定页面目标')
      run([
        'take_screenshot',
        String(pageId),
        '--filePath',
        fileName,
        '--output-format',
        'json',
      ])
      const filePath = path.resolve(process.cwd(), fileName)
      return fs.existsSync(filePath) ? fs.statSync(filePath).size : 0
    },
    close() {
      if (!stopRequired) return
      try {
        run(['stop'], { timeout: 30_000 })
      } catch (error) {
        process.stderr.write(
          `[verify-desktop-silent] chrome-devtools stop 告警：${String(error?.message || error)}\n`,
        )
      }
    },
  }
}

const WINDOW_PROBE_SCRIPT = `$ErrorActionPreference = 'Stop'
$appDir = $env:VERIFY_DESKTOP_APP_DIR
$dataDir = $env:VERIFY_DESKTOP_DATA_DIR
$expectedWebviewDir = [System.IO.Path]::GetFullPath($env:VERIFY_DESKTOP_EXPECTED_WEBVIEW_DIR).TrimEnd('\\', '/')
$poisonWebviewDir = [System.IO.Path]::GetFullPath($env:VERIFY_DESKTOP_POISON_WEBVIEW_DIR).TrimEnd('\\', '/')

function Test-PathWithin([string]$candidate, [string]$root) {
    if ([string]::IsNullOrWhiteSpace($candidate) -or [string]::IsNullOrWhiteSpace($root)) { return $false }
    try {
        $norm = [System.IO.Path]::GetFullPath($candidate).TrimEnd('\\', '/')
    } catch {
        $norm = $candidate.TrimEnd('\\', '/')
    }
    return $norm.Equals($root, [System.StringComparison]::OrdinalIgnoreCase) -or
        $norm.StartsWith("$root\\", [System.StringComparison]::OrdinalIgnoreCase) -or
        $norm.StartsWith("$root/", [System.StringComparison]::OrdinalIgnoreCase)
}

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class AiOnceWindowProbe {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    public static string ClassNameOf(long handle) {
        if (handle == 0) return "";
        var name = new StringBuilder(256);
        GetClassName(new IntPtr(handle), name, name.Capacity);
        return name.ToString();
    }

    public static List<Dictionary<string, object>> Collect(uint[] pids) {
        var targets = new HashSet<uint>(pids);
        var result = new List<Dictionary<string, object>>();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (!targets.Contains(pid)) return true;
            var className = new StringBuilder(256);
            GetClassName(hWnd, className, className.Capacity);
            var title = new StringBuilder(256);
            GetWindowText(hWnd, title, title.Capacity);
            result.Add(new Dictionary<string, object> {
                { "pid", pid },
                { "className", className.ToString() },
                { "title", title.ToString() },
                { "visible", IsWindowVisible(hWnd) },
                { "handle", hWnd.ToInt64() }
            });
            return true;
        }, IntPtr.Zero);
        return result;
    }
}
'@

$appProcesses = @(Get-CimInstance Win32_Process -Filter "Name = 'ai-once.exe'" | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($appDir, [System.StringComparison]::OrdinalIgnoreCase)
})
$pids = [uint32[]]@($appProcesses | ForEach-Object { [uint32]$_.ProcessId })
$windows = if ($pids.Count -gt 0) { @([AiOnceWindowProbe]::Collect($pids)) } else { @() }
$infraClasses = @('Tao Thread Event Target', 'IME', 'MSCTFIME UI')
$visibleAppWindows = @($windows | Where-Object { $_.visible -and ($infraClasses -notcontains $_.className) })
$tauriWindows = @($windows | Where-Object { $_.className -eq 'Tauri Window' })
$tauriVisible = @($tauriWindows | Where-Object { $_.visible })

$mainWindowHandles = @()
if ($pids.Count -gt 0) {
foreach ($proc in @(Get-Process -Id $pids -ErrorAction SilentlyContinue)) {
    $handle = $proc.MainWindowHandle
    $className = ''
    if ($handle -ne [IntPtr]::Zero) { $className = [AiOnceWindowProbe]::ClassNameOf($handle.ToInt64()) }
    $mainWindowHandles += [pscustomobject]@{ pid = $proc.Id; handle = $handle.ToInt64(); className = $className }
}
}

$webviewProcesses = @()
foreach ($proc in @(Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'")) {
    $commandLine = [string]$proc.CommandLine
    $userDataDirs = @()
    if ($commandLine) {
        foreach ($match in [regex]::Matches($commandLine, '--user-data-dir=(?:"([^"]+)"|(\\S+))')) {
            if ($match.Groups[1].Success) { $userDataDirs += $match.Groups[1].Value }
            elseif ($match.Groups[2].Success) { $userDataDirs += $match.Groups[2].Value }
        }
    }
    $usesExpectedWebviewDir = $false
    $usesPoisonWebviewDir = $false
    foreach ($dir in $userDataDirs) {
        if (Test-PathWithin $dir $expectedWebviewDir) { $usesExpectedWebviewDir = $true }
        if (Test-PathWithin $dir $poisonWebviewDir) { $usesPoisonWebviewDir = $true }
    }
    if (-not $usesPoisonWebviewDir -and $commandLine -and $commandLine.IndexOf($poisonWebviewDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $usesPoisonWebviewDir = $true
    }
    $webviewProcesses += [pscustomobject]@{
        pid = $proc.ProcessId
        userDataDirs = $userDataDirs
        referencesLeaseDataDir = [bool]($commandLine -and $commandLine.IndexOf($dataDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
        usesExpectedWebviewDir = $usesExpectedWebviewDir
        usesPoisonWebviewDir = $usesPoisonWebviewDir
        commandLine = $commandLine
    }
}
$leaseUserDataDirProcessCount = @($webviewProcesses | Where-Object { $_.usesExpectedWebviewDir }).Count
$poisonUserDataDirProcessCount = @($webviewProcesses | Where-Object { $_.usesPoisonWebviewDir }).Count

[pscustomobject]@{
    appDir = $appDir
    dataDir = $dataDir
    expectedWebviewDir = $expectedWebviewDir
    poisonWebviewDir = $poisonWebviewDir
    processCount = $appProcesses.Count
    pids = $pids
    windows = $windows
    visibleAppWindowCount = $visibleAppWindows.Count
    tauriWindowCount = $tauriWindows.Count
    tauriWindowVisibleCount = $tauriVisible.Count
    mainWindowHandles = $mainWindowHandles
    webviewProcessCount = $webviewProcesses.Count
    leaseUserDataDirProcessCount = $leaseUserDataDirProcessCount
    poisonUserDataDirProcessCount = $poisonUserDataDirProcessCount
    webviewProcesses = $webviewProcesses
} | ConvertTo-Json -Depth 8 -Compress
`

function parseJsonOutput(output, label) {
  const text = String(output ?? '').trim()
  try {
    return JSON.parse(text)
  } catch {
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1))
    throw new Error(`${label} 输出不是合法 JSON：${text.slice(0, 500)}`)
  }
}

function runWindowProbe(appDir, dataDir, tempDir) {
  if (!IS_WINDOWS) {
    throw new Error('静默隐藏窗口验收只支持 Windows 平台')
  }
  const expectedWebviewDir = path.join(dataDir, 'webview2')
  const poisonWebviewDir = path.join(tempDir, 'poison-webview2-env')
  const scriptPath = path.join(tempDir, 'verify-desktop-silent.window-probe.ps1')
  fs.writeFileSync(scriptPath, WINDOW_PROBE_SCRIPT, 'utf8')
  try {
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', scriptPath], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        VERIFY_DESKTOP_APP_DIR: appDir,
        VERIFY_DESKTOP_DATA_DIR: dataDir,
        VERIFY_DESKTOP_EXPECTED_WEBVIEW_DIR: expectedWebviewDir,
        VERIFY_DESKTOP_POISON_WEBVIEW_DIR: poisonWebviewDir,
      },
    })
    if (result.error) throw new Error(`无法启动 PowerShell 窗口探针：${result.error.message}`)
    if (result.status !== 0) {
      throw new Error(formatCommandFailure('PowerShell 窗口探针', result))
    }
    return parseJsonOutput(result.stdout, 'PowerShell 窗口探针')
  } finally {
    fs.rmSync(scriptPath, { force: true })
  }
}

function checkMainWindowHandles(mainWindowHandles) {
  if (!Array.isArray(mainWindowHandles) || mainWindowHandles.length === 0) return false
  return mainWindowHandles.every(
    (item) =>
      Number(item?.handle ?? 0) === 0 ||
      INFRA_WINDOW_CLASSES.includes(String(item?.className ?? '')),
  )
}

async function runInner() {
  const cdpPort = readPortEnv('EUCLI_INST_PORT_CDP')
  const tempDir = readRequiredEnv('EUCLI_INST_TEMP_DIR')
  const dataDir = readRequiredEnv('EUCLI_INST_DATA_DIR')
  const evidenceDir = readRequiredEnv('EUCLI_INST_EVIDENCE_DIR')
  const leaseId = readRequiredEnv('EUCLI_INST_LEASE_ID')
  const instance = String(process.env.EUCLI_INST_INSTANCE ?? '')
  const session = sessionName(leaseId)
  const appDir = path.join(tempDir, 'app')
  const cdpUrl = `http://127.0.0.1:${cdpPort}`

  fs.mkdirSync(evidenceDir, { recursive: true })
  process.chdir(evidenceDir)

  const report = {
    ok: false,
    leaseId,
    instance,
    session,
    cdpPort,
    tempDir,
    dataDir,
    appDir,
    driver: null,
    checks: {},
    details: {},
    consoleErrorCount: null,
    uncaughtErrors: null,
    screenshot: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  }
  let driver = null

  try {
    const version = await fetchJson(`${cdpUrl}/json/version`)
    report.details.cdpVersion = version
    report.checks.cdpVersion = true

    const targetState = await waitFor('WebView2 页面目标', async () => {
      try {
        const targets = await fetchJson(`${cdpUrl}/json/list`, 5_000)
        const pages = (Array.isArray(targets) ? targets : []).filter(
          (target) => target.type === 'page' && isAppPageUrl(target.url),
        )
        return {
          ok: pages.length > 0,
          pages: pages.map((page) => ({ id: page.id, url: page.url, title: page.title })),
          targets: (Array.isArray(targets) ? targets : []).map((target) => ({
            type: target.type,
            url: target.url,
          })),
        }
      } catch (error) {
        return { ok: false, error: String(error?.message || error) }
      }
    })
    report.details.cdpPages = targetState.pages
    report.checks.cdpPageTarget = true

    const expectedWebviewDir = path.join(dataDir, 'webview2')
    const poisonWebviewEnvDir = path.join(tempDir, 'poison-webview2-env')
    const windowProbe = runWindowProbe(appDir, dataDir, tempDir)
    report.details.expectedWebviewDir = expectedWebviewDir
    report.details.poisonWebviewEnvDir = poisonWebviewEnvDir
    report.details.windowProbe = windowProbe
    report.checks.appProcessRunning = Number(windowProbe?.processCount ?? 0) > 0
    report.checks.noVisibleAppWindows = Number(windowProbe?.visibleAppWindowCount ?? -1) === 0
    report.checks.tauriWindowHidden = Number(windowProbe?.tauriWindowVisibleCount ?? -1) === 0
    report.checks.mainWindowHandleHidden = checkMainWindowHandles(windowProbe?.mainWindowHandles)
    report.checks.webviewUserDataIsolated =
      Number(windowProbe?.leaseUserDataDirProcessCount ?? 0) > 0 &&
      Number(windowProbe?.poisonUserDataDirProcessCount ?? -1) === 0

    const playwrightDriver = createPlaywrightDriver(session, cdpUrl)
    try {
      const attachState = await playwrightDriver.attach()
      driver = playwrightDriver
      report.details.playwrightTabs = attachState
    } catch (playwrightError) {
      report.details.playwrightAttachError = String(playwrightError?.message || playwrightError)
      process.stderr.write(
        `[verify-desktop-silent] playwright attach 失败，回退 chrome-devtools：${report.details.playwrightAttachError}\n`,
      )
      runPlaywrightRaw(session, ['detach'], { timeout: 30_000 })
      const chromeDriver = createChromeDevtoolsDriver(cdpPort)
      const attachState = await chromeDriver.attach()
      driver = chromeDriver
      report.details.chromeDevtoolsPages = attachState.pages
    }
    report.driver = driver.kind
    report.checks.cdpAttached = true

    driver.eval(ENSURE_LISTENERS_EXPRESSION)
    report.details.tauriInternals = driver.eval(TAURI_INTERNALS_EXPRESSION)
    report.checks.tauriInternals = report.details.tauriInternals === 'object'

    const ready = await waitFor('真机主界面就绪', async () => {
      const state = driver.eval(READY_EXPRESSION)
      return { ok: state?.ready === true, state }
    })
    report.details.mainReady = ready.state
    report.checks.mainReady = true

    report.uncaughtErrors = driver.eval(UNCAUGHT_ERRORS_EXPRESSION)
    report.checks.noUncaughtErrors =
      Array.isArray(report.uncaughtErrors) && report.uncaughtErrors.length === 0

    report.consoleErrorCount = driver.consoleErrorCount()
    report.checks.noConsoleErrors = report.consoleErrorCount === 0

    const poisonWebviewEnvCreated = fs.existsSync(poisonWebviewEnvDir)
    report.details.poisonWebviewEnvCreated = poisonWebviewEnvCreated
    report.checks.poisonWebviewEnvNotCreated = !poisonWebviewEnvCreated

    try {
      const bytes = driver.screenshot(SCREENSHOT_NAME)
      report.screenshot = { file: SCREENSHOT_NAME, ok: bytes > 0, bytes }
    } catch (screenshotError) {
      report.screenshot = {
        file: SCREENSHOT_NAME,
        ok: false,
        bytes: 0,
        error: String(screenshotError?.message || screenshotError),
      }
      process.stderr.write(
        `[verify-desktop-silent] 隐藏态截图未留存（不掩盖其他检查）：${report.screenshot.error}\n`,
      )
    }

    const failedChecks = Object.entries(report.checks).filter(([, value]) => value !== true)
    if (failedChecks.length > 0) {
      throw new Error(`验收项未通过：${failedChecks.map(([name]) => name).join('、')}`)
    }
    report.ok = true
  } catch (error) {
    report.error = String(error?.message || error)
  } finally {
    driver?.close()
    report.finishedAt = new Date().toISOString()
    writeJson(path.join(evidenceDir, REPORT_NAME), report)
  }

  process.stdout.write(
    `[verify-desktop-silent] report: ${path.join(evidenceDir, REPORT_NAME)}\n`,
  )
  if (!report.ok) {
    process.stderr.write(`[verify-desktop-silent] 内层验收失败：${report.error}\n`)
    return 1
  }
  process.stdout.write('[verify-desktop-silent] 内层验收通过\n')
  return 0
}

function hasAppPackage(dir) {
  return (
    fs.existsSync(dir) &&
    fs.statSync(dir).isDirectory() &&
    fs.existsSync(path.join(dir, 'ai-once.exe'))
  )
}

function runPnpmScript(script) {
  const args = ['run', script]
  if (IS_WINDOWS) {
    return spawnSync(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', ['pnpm', ...args].join(' ')],
      { cwd: REPO_ROOT, stdio: 'inherit', windowsHide: true },
    )
  }
  return spawnSync('pnpm', args, { cwd: REPO_ROOT, stdio: 'inherit' })
}

function resolveAppDir(options) {
  if (options.appDir) {
    const candidate = path.resolve(options.appDir)
    if (!hasAppPackage(candidate)) {
      throw new Error(`--app-dir 未包含 ai-once.exe：${candidate}`)
    }
    return candidate
  }
  const candidates = APP_DIR_CANDIDATES.map((rel) => path.join(REPO_ROOT, rel))
  for (const candidate of candidates) {
    if (hasAppPackage(candidate)) return candidate
  }
  if (!options.buildIfMissing) {
    throw new Error(
      `未找到应用包（已探测：${APP_DIR_CANDIDATES.join('、')}）；请先执行 pnpm run build:app:dev 或传入 --build-if-missing`,
    )
  }
  process.stdout.write('[verify-desktop-silent] 应用包缺失，执行 pnpm run build:app:dev\n')
  const build = runPnpmScript('build:app:dev')
  if (build.error) throw new Error(`无法启动 pnpm：${build.error.message}`)
  if (build.status !== 0) throw new Error(`pnpm run build:app:dev 失败（退出码 ${build.status}）`)
  for (const candidate of candidates) {
    if (hasAppPackage(candidate)) return candidate
  }
  throw new Error(`构建完成但仍未找到应用包：${APP_DIR_CANDIDATES.join('、')}`)
}

function queryResidualProcesses(appDirPrefix, dataDir) {
  const script = `$rows = @(Get-CimInstance Win32_Process | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:VERIFY_LEASE_APP_DIR, [System.StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine -and $_.CommandLine.Contains($env:VERIFY_LEASE_DATA_DIR, [System.StringComparison]::OrdinalIgnoreCase)) }); if ($rows.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($rows | Select-Object ProcessId, Name, ExecutablePath, CommandLine) -Compress -Depth 4 }`
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      VERIFY_LEASE_APP_DIR: appDirPrefix,
      VERIFY_LEASE_DATA_DIR: dataDir,
    },
  })
  if (result.error) throw new Error(`无法启动残留进程查询：${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(formatCommandFailure('PowerShell 残留进程查询', result))
  }
  const parsed = parseJsonOutput(result.stdout, 'PowerShell 残留进程查询')
  return Array.isArray(parsed) ? parsed : []
}

function probeTcpPort(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const finish = (open, detail) => {
      socket.destroy()
      resolve({ open, detail })
    }
    socket.setTimeout(1_500)
    socket.once('connect', () => finish(true, 'connected'))
    socket.once('timeout', () => finish(false, 'timeout'))
    socket.once('error', (error) => finish(false, error.code || error.message))
  })
}

function parseRunSummary(output) {
  const lease = /run finished: lease (\S+)/.exec(output)
  const evidence = /^\s*evidence: (.+)$/m.exec(output)
  const cdp = /ports:.*\bcdp=(\d+)/.exec(output)
  if (!lease) throw new Error('无法从 eucli-inst 输出解析本次租约标识')
  if (!evidence) throw new Error('无法从 eucli-inst 输出解析证据目录')
  if (!cdp) throw new Error('无法从 eucli-inst 输出解析 CDP 端口')
  return {
    leaseId: lease[1],
    evidenceDir: evidence[1].trim(),
    cdpPort: Number(cdp[1]),
  }
}

async function runOuter(options) {
  const appDir = resolveAppDir(options)
  process.stdout.write(`[verify-desktop-silent] 应用目录：${appDir}\n`)

  const command = [
    'run',
    '--repo',
    REPO_ROOT,
    '--manifest',
    MANIFEST_REL,
    '--var',
    `app_dir=${appDir}`,
    '--',
    process.execPath,
    SCRIPT_PATH,
    '--inner',
  ]
  process.stdout.write(`[verify-desktop-silent] 托管运行：eucli-inst ${command.join(' ')}\n`)
  const result = spawnSync('eucli-inst', command, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  })
  const stdout = String(result.stdout ?? '')
  const stderr = String(result.stderr ?? '')
  if (stdout) process.stdout.write(stdout)
  if (stderr) process.stderr.write(stderr)
  if (result.error) throw new Error(`无法启动 eucli-inst：${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`eucli-inst run 未通过（退出码 ${result.status}）`)
  }

  const output = `${stdout}\n${stderr}`
  if (!output.includes('protect: clean')) {
    throw new Error('eucli-inst 输出缺少 protect: clean（零污染核验未通过）')
  }
  const marker = /\[verify-desktop-silent\] report: (.+)$/m.exec(output)
  if (!marker) throw new Error('eucli-inst 输出缺少内层报告标记')
  const reportPath = marker[1].trim()
  if (!fs.existsSync(reportPath)) throw new Error(`内层留证报告缺失：${reportPath}`)
  const innerReport = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  if (innerReport.ok !== true) throw new Error(`内层留证报告未通过：${reportPath}`)

  const summary = parseRunSummary(output)
  const reportDataDir = String(innerReport.dataDir ?? '')
  const reportTempDir = String(innerReport.tempDir ?? '')
  if (!reportDataDir || !reportTempDir) {
    throw new Error('内层留证报告缺少租约目录信息')
  }
  const appDirPrefix = `${path.join(reportTempDir, 'app')}${path.sep}`

  const residual = await waitFor(
    '静默桌面残留进程清零',
    async () => {
      const rows = queryResidualProcesses(appDirPrefix, reportDataDir)
      return { ok: rows.length === 0, rows }
    },
    { timeoutMs: 10_000, intervalMs: 250 },
  )
  process.stdout.write('[verify-desktop-silent] 残留进程：0\n')

  const portState = await waitFor(
    'CDP 端口关闭',
    async () => {
      const state = await probeTcpPort(summary.cdpPort)
      return { ok: state.open === false, state }
    },
    { timeoutMs: 10_000, intervalMs: 250 },
  )
  process.stdout.write(
    `[verify-desktop-silent] CDP 端口已关闭（${portState.state.detail}）\n`,
  )

  process.stdout.write(
    `[verify-desktop-silent] 全部通过：lease=${summary.leaseId} evidence=${summary.evidenceDir} residual=0 cdp=${summary.cdpPort} closed\n`,
  )
}

async function main(argv) {
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return 0
  }
  if (options.inner) return await runInner()
  await runOuter(options)
  return 0
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    process.stderr.write(`[verify-desktop-silent] ${String(error?.message || error)}\n`)
    process.exitCode = 2
  })
