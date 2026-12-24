// r3 独立验收（第3轮）：流式进度即时同步到对端。
// 发起端 Codex 成员（本地 app-server 协议桩，真实 stdio JSON-RPC）在回合中途先产出
// 一条阶段性 agentMessage，再继续工作一段时间后结束；接收端（Windows 侧栏所读的
// /link/v1/snapshot）必须在该成员仍 running 时就看到这条进度，而不是等回合结束。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tp-accept-progress-'))
process.env.TEAM_PULSE_HOME = path.join(tmp, 'default-store')
const { TeamPulse } = await import('../lib/orchestrator.js')
const { LinkNode } = await import('../lib/link.js')

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(fn, ms = 20000, label = 'condition') {
  const started = Date.now(); let last = null
  while (Date.now() - started < ms) {
    try { if (await fn()) return } catch (e) { last = e }
    await sleep(30)
  }
  throw new Error(`等待超时（${ms}ms）：${label}${last ? '；' + last.message : ''}`)
}
const SETTLED = ['completed', 'partial', 'error', 'blocked', 'waiting', 'stopped', 'max_rounds', 'timeout']

const stub = `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const send = x => console.log(JSON.stringify(x))
const threadId = 'session', turnId = 'turn-1'
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  const reply = result => send({ id, result })
  if (method === 'initialized') continue
  if (method === 'project/list') { reply({ data: [{ id: 'project', roots: [{ path: process.cwd() }] }] }); continue }
  if (method === 'thread/start' || method === 'thread/resume') { reply({ thread: { id: threadId, projectId: 'project', source: 'vscode' } }); continue }
  if (method === 'thread/list') { reply({ data: [{ id: threadId }] }); continue }
  if (method === 'turn/start') {
    reply({ turn: { id: turnId } })
    setTimeout(() => send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: '阶段一进度：已检索 3 个文件，正在写报告' } } }), 500)
    setTimeout(() => {
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: '阶段二完成：报告已写入。\\nTEAM_STATUS: DONE' } } })
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    }, 2600)
    continue
  }
  reply({})
}
`

test('流式进度：成员仍 running 时，接收端快照即可看到中途进度（不等回合结束）', async t => {
  const homeA = path.join(tmp, 'home-a'), homeB = path.join(tmp, 'home-b')
  const workspaceA = path.join(tmp, 'work-a'), workspaceB = path.join(tmp, 'work-b')
  fs.mkdirSync(workspaceA, { recursive: true }); fs.mkdirSync(workspaceB, { recursive: true })
  const stubPath = path.join(tmp, 'codex-stream-stub.mjs'); await fsp.writeFile(stubPath, stub, { mode: 0o700 })
  const quickCli = path.join(tmp, 'quick-cli.mjs')
  await fsp.writeFile(quickCli, `import fs from 'node:fs'\nfs.readFileSync(process.argv[2], 'utf8')\nconsole.log('远程成员完成。\\nTEAM_STATUS: DONE')\n`, { mode: 0o700 })
  const oldBin = process.env.TEAM_PULSE_CODEX_BIN; process.env.TEAM_PULSE_CODEX_BIN = stubPath
  const a = new TeamPulse({ home: homeA }); const b = new TeamPulse({ home: homeB })
  const la = new LinkNode({ manager: a, home: homeA, port: 0 }); const lb = new LinkNode({ manager: b, home: homeB, port: 0 })
  la.primary = () => '127.0.0.1'; lb.primary = () => '127.0.0.1'
  t.after(async () => {
    if (oldBin === undefined) delete process.env.TEAM_PULSE_CODEX_BIN; else process.env.TEAM_PULSE_CODEX_BIN = oldBin
    for (const m of [a, b]) for (const team of m.state.teams) if (m.runs.has(team.id) || m.pendingRuns.has(team.id)) { try { m.stop(team.id) } catch {} }
    await Promise.allSettled([la.stop(), lb.stop()])
    await waitFor(() => a.runs.size === 0 && b.runs.size === 0 && a.pendingRuns.size === 0 && b.pendingRuns.size === 0, 5000, 'cleanup').catch(() => {})
  })
  await Promise.all([la.start(), lb.start()])
  assert.ok(la.port > 0 && lb.port > 0, 'LinkNode 未监听')
  a.setRemoteRunner((payload, opts) => la.remoteWork(payload, opts))
  a.setGoalNotifier((team, goal, skipPeerId) => { la.pushGoalToAll(team, goal, skipPeerId).catch(() => {}) })
  a.setMessageNotifier((team, msg) => { la.pushMessageToAll(team, msg).catch(() => {}) })
  a.setProgressNotifier((team, payload) => { la.pushEventToAll(team, { kind: 'progress', ...payload }).catch(() => {}) })
  b.setGoalNotifier((team, goal, skipPeerId) => { lb.pushGoalToAll(team, goal, skipPeerId).catch(() => {}) })
  await la.connect(`127.0.0.1:${lb.port}`, lb.credentials().key)
  await waitFor(() => la.publicSnapshot().peers.find(p => p.id === lb.cfg.nodeId)?.online, 15000, '配对在线')

  // 团队含 1 名接收端托管的远程成员：接收端由此拥有同一逻辑团队的镜像（真机 Windows 情形），
  // 发起端本机成员的流式进度应实时合并进该镜像并出现在对端快照里。
  const created = a.createTeam({ title: '流式进度验收', goal: '验证对端运行中可见中途进度', workspace: workspaceA, roles: [
    { title: '流式成员', engine: 'codex' },
    { title: '远程成员', engine: 'custom', command: `node "${quickCli}" {prompt_file}`, peerId: lb.cfg.nodeId, remoteWorkspace: workspaceB },
  ] })
  const id = created.activeTeamId
  const recv = () => { const at = lb.wireSnapshot().activeTeam; return at && at.roles && at.roles[0] }
  await waitFor(() => { const r = recv(); return r && String(r.lastOutput || '').includes('阶段一进度') }, 8000, '接收端在回合中途看到阶段一进度')
  const mid = recv()
  assert.ok(String(mid.lastOutput).includes('阶段一进度：已检索 3 个文件'), `接收端中途进度文本不完整：${String(mid.lastOutput).slice(0, 120)}`)
  assert.equal(mid.status, 'running', '看到中途进度时该成员应仍为 running（证明不是回合结束后才同步）')
  const originTeam = a.team(id)
  assert.equal(originTeam.status, 'running', '接收端看到中途进度时发起端回合应仍在运行')
  assert.ok(!String(mid.lastOutput).includes('阶段二完成'), '此刻最终结果尚未产生')

  await waitFor(() => { const tm = a.team(id); return tm && SETTLED.includes(tm.status) && !a.runs.has(id) && !a.pendingRuns.has(id) }, 15000, '团队结束')
  await waitFor(() => { const r = recv(); return r && String(r.lastOutput || '').includes('阶段二完成') }, 6000, '接收端最终进度更新为阶段二完成')
  const end = recv()
  assert.equal(end.status, 'done', '结束后接收端成员状态应为 done')
})
