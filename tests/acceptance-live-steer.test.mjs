// r3 独立验收（第3轮）：运行中定向消息必须即时插入被发送成员的当前对话（引导），
// 而不是等下一轮收件箱。用本地 Codex app-server 协议桩（真实 stdio JSON-RPC，
// 非真实模型）验证：POST /api/messages {teamId,to,text} → orchestrator 调用
// turn/steer 到正在运行的该成员线程；其他成员不受影响；未知成员/缺 to 拒绝。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tp-accept-steer-'))
const store = path.join(tmp, 'store')
const proj = path.join(tmp, 'proj'); fs.mkdirSync(proj, { recursive: true })
const stubDir = path.join(tmp, 'stub'); fs.mkdirSync(stubDir, { recursive: true })
const eventsFile = path.join(stubDir, 'events.jsonl')

// Codex app-server 协议桩：turn/start 后若提示含 HOLD 则保持 turn 运行，直到
// 收到 turn/steer；收到后把引导文本作为 agentMessage 回显并结束 turn。
const stub = `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const send = x => console.log(JSON.stringify(x))
const trace = x => appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify(x) + '\\n')
const threadId = 'session', turnId = 'turn-1'
let held = false
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  const reply = result => send({ id, result })
  if (method === 'initialized') continue
  if (method === 'project/list') { reply({ data: [{ id: 'project', roots: [{ path: process.cwd() }] }] }); continue }
  if (method === 'thread/start' || method === 'thread/resume') { trace({ method, params }); reply({ thread: { id: threadId, projectId: 'project', source: 'vscode' } }); continue }
  if (method === 'thread/list') { reply({ data: [{ id: threadId }] }); continue }
  if (method === 'turn/start') {
    const text = (params.input || []).map(x => x.text || '').join('\\n')
    trace({ method, turnId, effort: params.effort, hasHold: text.includes('HOLD'), promptHead: text.slice(0, 160) })
    reply({ turn: { id: turnId } })
    if (text.includes('HOLD')) {
      held = true
      setTimeout(() => { if (!held) return; held = false; send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: 'HOLD 超时自动结束\\nTEAM_STATUS: DONE' } } }); send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } }) }, 25000)
      continue
    }
    send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: '普通回合完成\\nTEAM_STATUS: DONE' } } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    continue
  }
  if (method === 'turn/steer') {
    trace({ method, params })
    const steerText = (params.input || []).map(x => x.text || '').join('\\n')
    reply({ turnId: params.expectedTurnId || turnId })
    if (held) {
      held = false
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: '已收到运行中引导：' + steerText + '\\nTEAM_STATUS: DONE' } } })
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    }
    continue
  }
  reply({})
}
`
const stubPath = path.join(stubDir, 'codex-stub.mjs')
await fsp.writeFile(stubPath, stub, { mode: 0o700 })
process.env.TEAM_PULSE_HOME = store
process.env.TEAM_PULSE_DISABLE_LINK = '1'
process.env.TEAM_PULSE_DISABLE_NATIVE = '1'
process.env.TEAM_PULSE_CODEX_BIN = stubPath

const { apply } = await import('../lib/index.js')
const routes = new Map()
apply({ inject(_deps, cb) { cb({ webServer: { port: 0, register({ method, path: p, handler }) { routes.set(`${method} ${p}`, handler); return () => {} } } }) } })
await new Promise(r => setTimeout(r, 20))
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1')
  const h = routes.get(`${req.method} ${u.pathname}`)
  if (!h) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'no route' })); return }
  Promise.resolve(h(req, res)).catch(e => { res.writeHead(500); res.end(String(e)) })
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
test.after(() => new Promise(r => server.close(r)))

const page = await (await fetch(base + '/team-pulse/')).text()
const tokenValue = (page.match(/name="team-pulse-token"\s+content="([0-9a-f]+)"/) || [])[1]
assert.ok(tokenValue, '页面必须内嵌 Team Pulse token')
async function req(method, p, body) {
  const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-team-pulse-token': tokenValue }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text(); let json = null; try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(fn, ms = 15000, label = 'condition') {
  const started = Date.now()
  while (Date.now() - started < ms) { if (await fn()) return; await sleep(50) }
  throw new Error(`等待超时（${ms}ms）：${label}`)
}
const events = () => { try { return fs.readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s)) } catch { return [] } }
// 活动团队的完整字段（roles[].lastOutput、messages）在 activeTeam；teams[] 只是摘要。
const stateOf = async id => { const s = await req('GET', '/team-pulse/api/state'); return s.json?.activeTeam?.id === id ? s.json.activeTeam : (s.json.teams || []).find(t => t.id === id) }

let liveTeamId = null
test.after(async () => { if (liveTeamId) { try { await req('POST', '/team-pulse/api/stop', { teamId: liveTeamId }) } catch {} } await sleep(300) })
test('运行中定向消息：POST /api/messages{to} 必须即时 turn/steer 到该成员当前回合，而非下一轮', async t => {
  const created = await req('POST', '/team-pulse/api/teams', { goal: 'HOLD 运行中引导验收', workspace: proj, roles: [{ title: 'Codex成员', engine: 'codex' }] })
  assert.equal(created.status, 200, `创建团队失败：${created.text}`)
  const teamId = created.json.activeTeamId
  liveTeamId = teamId
  const snap = created.json.activeTeam
  assert.equal(snap.supportsTargetedMessages, true, 'snapshot 必须声明 supportsTargetedMessages:true')
  assert.ok(Array.isArray(snap.roles) && snap.roles.length === 1, '应有 1 名成员')
  const roleId = snap.roles[0].id
  assert.equal(snap.roles[0].effort, 'low', '新建 Codex 成员默认思考强度必须为 low')

  await waitFor(() => events().some(e => e.method === 'turn/start'), 15000, 'Codex 成员回合已开始（turn/start）')
  assert.equal(events().filter(e => e.method === 'turn/steer').length, 0, '发送前不应有 steer')

  // 参数校验
  assert.equal((await req('POST', '/team-pulse/api/messages', { teamId, text: '缺少 to' })).status, 400, '缺 to 必须 400')
  assert.equal((await req('POST', '/team-pulse/api/messages', { teamId, to: 'r99', text: '未知成员' })).status, 400, '未知 to 必须 400')
  assert.equal((await req('POST', '/team-pulse/api/messages', { teamId, to: roleId, text: '   ' })).status, 400, '空消息必须 400')

  const before = await stateOf(teamId)
  assert.equal(before.status, 'running', '发送前团队应仍在运行')
  const sentAt = Date.now()
  const sent = await req('POST', '/team-pulse/api/messages', { teamId, to: roleId, text: '请立即改做验收报告，并附上 SHA256' })
  assert.equal(sent.status, 200, `定向发送失败：${sent.text}`)
  assert.equal(sent.json.ok, true, '响应 ok 必须为 true')
  assert.equal(sent.json.steered, true, `运行中定向消息必须即时引导（steered:true），实际响应：${sent.text}`)

  await waitFor(() => events().some(e => e.method === 'turn/steer'), 4000, '4 秒内收到 turn/steer')
  const steer = events().find(e => e.method === 'turn/steer')
  const steerText = (steer.params.input || []).map(x => x.text || '').join('\n')
  assert.ok(steerText.includes('请立即改做验收报告，并附上 SHA256'), `turn/steer 必须携带用户消息原文，实际：${steerText.slice(0, 200)}`)
  assert.ok(steer.params.expectedTurnId === 'turn-1' || steer.params.turnId === 'turn-1', `turn/steer 必须指向当前运行回合 turn-1，实际参数：${JSON.stringify(steer.params).slice(0, 300)}`)
  assert.ok(Date.now() - sentAt < 4000, '必须即时送达（同一回合），不能等下一轮')

  // 团队应在同一轮内结束（没有被强行另起一轮）
  await waitFor(async () => { const tm = await stateOf(teamId); return tm && tm.status !== 'running' }, 15000, '引导后团队结束')
  const after = await stateOf(teamId)
  assert.equal(after.round, 1, `引导属于当前回合，不应多出轮次（实际 round=${after.round}）`)
  const afterRole = (after.roles || []).find(r => r.id === roleId)
  assert.ok(afterRole, '结束后快照应包含该成员')
  assert.equal(afterRole.status, 'done', `成员本轮应正常完成（实际 ${afterRole.status}）`)
  assert.ok(String(afterRole.lastOutput || '').includes('已收到运行中引导'), `成员本轮最终输出应体现引导内容，实际：${String(afterRole.lastOutput || '').slice(0, 200)}`)
  assert.ok(String(afterRole.lastOutput || '').includes('请立即改做验收报告'), '成员最终输出应包含被引导的消息原文')
  // 用户定向消息进入团队消息流并记录 to=该成员
  const stored = (after.messages || []).find(m => m.text && m.text.includes('请立即改做验收报告'))
  assert.ok(stored, '定向用户消息必须进入团队消息流（侧栏可见）')
  assert.equal(stored.to, roleId, '消息必须记录 to=被定向成员')
  assert.equal(stored.from, 'user', '消息 from 必须是 user')
  assert.equal(events().filter(e => e.method === 'turn/start').length, 1, '整个过程只应有一次 turn/start（同一回合被引导）')
})
