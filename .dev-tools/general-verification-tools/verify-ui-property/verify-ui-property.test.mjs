import assert from 'node:assert/strict'
import test from 'node:test'
import { mulberry32, parseArgs } from './run.mjs'

test('verify-ui-property: parseArgs parses seed/steps and rejects out-of-range values', () => {
  const parsed = parseArgs(['--seed', '42', '--steps', '12', '--backend-exe', 'sidecar.exe'])
  assert.deepEqual(parsed, {
    seed: 42,
    steps: 12,
    backendExe: 'sidecar.exe',
    help: false,
  })
  assert.throws(() => parseArgs(['--steps', '0']), /超出允许范围/)
  assert.throws(() => parseArgs(['--steps', '501']), /超出允许范围/)
  assert.throws(() => parseArgs(['--seed', 'abc']), /非负整数/)
  assert.throws(() => parseArgs(['--seed', '-1']), /缺少取值/)
  assert.throws(() => parseArgs(['--unknown']), /未知参数/)
})

test('verify-ui-property: mulberry32 produces deterministic sequence for same seed', () => {
  const rngA = mulberry32(20261210)
  const rngB = mulberry32(20261210)
  const seqA = Array.from({ length: 8 }, () => rngA())
  const seqB = Array.from({ length: 8 }, () => rngB())
  assert.deepEqual(seqA, seqB)
})
