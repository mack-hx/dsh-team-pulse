import test from 'node:test'
import assert from 'node:assert/strict'
import { decideNativeReconciliation, applyNativeReconciliation } from '../lib/native-reconcile.js'

test('manual continuation report clears a stale Team Pulse ERROR exactly once', () => {
  const role = { engine: 'dsh', status: 'error', lastStatus: 'ERROR', error: '旧错误', nativeCursor: 10, subagentRuns: 2, originalError: '旧错误' }
  const r = decideNativeReconciliation(role, { idle: true, running: false, maxSeq: 15, report: '手动继续完成\nTEAM_STATUS: DONE', endEvent: { seq: 15, reason: 'completed' }, subagentRuns: 3, subagentEvidence: 'DSH subagent×3' })
  assert.equal(r.action, 'adopt')
  assert.equal(r.maxSeq, 15)
  assert.equal(applyNativeReconciliation(role, r), true)
  assert.equal(role.status, 'done')
  assert.equal(role.error, '')
  assert.equal(role.originalError, '')
  assert.equal(role.nativeCursor, 15)
  assert.equal(role.recoveredError, '旧错误')
  assert.equal(role.subagentRuns, 3)
  assert.equal(decideNativeReconciliation(role, { idle: true, running: false, maxSeq: 15, report: '' }).action, 'none')
})

test('a running manual turn is reflected as busy without inventing a report or extra prompt', () => {
  const role = { engine: 'dsh', status: 'error', lastStatus: 'ERROR', error: '旧错误', nativeCursor: 10 }
  const r = decideNativeReconciliation(role, { idle: false, running: true, maxSeq: 11, report: '', stateCursor: 11 })
  assert.equal(r.action, 'busy')
  assert.equal(applyNativeReconciliation(role, r), true)
  assert.equal(role.status, 'running')
  assert.equal(role.error, '')
  assert.equal(role.lastOutput, undefined)
})

test('an end without report or a failed reason never clears the real error', () => {
  const role = { engine: 'dsh', status: 'error', error: '旧错误', nativeCursor: 10 }
  assert.equal(decideNativeReconciliation(role, { idle: true, running: false, maxSeq: 12, report: '', endEvent: { seq: 12, reason: 'error' }, error: 'provider failed' }).action, 'failed')
  const r = decideNativeReconciliation(role, { idle: true, running: false, maxSeq: 12, report: 'partial', endEvent: { seq: 12, reason: 'aborted' } })
  assert.equal(r.action, 'failed')
  assert.equal(applyNativeReconciliation(role, r), false)
  assert.equal(role.error, '旧错误')
})
