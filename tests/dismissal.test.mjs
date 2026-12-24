import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TeamPulse } from '../lib/orchestrator.js'

const pause = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(check, ms = 2500) {
  const end = Date.now() + ms
  while (Date.now() < end) { if (check()) return; await pause(15) }
  assert.fail('timed out waiting for state')
}
const done = () => '本轮验证完成。\nTEAM_STATUS: DONE'

test('dismissal removes only settled history, preserves files and credentials, and falls back to the prior team', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-dismiss-')); t.after(() => fs.rm(home, { recursive: true, force: true }))
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-dismiss-work-')); t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  await fs.writeFile(path.join(workspace, 'deliverable.txt'), 'KEEP_ME')
  const pulse = new TeamPulse({ home })
  pulse.runAdapter = async () => ({ text: done() })
  const base = { workspace, maxRounds: 0, maxMinutes: 0, roles: [{ title: '验证成员', engine: 'echo' }] }
  const one = pulse.createTeam({ ...base, goal: '第一个已结束的协作' }).activeTeam
  await waitFor(() => pulse.runs.size === 0 && pulse.team(one.id)?.status === 'completed')
  const two = pulse.createTeam({ ...base, goal: '第二个已结束的协作' }).activeTeam
  await waitFor(() => pulse.runs.size === 0 && pulse.team(two.id)?.status === 'completed')

  // Removing the active newest team reveals the previous durable history.
  let result = pulse.deleteTeam(two.id)
  assert.equal(result.deletedTeamId, two.id)
  assert.equal(result.activeTeam.id, one.id)
  assert.equal(pulse.team(two.id), undefined)
  assert.equal(await fs.readFile(path.join(workspace, 'deliverable.txt'), 'utf8'), 'KEEP_ME', 'workspace is never recursively removed')
  let reloaded = new TeamPulse({ home })
  assert.deepEqual(reloaded.state.teams.map(x => x.id), [one.id], 'deletion is persisted atomically')
  assert.equal(reloaded.state.activeTeamId, one.id)

  // A live run cannot be dismissed or lose its mailbox identity. Stop must
  // settle first; afterward dismissal is allowed and the old history returns.
  let release; let observedAbort = false
  pulse.runAdapter = async (team, role, round, signal) => {
    await new Promise((resolve, reject) => {
      release = resolve
      signal.addEventListener('abort', () => { observedAbort = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }, { once: true })
    })
    return { text: done() }
  }
  const live = pulse.createTeam({ ...base, goal: '正在运行的协作' }).activeTeam
  await waitFor(() => Boolean(release) && pulse.runs.size === 1)
  assert.throws(() => pulse.deleteTeam(live.id), /先点停止/)
  assert.ok(pulse.team(live.id)); assert.ok(reloaded.team(one.id))
  pulse.stop(live.id)
  await waitFor(() => pulse.runs.size === 0 && pulse.team(live.id).status === 'stopped')
  assert.equal(observedAbort, true)
  result = pulse.deleteTeam(live.id)
  assert.equal(result.activeTeam.id, one.id)
  assert.throws(() => pulse.deleteTeam(live.id), /找不到这个团队/)
  assert.throws(() => pulse.deleteTeam(''), /找不到这个团队/)
  result = pulse.deleteTeam(one.id)
  assert.equal(result.activeTeam, null); assert.equal(result.teams.length, 0)
  reloaded = new TeamPulse({ home })
  assert.equal(reloaded.state.teams.length, 0); assert.equal(reloaded.state.activeTeamId, null)
})
