#!/usr/bin/env node
// 前端与 Rust 桌面壳静态检查插槽原子：TypeScript 类型检查、ESLint、Rust Clippy。
// Go 静态门禁统一由 .dev-tools/cmd/verify-static-lint 覆盖（含 .dev-tools 与 backend-go）。
//
// --rust-test 模式复用同一套 Rust 零污染保护执行 cargo test。
// 纯 Node ESM、零第三方依赖；任一步失败立即非零退出。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const IS_WINDOWS = process.platform === 'win32'

const RUST_TARGET_DIR_NAME = 'ai-once-cargo-target'
const SIDECAR_BASE_NAME = 'ai-once-backend'
const RUST_TARGET_PATH_LENGTH_LIMIT = 100

const HELP_TEXT = `前端与 Rust 静态检查插槽（verify-app-lint）

用法：
  node .dev-tools/general-verification-tools/verify-app-lint/run.mjs [选项]

选项：
  --rust-test  只执行 Rust 单元测试（cargo test），复用 Rust 零污染保护
  -h, --help   显示本帮助

默认模式依次执行：
  1. pnpm run typecheck（tsc --noEmit -p tsconfig.json）
  2. pnpm run lint（eslint .，类型感知 + 禁空 catch + 悬空 Promise + 治理隔离）
  3. cargo clippy --all-targets -- -D warnings（src-tauri，带 schema 与占位文件零污染保护）
`

export function parseArgs(argv = []) {
  const options = { rustTest: false, help: false }
  for (const arg of argv) {
    if (arg === '--rust-test') {
      options.rustTest = true
    } else if (arg === '-h' || arg === '--help') {
      options.help = true
    } else {
      throw new Error(`未知参数：${arg}；使用 --help 查看用法`)
    }
  }
  return options
}

function runCommand(label, command, args, options = {}) {
  process.stdout.write(`\n[verify-app-lint] ${label}\n`)
  process.stdout.write(`[verify-app-lint] 执行：${command} ${args.join(' ')}\n`)
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    cwd: REPO_ROOT,
    ...options,
  })
  if (result.error) {
    process.stderr.write(`[verify-app-lint] 无法启动命令（${command}）：${result.error.message}\n`)
    return 2
  }
  const exitCode = result.status ?? 1
  if (exitCode !== 0) {
    process.stderr.write(`[verify-app-lint] ${label} 未通过（退出码 ${exitCode}）\n`)
  }
  return exitCode
}

function pnpmRun(script) {
  return IS_WINDOWS
    ? { command: 'cmd.exe', args: ['/d', '/c', 'pnpm', 'run', script] }
    : { command: 'pnpm', args: ['run', script] }
}

function runTypecheck() {
  const { command, args } = pnpmRun('typecheck')
  return runCommand('TypeScript 类型检查', command, args)
}

function runEslint() {
  const { command, args } = pnpmRun('lint')
  return runCommand('TypeScript / React Lint', command, args)
}

function detectHostTriple() {
  const result = spawnSync('rustc', ['-vV'], { encoding: 'utf8' })
  if (result.error) {
    throw new Error(`无法执行 rustc -vV：${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`rustc -vV 退出码 ${result.status}：${result.stderr}`)
  }
  const match = /^host:\s*(\S+)$/m.exec(result.stdout)
  if (!match) {
    throw new Error('无法从 rustc -vV 输出中解析 host 三元组')
  }
  return match[1]
}

export function snapshotSchemaFiles(schemasDir) {
  const snapshot = new Map()
  if (!fs.existsSync(schemasDir)) return snapshot
  for (const name of fs.readdirSync(schemasDir)) {
    if (!name.endsWith('.json')) continue
    const filePath = path.join(schemasDir, name)
    if (!fs.statSync(filePath).isFile()) continue
    snapshot.set(name, fs.readFileSync(filePath))
  }
  return snapshot
}

export function restoreSchemaFiles(schemasDir, snapshot) {
  if (!fs.existsSync(schemasDir)) return
  const currentNames = fs
    .readdirSync(schemasDir)
    .filter((name) => name.endsWith('.json'))
  for (const name of currentNames) {
    const filePath = path.join(schemasDir, name)
    if (!fs.statSync(filePath).isFile()) continue
    const original = snapshot.get(name)
    if (original === undefined) {
      fs.rmSync(filePath, { force: true })
      continue
    }
    const current = fs.readFileSync(filePath)
    if (!current.equals(original)) {
      fs.writeFileSync(filePath, original)
    }
  }
  for (const [name, original] of snapshot) {
    const filePath = path.join(schemasDir, name)
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, original)
    }
  }
}

function ensurePlaceholderFile(filePath, content, createdFiles, createdDirs) {
  if (fs.existsSync(filePath)) return
  const missingDirs = []
  let dir = path.dirname(filePath)
  while (!fs.existsSync(dir)) {
    missingDirs.push(dir)
    dir = path.dirname(dir)
  }
  for (const missingDir of missingDirs.reverse()) {
    fs.mkdirSync(missingDir)
    createdDirs.push(missingDir)
  }
  fs.writeFileSync(filePath, content)
  createdFiles.push(filePath)
  process.stdout.write(`[verify-app-lint] 已创建临时占位：${path.relative(REPO_ROOT, filePath)}\n`)
}

function removeCreatedPlaceholders(createdFiles, createdDirs) {
  for (const filePath of [...createdFiles].reverse()) {
    fs.rmSync(filePath, { force: true })
    process.stdout.write(`[verify-app-lint] 已删除临时占位：${path.relative(REPO_ROOT, filePath)}\n`)
  }
  for (const dir of [...createdDirs].reverse()) {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir)
    }
  }
}

function runRustWithIsolation(label, cargoArgs) {
  const schemasDir = path.join(REPO_ROOT, 'src-tauri', 'gen', 'schemas')
  const snapshot = snapshotSchemaFiles(schemasDir)
  const createdFiles = []
  const createdDirs = []
  const env = { ...process.env }

  try {
    const sidecarSuffix = IS_WINDOWS ? '.exe' : ''
    const hostTriple = detectHostTriple()
    ensurePlaceholderFile(
      path.join(REPO_ROOT, 'dist', 'index.html'),
      '<!doctype html><html><body>verify-app-lint placeholder</body></html>\n',
      createdFiles,
      createdDirs,
    )
    ensurePlaceholderFile(
      path.join(
        REPO_ROOT,
        'src-tauri',
        'binaries',
        `${SIDECAR_BASE_NAME}-${hostTriple}${sidecarSuffix}`,
      ),
      '',
      createdFiles,
      createdDirs,
    )

    const defaultTargetDir = path.join(REPO_ROOT, 'src-tauri', 'target')
    if (
      !env.CARGO_TARGET_DIR &&
      defaultTargetDir.length > RUST_TARGET_PATH_LENGTH_LIMIT
    ) {
      env.CARGO_TARGET_DIR = path.join(os.tmpdir(), RUST_TARGET_DIR_NAME)
      process.stdout.write(
        `[verify-app-lint] 默认 target 路径超过 ${RUST_TARGET_PATH_LENGTH_LIMIT} 字符，改用 ${env.CARGO_TARGET_DIR}\n`,
      )
    }

    return runCommand(label, 'cargo', cargoArgs, { env })
  } finally {
    restoreSchemaFiles(schemasDir, snapshot)
    removeCreatedPlaceholders(createdFiles, createdDirs)
  }
}

function runRustClippy() {
  return runRustWithIsolation('Rust Clippy', [
    'clippy',
    '--manifest-path',
    'src-tauri/Cargo.toml',
    '--all-targets',
    '--',
    '-D',
    'warnings',
  ])
}

function runRustTest() {
  return runRustWithIsolation('Rust 测试', [
    'test',
    '--manifest-path',
    'src-tauri/Cargo.toml',
  ])
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return 0
  }
  if (options.rustTest) {
    return runRustTest()
  }

  for (const step of [runTypecheck, runEslint, runRustClippy]) {
    const exitCode = step()
    if (exitCode !== 0) return exitCode
  }
  process.stdout.write('\n[verify-app-lint] 前端与 Rust 静态检查全部通过\n')
  return 0
}

const isDirectRun =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(
      `[verify-app-lint] ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 2
  }
}
