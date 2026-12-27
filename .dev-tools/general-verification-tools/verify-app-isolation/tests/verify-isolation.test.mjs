import assert from 'node:assert/strict'
import test from 'node:test'
import { parseArgs, parseReadyFrame } from '../run.mjs'

test('verify-isolation: parseArgs parses known flags and rejects unknown args', () => {
  const parsed = parseArgs(['--backend-exe', 'a.exe', '--app-dir', 'pkg', '--sidecar-only'])
  assert.equal(parsed.backendExe, 'a.exe')
  assert.equal(parsed.appDir, 'pkg')
  assert.equal(parsed.sidecarOnly, true)
  assert.equal(parsed.help, false)

  assert.throws(() => parseArgs(['--unknown']), /未知参数/)
  assert.throws(() => parseArgs(['--backend-exe']), /缺少取值/)
})

test('verify-isolation: parseReadyFrame extracts websocket and text-selection service info', () => {
  const stdout = [
    'some log line',
    JSON.stringify({
      type: 'ready',
      ipc: { url: 'ws://127.0.0.1:41234' },
      services: {
        'text-selection.actions@1.0.0': {
          transport: 'http',
          baseUrl: 'http://127.0.0.1:41235/fw-services/text-selection.actions/1.0.0',
          auth: { type: 'bearer', token: 'ai-once-tsa-abc' },
        },
      },
    }),
  ].join('\n')
  assert.deepEqual(parseReadyFrame(stdout), {
    url: 'ws://127.0.0.1:41234',
    port: 41234,
    serviceBaseUrl: 'http://127.0.0.1:41235/fw-services/text-selection.actions/1.0.0',
    servicePort: 41235,
    serviceToken: 'ai-once-tsa-abc',
  })
  assert.equal(parseReadyFrame('no ready here'), null)
})
