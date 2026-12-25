// Dynamic roster: real orchestrator, no model calls (echo or deterministic stubs).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TeamPulse } from '../lib/orchestrator.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(check, ms = 4000, label = 'condition') {
  const end = Date.now() + ms
  while (Date.now() < end) { if (check()) return; await sleep(10) }
  assert.fail('timed out waiting for ' + label)
}
const DONE = '本轮验证完成。\nTEAM_STATUS: DONE'

test('add/remove validates, never reuses IDs, persists, never auto-starts, and protects the last member', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-roster-'))
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-roster-ws-'))
  t.after(async () => { await Promise.all([fs.rm(home, { recursive: true, force: true }), fs.rm(workspace, { recursive: true, force: true })]) })
  const pulse = new TeamPulse({ home })
  pulse.runAdapter = async () => ({ text: DONE })
  const created = pulse.createTeam({ goal: '成员可以持续增删', workspace, roles: [{ title: '总控', engine: 'echo' }] }).activeTeam
  assert.equal(created.supportsRosterEdit, true)
  assert.equal(pulse.snapshot().supportsRosterEdit, true)
  await waitFor(() => pulse.runs.size === 0 && pulse.team(created.id).status === 'completed', 4000, 'initial echo completion')

  const before = pulse.team(created.id)
  for (const role of [
    {}, { title: '   ', engine: 'echo' }, { title: '总控', engine: 'echo' }, { title: 'x'.repeat(51), engine: 'echo' },
    { title: '自研', engine: 'custom', command: '' }, { title: '远端', engine: 'echo', peerId: 'remote-node', remoteWorkspace: 'relative/path' },
    { title: '未知模型', engine: 'dsh', model: 'definitely-not-in-catalog' },
  ]) assert.throws(() => pulse.addRole(created.id, role))
  assert.equal(before.roles.length, 1, 'invalid additions leave roster untouched')

  const added = pulse.addRole(created.id, { title: '事实审查', instructions: '只审结论和证据', engine: 'echo', effort: 'nonsense', status: 'running', lastStatus: 'DONE', peerId: 'bad peer string' })
  assert.equal(added.roleAdded, true)
  assert.equal(added.member.id, 'r2'); assert.equal(added.member.status, 'idle')
  assert.equal(added.member.round, 0); assert.equal(added.member.turns, 0); assert.equal(added.member.instructions, '只审结论和证据')
  assert.equal(added.activeTeam.roles.length, 2)
  await sleep(60)
  assert.equal(pulse.runs.size, 0, 'adding to a settled team must not start a run')
  assert.equal(pulse.team(created.id).roles.find(r => r.id === 'r2').turns, 0)
  assert.equal(pulse.pendingRuns.size, 0)

  // Sequence survives reload and removing an earlier member cannot reuse r2.
  const restarted = new TeamPulse({ home })
  restarted.runAdapter = async () => ({ text: DONE })
  assert.equal(restarted.team(created.id).roles[1].title, '事实审查')
  assert.equal(restarted.addRole(created.id, { title: '资料检索', engine: 'echo' }).member.id, 'r3')
  const removed = await restarted.removeRole(created.id, 'r2')
  assert.equal(removed.roleRemoved, true); assert.deepEqual(restarted.team(created.id).roles.map(r => r.id), ['r1', 'r3'])
  assert.equal(restarted.addRole(created.id, { title: '事实审查', engine: 'echo' }).member.id, 'r4', 'removed title may be reused but never the ID')
  await restarted.removeRole(created.id, 'r3'); await restarted.removeRole(created.id, 'r4')
  assert.equal(restarted.team(created.id).roles.length, 1)
  await assert.rejects(() => restarted.removeRole(created.id, 'r1'), /至少保留一名成员/)
  assert.equal(restarted.runs.size, 0, 'removal from settled team must not start a run')
  assert.equal(new TeamPulse({ home }).team(created.id).roles[0].id, 'r1')
})

test('logical receiver roster and missing teams reject safely', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-roster-shared-'))
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-roster-shared-ws-'))
  t.after(async () => { await Promise.all([fs.rm(home, { recursive: true, force: true }), fs.rm(workspace, { recursive: true, force: true })]) })
  const pulse = new TeamPulse({ home }); pulse.runAdapter = async () => ({ text: DONE })
  const created = pulse.createTeam({ goal: '共享名单', workspace, roles: [{ title: '总控', engine: 'echo' }] }).activeTeam
  await waitFor(() => pulse.runs.size === 0)
  assert.throws(() => pulse.addRole(created.id, { title: '空', engine: 'custom', command: 'x'.repeat(1501) }), /自定义命令太长/)
  const team = pulse.team(created.id); team.logical = { id: 'logical-x', originNodeId: 'peer-origin', roles: [], messages: [] }
  assert.equal(pulse.publicTeam(team).supportsRosterEdit, false)
  assert.throws(() => pulse.addRole(team.id, { title: '新成员', engine: 'echo' }), /发起端统一管理/)
  await assert.rejects(() => pulse.removeRole(team.id, 'r1'), /发起端统一管理/)
  assert.equal(team.roles.length, 1)
  assert.throws(() => pulse.addRole('missing', { title: '新成员', engine: 'echo' }), /找不到这个团队/)
  await assert.rejects(() => pulse.removeRole('missing', 'r1'), /找不到这个团队/)
})

test('removing a running member aborts only it; another member continues; the added member joins once with a full brief', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-roster-live-'))
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-roster-live-ws-'))
  t.after(async () => { await Promise.all([fs.rm(home, { recursive: true, force: true }), fs.rm(workspace, { recursive: true, force: true })]) })
  const pulse = new TeamPulse({ home })
  const calls = new Map()
  const releases = new Map()
  const aborted = new Set()
  pulse.runAdapter = async (team, role, round, signal, onText, prompt) => {
    const list = calls.get(role.id) || []; list.push({ round, prompt }); calls.set(role.id, list)
    if (role.id === 'r1' || role.id === 'r2') {
      await new Promise((resolve, reject) => {
        releases.set(role.id, resolve)
        signal.addEventListener('abort', () => { aborted.add(role.id); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }, { once: true })
      })
      return { text: DONE }
    }
    return { text: DONE }
  }
  const created = pulse.createTeam({ goal: '运行中增删互不干扰', workspace, roles: [{ title: '总控', engine: 'echo' }, { title: '研究', engine: 'echo' }] }).activeTeam
  await waitFor(() => releases.has('r1') && releases.has('r2') && pulse.runs.size === 1, 4000, 'both original members running')
  const third = pulse.addRole(created.id, { title: '审查员', engine: 'echo', instructions: '独立检查两份报告' }).member
  assert.equal(third.id, 'r3'); assert.equal(third.status, 'idle'); assert.equal(calls.has('r3'), false, 'current round roster is stable')
  const removed = await pulse.removeRole(created.id, 'r1')
  assert.equal(removed.roleRemoved, true)
  assert.equal(aborted.has('r1'), true); assert.equal(aborted.has('r2'), false, 'only removed member signal is aborted')
  assert.deepEqual(pulse.team(created.id).roles.map(r => r.id), ['r2', 'r3'])
  assert.equal(pulse.runs.size, 1, 'other member is still working')
  assert.equal(calls.get('r2').length, 1)
  releases.get('r2')()
  await waitFor(() => pulse.runs.size === 0 && calls.has('r3'), 4000, 'next round picks up the new member')
  const team = pulse.team(created.id)
  assert.deepEqual(team.roles.map(r => r.id), ['r2', 'r3'])
  assert.equal(team.roles.find(r => r.id === 'r2').turns, 1)
  assert.equal(team.roles.find(r => r.id === 'r3').turns, 1)
  assert.equal(calls.get('r1').length, 1, 'removed member gets no further work')
  assert.equal(calls.get('r2').length, 1, 'completed member is not spuriously re-run for a new member')
  assert.match(calls.get('r3')[0].prompt, /审查员/)
  assert.match(calls.get('r3')[0].prompt, /独立检查两份报告/)
  assert.equal(team.status, 'completed')
  assert.equal(new TeamPulse({ home }).team(created.id).roles.some(r => r.id === 'r1'), false, 'removal is persisted')
})
