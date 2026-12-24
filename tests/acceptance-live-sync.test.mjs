// r3 独立验收（第3轮）：跨节点同一逻辑团队的实时视图一致性。
// 场景：发起端 Mac 团队有本机成员 + 远程成员；进入第 2 轮时，接收端
// /link/v1/snapshot 的 activeTeam.round / status / roles[].round 必须与发起端一致，
// 不能停留在接收端镜像队的旧 round（真机曾出现 Windows=2、Mac=3）。
// 全部使用本地自定义 CLI 夹具，不调用真实模型。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tp-accept-livesync-'))
process.env.TEAM_PULSE_HOME = path.join(tmp, 'default-store')
const { TeamPulse } = await import('../lib/orchestrator.js')
const { LinkNode } = await import('../lib/link.js')

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(fn, ms = 20000, label = 'condition') {
  const started = Date.now(); let last = null
  while (Date.now() - started < ms) {
    try { if (await fn()) return } catch (e) { last = e }
    await sleep(40)
  }
  throw new Error(`等待超时（${ms}ms）：${label}${last ? '；' + last.message : ''}`)
}
const SETTLED = ['completed', 'partial', 'error', 'blocked', 'waiting', 'stopped', 'max_rounds', 'timeout']

test('跨节点视图：第2轮运行中/结束后，接收端 activeTeam 的 round/status/角色 round 与发起端一致', async t => {
  const homeA = path.join(tmp, 'home-a'), homeB = path.join(tmp, 'home-b')
  const workspaceA = path.join(tmp, 'work-a'), workspaceB = path.join(tmp, 'work-b')
  const probeDir = path.join(tmp, 'probe'); fs.mkdirSync(probeDir, { recursive: true })
  await fsp.mkdir(workspaceA, { recursive: true }); await fsp.mkdir(workspaceB, { recursive: true })
  process.env.TP_PROBE_DIR = probeDir
  const slowCli = path.join(probeDir, 'slow-cli.mjs')
  await fsp.writeFile(slowCli, `import fs from 'node:fs'
const role = process.env.DSH_TEAM_AGENT || '?'
const round = Number(process.env.DSH_TEAM_ROUND || 0)
const prompt = fs.readFileSync(process.argv[2], 'utf8')
fs.writeFileSync(process.env.TP_PROBE_DIR + '/' + role + '-round' + round + '.json', JSON.stringify({ role, round, prompt }))
await new Promise(r => setTimeout(r, 1200))
console.log('远程/本机检查完成。\\nTEAM_STATUS: DONE')
`, { mode: 0o700 })

  const a = new TeamPulse({ home: homeA }); const b = new TeamPulse({ home: homeB })
  const la = new LinkNode({ manager: a, home: homeA, port: 0 }); const lb = new LinkNode({ manager: b, home: homeB, port: 0 })
  la.primary = () => '127.0.0.1'; lb.primary = () => '127.0.0.1'
  t.after(async () => {
    for (const m of [a, b]) for (const team of m.state.teams) if (m.runs.has(team.id) || m.pendingRuns.has(team.id)) { try { m.stop(team.id) } catch {} }
    await Promise.allSettled([la.stop(), lb.stop()])
    await waitFor(() => a.runs.size === 0 && b.runs.size === 0 && a.pendingRuns.size === 0 && b.pendingRuns.size === 0, 5000, 'cleanup').catch(() => {})
  })
  await Promise.all([la.start(), lb.start()])
  assert.ok(la.port > 0 && lb.port > 0, 'LinkNode 未监听')
  a.setRemoteRunner((payload, opts) => la.remoteWork(payload, opts))
  a.setGoalNotifier((team, goal, skipPeerId) => { la.pushGoalToAll(team, goal, skipPeerId).catch(() => {}) })
  // 与 lib/index.js 的实际装配一致：消息与实时进度经跨机推送到达接收端。
  a.setMessageNotifier((team, msg) => { la.pushMessageToAll(team, msg).catch(() => {}) })
  a.setProgressNotifier((team, payload) => { la.pushEventToAll(team, { kind: 'progress', ...payload }).catch(() => {}) })
  b.setGoalNotifier((team, goal, skipPeerId) => { lb.pushGoalToAll(team, goal, skipPeerId).catch(() => {}) })
  await la.connect(`127.0.0.1:${lb.port}`, lb.credentials().key)
  await waitFor(() => la.publicSnapshot().peers.find(p => p.id === lb.cfg.nodeId)?.online, 15000, '配对在线')

  const created = a.createTeam({
    title: '跨节点视图一致性验收', goal: '验证两端 round/status/角色一致', workspace: workspaceA,
    roles: [
      { title: '本机成员', engine: 'custom', command: `node "${slowCli}" {prompt_file}` },
      { title: '远程成员', engine: 'custom', command: `node "${slowCli}" {prompt_file}`, peerId: lb.cfg.nodeId, remoteWorkspace: workspaceB },
    ],
  })
  const id = created.activeTeamId
  await waitFor(() => { const tm = a.team(id); return tm && SETTLED.includes(tm.status) && !a.runs.has(id) && !a.pendingRuns.has(id) }, 20000, '首轮结束')
  const wireB = () => lb.wireSnapshot().activeTeam
  const wireA = () => a.logicalWireTeam(a.team(id))
  assert.equal(wireB().round, 1, '首轮后接收端 round 应为 1')
  assert.equal(wireB().status, wireA().status, '首轮后两端 status 应一致')
  assert.equal(wireB().roles.length, 2, '接收端必须看到全部 2 名成员')

  // 第 2 轮：等待接收端快照 round 追上发起端
  a.resume(id)
  await waitFor(() => { const tm = a.team(id); return tm.round >= 2 && tm.status === 'running' }, 8000, '发起端进入第2轮')
  const originRunning = wireA()
  assert.equal(originRunning.round, 2)
  await waitFor(() => { try { return wireB().round === 2 } catch { return false } }, 8000, '接收端 activeTeam.round 在第2轮运行中追上 2')
  const recvRunning = wireB()
  assert.equal(recvRunning.status, originRunning.status, '第2轮运行中两端 status 必须一致（同为 running）')
  for (const r of originRunning.roles) {
    const rr = recvRunning.roles.find(x => x.id === r.id)
    assert.ok(rr, `接收端缺少角色 ${r.id}`)
    assert.equal(rr.round, r.round, `第2轮运行中角色 ${r.id} 的 round 两端必须一致`)
    assert.equal(rr.status, r.status, `第2轮运行中角色 ${r.id} 的 status 两端必须一致`)
  }

  await waitFor(() => { const tm = a.team(id); return SETTLED.includes(tm.status) && !a.runs.has(id) && !a.pendingRuns.has(id) }, 25000, '第2轮结束')
  const originDone = wireA(), recvDone = wireB()
  assert.equal(recvDone.round, originDone.round, '第2轮结束后两端 round 必须一致')
  assert.equal(recvDone.round, 2)
  assert.equal(recvDone.status, originDone.status, '第2轮结束后两端 status 必须一致')
  for (const r of originDone.roles) {
    const rr = recvDone.roles.find(x => x.id === r.id)
    assert.equal(rr.round, r.round, `结束后角色 ${r.id} 的 round 两端必须一致`)
  }
  // 消息视图：两端最近消息 id 集合一致（接收端可见发起端与本机回报）
  const idsA = new Set(originDone.recentMessages.map(m => m.id))
  const idsB = new Set(recvDone.recentMessages.map(m => m.id))
  assert.ok(idsA.size > 0 && idsB.size > 0, '两端都应有消息')
  const missing = [...idsA].filter(x => !idsB.has(x))
  assert.equal(missing.length, 0, `接收端 recentMessages 缺少发起端消息 id: ${missing.join(',')}`)
})
