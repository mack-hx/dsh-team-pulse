import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TeamPulse } from '../lib/orchestrator.js'
import { LinkNode } from '../lib/link.js'

const pause = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(fn, ms = 10000) {
  const until = Date.now() + ms
  while (Date.now() < until) { if (await fn()) return; await pause(20) }
  throw new Error('timed out waiting for remote recovery')
}
const done = (text = '远程备用模型完成') => `${text}\nTEAM_STATUS: DONE`
const transient = () => Object.assign(new Error('503 no_healthy_account: 上游账号池暂不可用'), { status: 503 })

test('receiver owns remote-member retries and switches through its own real catalog; origin records actual fallback without losing primary', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-remote-recovery-')); t.after(() => fs.rm(root, { recursive: true, force: true }))
  const homeA = path.join(root, 'a'), homeB = path.join(root, 'b'), workA = path.join(root, 'workA'), workB = path.join(root, 'workB')
  await fs.mkdir(workA, { recursive: true }); await fs.mkdir(workB, { recursive: true })
  const a = new TeamPulse({ home: homeA, nodeId: 'remote-origin-test', retryAttempts: 2, retryDelayMs: 0 })
  const b = new TeamPulse({ home: homeB, nodeId: 'remote-receiver-test', retryAttempts: 2, retryDelayMs: 0 })
  // The receiver advertises two actual models for this engine. The origin has
  // no matching models and must not invent or borrow its own names.
  b.engines = [{ id: 'echo', label: '演练', models: [{ value: 'primary', provider: 'b-provider' }, { value: 'backup', provider: 'b-provider-alt' }] }]
  a.engines = [{ id: 'echo', label: '演练', models: [{ value: 'origin-only' }] }]
  const la = new LinkNode({ manager: a, home: homeA, port: 0, version: '0.6.2' })
  const lb = new LinkNode({ manager: b, home: homeB, port: 0, version: '0.6.2' })
  la.primary = () => '127.0.0.1'; lb.primary = () => '127.0.0.1'
  t.after(async () => {
    for (const m of [a, b]) for (const team of m.state.teams) if (m.runs.has(team.id) || m.pendingRuns.has(team.id)) { try { m.stop(team.id) } catch {} }
    await Promise.allSettled([la.stop(), lb.stop()])
    await waitFor(() => a.runs.size === 0 && b.runs.size === 0 && a.pendingRuns.size === 0 && b.pendingRuns.size === 0).catch(() => {})
  })
  await Promise.all([la.start(), lb.start()])
  a.setRemoteRunner((payload, opts) => la.remoteWork(payload, opts))
  a.setRemoteCatalog(peerId => la.cfg.peers.find(p => p.id === peerId)?.remote?.engines || [])
  await la.connect(`127.0.0.1:${lb.port}`, lb.credentials().key)
  await waitFor(() => la.cfg.peers[0]?.online && la.cfg.peers[0]?.remote?.engines)
  const advertised = la.publicSnapshot().peers.find(p => p.id === lb.cfg.nodeId).remote
  assert.deepEqual(advertised.engines.find(e => e.id === 'echo').models.map(m => m.value), ['primary', 'backup'], 'origin sees only receiver-public model metadata')
  assert.equal(advertised.engines.some(e => e.id === 'codex' && e.models.some(m => m.value === 'origin-only')), false)

  const seen = []
  b.runAdapter = async (team, role, round) => {
    seen.push({ model: role.model, provider: b.engines.find(e => e.id === role.engine).models.find(m => m.value === role.model)?.provider })
    if (role.model === 'primary') throw transient()
    return { text: done(), meta: {} }
  }
  // A tiny delay between the receiver's real attempts without lengthening the test.
  b.retrySleep = async ms => { assert.equal(ms, 0); await pause(2) }
  const origin = a.createTeam({ title: '远程恢复', goal: '验证远程成员的恢复在接收机执行', workspace: workA,
    roles: [{ title: '在Windows上工作的成员', engine: 'echo', model: 'primary', peerId: lb.cfg.nodeId, remoteWorkspace: workB }] })
  await waitFor(() => a.team(origin.activeTeamId)?.status === 'completed', 15000)
  const at = a.team(origin.activeTeamId), ar = at.roles[0]
  const bt = b.state.teams.find(t => t.logical?.id === origin.activeTeamId), br = bt.roles[0]
  assert.deepEqual(seen, [{ model: 'primary', provider: 'b-provider' }, { model: 'primary', provider: 'b-provider' }, { model: 'backup', provider: 'b-provider-alt' }], 'receiver retries current model twice, waits, then switches to its own backup')
  assert.equal(ar.status, 'done'); assert.equal(ar.model, 'primary', 'origin configured primary stays stable'); assert.equal(ar.currentModel, 'backup', 'origin displays actual receiver-side fallback')
  assert.equal(ar.retrying, false); assert.equal(ar.error, ''); assert.equal(at.error, ''); assert.equal(at.retrying, false)
  assert.equal(ar.retryExhausted, false); assert.equal(at.retryExhausted, false)
  assert.equal(br.status, 'done'); assert.equal(br.model, 'primary', 'receiver keeps configured primary'); assert.equal(br.currentModel, 'backup', 'receiver records actual fallback'); assert.match(br.recoveredError, /503/)
  assert.match(at.messages.find(m => m.kind === 'report' && m.from === 'r1')?.text || '', /远程备用模型完成/)
})

test('remote terminal failure stays terminal on origin and reports the last actual model without multiplying retries', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-remote-exhaust-')); t.after(() => fs.rm(root, { recursive: true, force: true }))
  const homeA = path.join(root, 'a'), homeB = path.join(root, 'b'), workA = path.join(root, 'workA'), workB = path.join(root, 'workB')
  await fs.mkdir(workA, { recursive: true }); await fs.mkdir(workB, { recursive: true })
  const a = new TeamPulse({ home: homeA, nodeId: 'remote-origin-exhaust', retryAttempts: 3, retryDelayMs: 0 })
  const b = new TeamPulse({ home: homeB, nodeId: 'remote-receiver-exhaust', retryAttempts: 1, retryDelayMs: 0 })
  b.engines = [{ id: 'echo', label: '演练', models: [{ value: 'primary' }, { value: 'backup' }] }]
  const la = new LinkNode({ manager: a, home: homeA, port: 0, version: '0.6.2' })
  const lb = new LinkNode({ manager: b, home: homeB, port: 0, version: '0.6.2' })
  la.primary = () => '127.0.0.1'; lb.primary = () => '127.0.0.1'
  t.after(async () => { await Promise.allSettled([la.stop(), lb.stop()]); await waitFor(() => a.runs.size === 0 && b.runs.size === 0).catch(() => {}) })
  await Promise.all([la.start(), lb.start()]); a.setRemoteRunner((p, o) => la.remoteWork(p, o)); await la.connect(`127.0.0.1:${lb.port}`, lb.credentials().key)
  const seen = []
  b.runAdapter = async (_t, role) => { seen.push(role.model); throw transient() }
  const origin = a.createTeam({ title: '远程耗尽', goal: '验证最终失败只上报一次', workspace: workA, roles: [{ title: '接收机成员', engine: 'echo', model: 'primary', peerId: lb.cfg.nodeId, remoteWorkspace: workB }] })
  await waitFor(() => a.team(origin.activeTeamId)?.status === 'error', 8000)
  const at = a.team(origin.activeTeamId), ar = at.roles[0]
  assert.deepEqual(seen, ['primary', 'backup'], 'only receiver attempts; origin does not run its 3-attempt loop again')
  assert.equal(ar.status, 'error'); assert.equal(ar.retrying, false); assert.equal(ar.retryExhausted, true); assert.equal(at.retryExhausted, true)
  assert.equal(ar.model, 'primary'); assert.equal(ar.currentModel, 'backup'); assert.match(ar.error, /503|no_healthy_account/)
})
