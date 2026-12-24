// Recovery policy: same model retries N times, then receiver/local catalog
// fallback models each retry N times. No paid model is invoked.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { TeamPulse } from '../lib/orchestrator.js'

async function setup(t, { attempts, delay = 1, models = ['primary', 'backup'] }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tp-retry-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const tp = new TeamPulse({ home: path.join(dir, 'home'), retryAttempts: attempts, retryDelayMs: delay })
  tp.engines = [{ id: 'codex', label: 'Codex', models: models.map(value => ({ value, label: value, efforts: ['low'], allowedEfforts: ['low'] })) }]
  const role = {
    id: 'r1', title: '成员', engine: 'codex', model: 'primary', status: 'running', turns: 0,
    subagentRuns: 0, nativeConfigDirty: false,
  }
  const team = { id: 'tretry', title: '重试测试', goal: '做一件事', workspace: dir, roles: [role], messages: [] }
  return { tp, team, role, dir }
}
const fail503 = () => Object.assign(new Error('HTTP 503 no_healthy_account'), { status: 503 })

test('same model retries until success; stale error is cleared and originalError kept', async t => {
  const { tp, team, role } = await setup(t, { attempts: 3 })
  const seen = []
  tp.runAdapter = async (_team, r) => {
    seen.push(r.model)
    if (seen.length < 3) throw fail503()
    return { text: '恢复成功\nTEAM_STATUS: DONE', meta: {} }
  }
  const res = await tp.runOne(team, role, 1, new AbortController().signal, 'go')
  assert.equal(res.text.includes('恢复成功'), true)
  assert.deepEqual(seen, ['primary', 'primary', 'primary'])
  assert.equal(role.status, 'done')
  assert.equal(role.error, '')
  assert.equal(role.retrying, false)
  assert.match(role.originalError || role.recoveredError || '', /503/)
})

test('exhausted primary switches to the next real catalog model and then succeeds', async t => {
  const { tp, team, role } = await setup(t, { attempts: 2 })
  const seen = []
  tp.runAdapter = async (_team, r) => {
    seen.push(r.model)
    if (r.model === 'primary') throw fail503()
    if (seen.length < 4) throw fail503()
    return { text: '备用模型完成\nTEAM_STATUS: DONE', meta: {} }
  }
  const res = await tp.runOne(team, role, 1, new AbortController().signal, 'go')
  assert.equal(res.text.includes('备用模型完成'), true)
  assert.deepEqual(seen, ['primary', 'primary', 'backup', 'backup'])
  assert.equal(role.status, 'done')
  assert.equal(role.model, 'primary', 'fallback is not silently promoted to the user primary model')
  assert.equal(role.currentModel, 'backup')
  assert.equal(role.error, '')
})

test('all models exhausted ends in final error after attempts × models calls', async t => {
  const { tp, team, role } = await setup(t, { attempts: 2 })
  const seen = []
  tp.runAdapter = async (_team, r) => { seen.push(r.model); throw fail503() }
  const res = await tp.runOne(team, role, 1, new AbortController().signal, 'go')
  assert.equal(seen.length, 4)
  assert.deepEqual(seen, ['primary', 'primary', 'backup', 'backup'])
  assert.equal(Boolean(res.error), true)
  assert.equal(role.status, 'error')
  assert.equal(role.retrying, false)
  assert.equal(role.retryExhausted, true)
  assert.match(role.originalError || '', /503/)
  assert.equal(team.retrying, false)
})

test('manual stop during retry wait cannot revive; AbortError is never retried', async t => {
  const { tp, team, role } = await setup(t, { attempts: 5, delay: 5000 })
  const control = new AbortController()
  const seen = []
  tp.retrySleep = async (_ms, signal) => {
    control.abort()
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  }
  tp.runAdapter = async (_team, r) => { seen.push(r.model); throw fail503() }
  const res = await tp.runOne(team, role, 1, control.signal, 'go')
  assert.equal(res.aborted, true)
  assert.deepEqual(seen, ['primary'])
  assert.equal(role.status, 'stopped')
  assert.equal(role.retrying, false)
  assert.equal(role.retryExhausted, false)
})
