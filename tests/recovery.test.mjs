import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TeamPulse, isRetryableFailure } from '../lib/orchestrator.js'

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(fn, ms = 8000) {
  const until = Date.now() + ms
  while (Date.now() < until) { if (await fn()) return; await pause(15) }
  throw new Error('timed out waiting for recovery state')
}
async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-recovery-'))
  const home = path.join(root, 'home'), workspace = path.join(root, 'work')
  await fs.mkdir(workspace, { recursive: true })
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const pulse = new TeamPulse({ home, nodeId: 'recovery-test-node', ...options })
  pulse.engineModels = engine => engine === 'codex' ? [{ value: 'm1', efforts: ['low', 'medium'] }, { value: 'm2', efforts: ['medium', 'high'] }, { value: 'm3', efforts: ['high', 'max'] }] : []
  pulse.waitingForCancel = () => new Promise((resolve, reject) => {
    pulse.retrySleep = (ms, signal) => new Promise((done, fail) => {
      const abort = () => { const e = new Error('aborted'); e.name = 'AbortError'; fail(e) }
      if (signal?.aborted) return abort()
      signal?.addEventListener('abort', abort, { once: true })
      pulse.onRetryWait?.({ ms, done, fail })
    })
  })
  const start = (roles = [{ title: '实现', engine: 'codex', model: 'm1', effort: 'medium' }]) => pulse.createTeam({ title: '恢复验证', goal: '验证自动恢复不放过期错误', workspace, roles })
  return { pulse, home, workspace, start }
}
const transient = (message = '503 no_healthy_account: provider unavailable') => Object.assign(new Error(message), { status: 503 })
const done = (text = '恢复成功') => `${text}\nTEAM_STATUS: DONE`

test('retry classifier retries only transient failures and never explicit stop or exhausted final errors', () => {
  for (const e of [transient(), Object.assign(new Error('overloaded'), { status: 429 }), new Error('upstream timed out'), new Error('provider temporarily unavailable')]) assert.equal(isRetryableFailure(e), true)
  for (const e of [new Error('模型 ID 无效'), Object.assign(new Error('aborted'), { name: 'AbortError' }), Object.assign(transient(), { final: true }), Object.assign(transient(), { retryExhausted: true })]) assert.equal(isRetryableFailure(e), false)
})

test('same model waits, retries, succeeds, clears active error, and a manual next round starts from the configured primary again', async t => {
  const { pulse, start } = await fixture(t, { retryAttempts: 3, retryDelayMs: 30000 })
  const calls = [], waits = []
  pulse.retrySleep = async (ms, signal) => {
    const r = pulse.active().roles[0], team = pulse.active()
    waits.push(ms)
    assert.equal(r.status, 'retrying'); assert.equal(r.retrying, true); assert.equal(team.retrying, true)
    assert.equal(r.retryPhase, 'same-model'); assert.ok(r.nextRetryAt > Date.now())
    assert.match(r.originalError, /503 no_healthy_account/); assert.equal(team.retryRoleId, 'r1')
    assert.equal(signal.aborted, false); await pause(8)
  }
  pulse.runAdapter = async (team, role, round) => {
    calls.push({ model: role.model, effort: role.effort, round })
    if (calls.length < 3) throw transient()
    return { text: done() }
  }
  start()
  await waitFor(() => pulse.active()?.status === 'completed')
  const team = pulse.active(), r = team.roles[0]
  assert.deepEqual(calls.map(c => c.model), ['m1', 'm1', 'm1'])
  assert.deepEqual(waits, [30000, 30000])
  assert.equal(r.status, 'done'); assert.equal(r.turns, 1)
  assert.equal(r.retrying, false); assert.equal(r.error, ''); assert.equal(r.originalError, '')
  assert.equal(team.retrying, false); assert.equal(team.error, '')
  assert.match(r.recoveredError, /503 no_healthy_account/)
  assert.equal(r.retryPrimaryModel, 'm1')
  pulse.retrySleep = async (ms, signal) => { waits.push(ms) }
  pulse.resume(team.id)
  await waitFor(() => team.roles[0].turns === 2 && pulse.runs.size === 0)
  assert.deepEqual(calls.map(c => c.model), ['m1', 'm1', 'm1', 'm1'])
  assert.equal(team.status, 'completed'); assert.equal(team.roles[0].status, 'done')
  assert.equal(team.roles[0].error, ''); assert.equal(team.roles[0].retrying, false)
})

test('exhausted current model switches through receiver catalog after the configured delay, then stops with final error metadata', async t => {
  const { pulse, start } = await fixture(t, { retryAttempts: 2, retryDelayMs: 15000 })
  const calls = [], waits = []
  pulse.retrySleep = async (ms, signal) => { waits.push(ms); const r = pulse.active().roles[0]; assert.equal(r.retrying, true); assert.ok(r.nextRetryAt > Date.now()); await pause(4) }
  pulse.runAdapter = async (team, role) => { calls.push(role.model); throw transient('HTTP 503 service unavailable: all accounts down') }
  start()
  await waitFor(() => pulse.active()?.status === 'error')
  const team = pulse.active(), r = team.roles[0]
  // Two attempts per model, each fallback only from this receiver's real catalog.
  assert.deepEqual(calls, ['m1', 'm1', 'm2', 'm2', 'm3', 'm3'])
  assert.deepEqual(waits, [15000, 15000, 15000, 15000, 15000])
  assert.equal(r.status, 'error'); assert.equal(r.retrying, false); assert.equal(r.nextRetryAt, 0)
  assert.equal(r.retryExhausted, true); assert.equal(team.retrying, false)
  assert.match(r.error, /503 service unavailable/); assert.match(r.originalError, /503 service unavailable/)
  assert.match(team.error, /503 service unavailable/)
  assert.equal(pulse.publicTeam(team).roles[0].retryExhausted, true)
  assert.equal(pulse.publicTeam(team).retryExhausted, true)
  assert.equal(team.roles[0].model, 'm1', 'configured primary stays stable')
  assert.equal(team.roles[0].currentModel, 'm3', 'actual exhausted fallback remains visible')
  assert.equal(team.roles[0].lastFailureModel || team.roles[0].currentModel, 'm3')
  // Explicit Continue is a fresh normal cycle from the original configured model.
  pulse.runAdapter = async (team, role) => { calls.push(role.model); return { text: done() } }
  pulse.retrySleep = async () => {}
  pulse.resume(team.id)
  await waitFor(() => team.status === 'completed' && pulse.runs.size === 0)
  assert.equal(calls.at(-1), 'm1'); assert.equal(r.error, ''); assert.equal(r.retrying, false); assert.equal(r.retryExhausted, false)
})

test('fallback model success stays visible as recovered result while primary is preserved for later work', async t => {
  const { pulse, start } = await fixture(t, { retryAttempts: 1, retryDelayMs: 100 })
  const calls = [], waits = []
  pulse.retrySleep = async ms => { waits.push(ms); await pause(2) }
  pulse.runAdapter = async (team, role) => { calls.push(role.model); if (role.model === 'm1') throw transient(); return { text: done('由后续模型完成') } }
  start()
  await waitFor(() => pulse.active()?.status === 'completed')
  const r = pulse.active().roles[0]
  assert.deepEqual(calls, ['m1', 'm2']); assert.deepEqual(waits, [100])
  assert.equal(r.model, 'm1', 'configured primary stays stable after fallback succeeds'); assert.equal(r.currentModel, 'm2', 'actual fallback model stays visible'); assert.equal(r.retryPrimaryModel, 'm1'); assert.equal(r.status, 'done')
  assert.equal(r.error, ''); assert.equal(r.retrying, false); assert.equal(r.recoveredError, transient().message.replace('provider unavailable', 'provider unavailable'))
})

test('permanent validation error does not retry; manual Stop during a scheduled wait cancels recovery and invokes no further model call', async t => {
  const { pulse, start } = await fixture(t, { retryAttempts: 20, retryDelayMs: 15000 })
  let calls = 0, waiting = false, waitCalls = 0
  pulse.runAdapter = async () => { calls++; throw new Error('无效模型：这个错误不能重试') }
  start()
  await waitFor(() => pulse.active()?.status === 'error')
  assert.equal(calls, 1); assert.equal(waitCalls, 0); assert.equal(pulse.active().roles[0].retrying, false)
  pulse.state.teams = []; pulse.state.activeTeamId = null; pulse.save()
  // New team in the same isolated store: fail transiently and block in the delay until the user stops.
  pulse.retrySleep = (ms, signal) => { waitCalls++; waiting = true; return new Promise((resolve, reject) => {
    const abort = () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e) }
    signal.addEventListener('abort', abort, { once: true })
    pulse.onRetryWait?.({ ms, signal })
  }) }
  let released = false
  pulse.onRetryWait = ({ signal }) => { if (!released) { released = true; assert.equal(signal.aborted, false); pulse.stop(pulse.active().id) } }
  pulse.runAdapter = async (team, role) => { calls++; if (role.status === 'retrying') throw new Error('unexpected retry after stop'); throw transient() }
  calls = 0
  start()
  await waitFor(() => pulse.active()?.status === 'stopped' && pulse.runs.size === 0)
  await pause(30)
  const team = pulse.active(), r = team.roles[0]
  assert.equal(calls, 1); assert.equal(waitCalls, 1); assert.equal(waiting, true)
  assert.equal(team.status, 'stopped'); assert.equal(r.status, 'stopped'); assert.equal(r.retrying, false); assert.equal(r.nextRetryAt, 0)
  assert.equal(team.retrying, false); assert.equal(r.error, '')
})

test('a persisted in-flight retry becomes interrupted rather than auto-spending on host restart', async t => {
  const { pulse, home, workspace } = await fixture(t, {})
  const state = { version: 2, activeTeamId: 'told', teams: [{ id: 'told', title: '旧团队', goal: '不自动重启', workspace, status: 'running', retrying: true, retryRoleId: 'r1', round: 1, messages: [], roles: [{ id: 'r1', title: '成员', engine: 'codex', model: 'm2', status: 'retrying', retrying: true, nextRetryAt: Date.now() + 5000, retryAttempt: 4, maxAttempts: 20, originalError: 'old 503' }] }] }
  await fs.writeFile(path.join(home, 'state.json'), JSON.stringify(state))
  const reloaded = new TeamPulse({ home })
  const team = reloaded.active(), r = team.roles[0]
  assert.equal(team.status, 'interrupted'); assert.equal(r.status, 'stopped'); assert.equal(r.retrying, false); assert.equal(team.retrying, false); assert.equal(r.nextRetryAt, 0)
})
