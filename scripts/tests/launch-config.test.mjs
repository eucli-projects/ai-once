import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const libUrl = new URL('../lib/launch-config.mjs', import.meta.url).href

// 在仓库副本里读启动配置会牵涉真实文件，这里用一个只含 launch 目录与读取库的临时应用目录隔离验证。
function withTempApp(localConfig, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-config-'))
  try {
    fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true })
    fs.mkdirSync(path.join(root, 'launch'), { recursive: true })
    fs.copyFileSync(fileURLToPath(libUrl), path.join(root, 'scripts', 'lib', 'launch-config.mjs'))
    if (localConfig !== undefined) {
      fs.writeFileSync(path.join(root, 'launch', 'launch.local.json'), localConfig)
    }
    return fn(root)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

function devPortIn(root, extraEnv = {}) {
  const lib = new URL('file:///' + path.join(root, 'scripts', 'lib', 'launch-config.mjs').replaceAll('\\', '/')).href
  const env = { ...process.env }
  delete env.AI_ONCE_DEV_SERVER_PORT
  Object.assign(env, extraEnv)
  return spawnSync(process.execPath, ['--input-type=module', '-e', `import { devServerPort } from ${JSON.stringify(lib)}; console.log(devServerPort())`], {
    encoding: 'utf8',
    env,
  })
}

test('没有本地启动配置时前端开发服务器用默认端口', () => {
  withTempApp(undefined, root => {
    const child = devPortIn(root)
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout.trim(), '1436')
  })
})

test('本地启动配置的 devServerPort 生效，且环境变量优先于本地启动配置', () => {
  withTempApp('{ "instance": "012-fix", "devServerPort": 20001 }', root => {
    const fromFile = devPortIn(root)
    assert.equal(fromFile.status, 0, fromFile.stderr)
    assert.equal(fromFile.stdout.trim(), '20001')

    const fromEnv = devPortIn(root, { AI_ONCE_DEV_SERVER_PORT: '20099' })
    assert.equal(fromEnv.status, 0, fromEnv.stderr)
    assert.equal(fromEnv.stdout.trim(), '20099')
  })
})

test('非法端口直接报错，不回退默认值', () => {
  withTempApp('{ "devServerPort": 0 }', root => {
    const child = devPortIn(root)
    assert.notEqual(child.status, 0)
    assert.match(child.stderr, /devServerPort 不合法/)
  })
  withTempApp('{ "devServerPort": 20001 }', root => {
    const child = devPortIn(root, { AI_ONCE_DEV_SERVER_PORT: '0' })
    assert.notEqual(child.status, 0)
    assert.match(child.stderr, /devServerPort 不合法/)
  })
})

test('示例可作为开分支模板：替换占位后是合法的启动配置', () => {
  const template = fs.readFileSync(path.join(appDir, 'launch', 'launch.example.json'), 'utf8')
  const rendered = template.replaceAll('{{instance}}', '012-fix').replaceAll('{{port.dev}}', '20001')
  assert.deepEqual(JSON.parse(rendered), { instance: '012-fix', devServerPort: 20001 })
})

test('本地启动配置不进 git，发版装配不包含它', () => {
  const check = spawnSync('git', ['check-ignore', '-q', '--', 'launch/launch.local.json'], { cwd: appDir })
  assert.equal(check.status, 0, 'launch/launch.local.json 必须被 .gitignore 忽略')
  const buildConfig = JSON.parse(fs.readFileSync(path.join(appDir, 'fw-app.build.json'), 'utf8'))
  for (const file of buildConfig.profiles.release.files) {
    assert.equal(String(file.from).includes('launch'), false, `发版装配不允许包含启动配置: ${file.from}`)
  }
})
