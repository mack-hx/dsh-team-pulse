// r3 独立验收（第3轮）：定向消息即时投递契约 + 建队后模型/思考强度编辑并持久生效。
// 契约依据 r2 21:50 提议、r1 待确认：
//   POST /team-pulse/api/messages {teamId,to,text}；snapshot.supportsTargetedMessages === true
//   POST /team-pulse/api/role {teamId,roleId,model,effort}；Codex 新成员默认 effort=low
// 只使用本地自定义 CLI 夹具与 Codex app-server 协议桩，不调用真实模型。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tp-accept-steer-'))
const wsRoot = path.join(tmp, 'projects'); fs.mkdirSync(wsRoot, { recursive: true })
const projA = path.join(wsRoot, 'alpha'); fs.mkdirSync(projA, { recursive: true })
const probeDir = path.join(tmp, 'probe'); fs.mkdirSync(probeDir, { recursive: true })
process.env.TEAM_PULSE_HOME = path.join(tmp, 'store')
process.env.TEAM_PULSE_DISABLE_LINK = '1'
process.env.TEAM_PULSE_DISABLE_NATIVE = '1'
process.env.TEAM_PULSE_WORKSPACE_ROOTS = wsRoot
process.env.TP_PROBE_DIR = probeDir

// ── 本地自定义 CLI 夹具：把收到的 prompt / {model} 参数逐轮落盘，立即 DONE ──
const probeCli = path.join(probeDir, 'probe-cli.mjs')
await fsp.writeFile(probeCli, `import fs from 'node:fs'
const role = process.env.DSH_TEAM_AGENT || '?'
const round = Number(process.env.DSH_TEAM_ROUND || 0)
const prompt = fs.readFileSync(process.argv[2], 'utf8')
const dir = process.env.TP_PROBE_DIR
fs.mkdirSync(dir, { recursive: true })
fs.writeFileSync(dir + '/' + role + '-round' + round + '-' + Date.now() + '.json', JSON.stringify({ role, round, model: process.argv[3] || '', prompt }))
console.log('已完成本轮检查。\\nTEAM_STATUS: DONE')
`, { mode: 0o700 })

// ── Codex app-server 协议桩：记录 thread/start|resume 的 model 与 turn/start 的 effort ──
const codexStub = path.join(probeDir, 'fake-codex.mjs')
await fsp.writeFile(codexStub, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const send = x => console.log(JSON.stringify(x))
const threadId = 'thread-fake-1'
let n = 0
const trace = x => appendFileSync(process.env.TP_PROBE_DIR + '/codex-events.jsonl', JSON.stringify(x) + '\\n')
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  const reply = result => send({ id, result })
  if (method === 'initialized') continue
  if (method === 'project/list') reply({ data: [{ id: 'project', roots: [{ path: process.cwd() }] }] })
  else if (method === 'thread/start' || method === 'thread/resume') {
    trace({ method, model: params?.model || '', cwd: params?.cwd || '' })
    reply({ thread: { id: threadId, projectId: 'project', source: 'vscode' } })
  } else if (method === 'thread/name/set' || method === 'thread/metadata/update') reply({})
  else if (method === 'thread/list') reply({ data: [], nextCursor: undefined })
  else if (method === 'turn/start') {
    const turnId = 'turn-' + (++n)
    trace({ method, effort: params?.effort || '', text: String(params?.input?.[0]?.text || '').slice(0, 80) })
    reply({ turn: { id: turnId } })
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } })
    send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: '完成。\\nTEAM_STATUS: DONE' } } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  } else reply({})
}
`, { mode: 0o700 })
process.env.TEAM_PULSE_CODEX_BIN = codexStub

const { apply } = await import('../lib/index.js')
const routes = new Map()
apply({
  inject(_deps, cb) {
    cb({ webServer: { port: 0, register({ method, path: p, handler }) { routes.set(`${method} ${p}`, handler); return () => {} } } })
  },
})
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
const token = (page.match(/name="team-pulse-token"\s+content="([0-9a-f]+)"/) || [])[1]
assert.ok(token, '页面必须内嵌 Team Pulse token')
async function req(method, p, body) {
  const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-team-pulse-token': token }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text(); let json = null; try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(fn, ms = 15000, label = 'condition') {
  const started = Date.now()
  while (Date.now() - started < ms) { if (await fn()) return; await sleep(50) }
  throw new Error(`等待超时（${ms}ms）：${label}`)
}
const SETTLED = ['completed', 'partial', 'error', 'blocked', 'waiting', 'stopped', 'max_rounds', 'timeout']
async function teamState(id) {
  const s = await req('GET', '/team-pulse/api/state')
  // 活动团队的完整消息在 activeTeam（publicTeam）；teams[] 只是摘要列表。
  const at = s.json?.activeTeam && s.json.activeTeam.id === id ? s.json.activeTeam : null
  const summary = (s.json?.teams || []).find(x => x.id === id)
  return { snapshot: s.json, team: at || summary, summary }
}
function probeFiles(role) {
  return fs.readdirSync(probeDir).filter(f => f.startsWith(role + '-round')).map(f => JSON.parse(fs.readFileSync(path.join(probeDir, f), 'utf8')))
}

test('定向消息 API：必须显式 to，只投递给被定向成员，不广播', async t => {
  const created = await req('POST', '/team-pulse/api/teams', {
    goal: '定向消息验收：甲乙各司其职', workspace: projA,
    roles: [
      { title: '甲', engine: 'custom', command: `node "${probeCli}" {prompt_file} {model}` },
      { title: '乙', engine: 'custom', command: `node "${probeCli}" {prompt_file} {model}` },
    ],
  })
  assert.equal(created.status, 200, `创建团队失败：${created.text}`)
  const teamId = created.json.activeTeamId
  const roles = created.json.activeTeam.roles
  assert.deepEqual(roles.map(r => r.id), ['r1', 'r2'])
  const snap = await req('GET', '/team-pulse/api/state')
  assert.equal(snap.json.supportsTargetedMessages, true, 'snapshot 必须暴露 supportsTargetedMessages:true，旧版 UI/对端才能识别定向能力')
  await waitFor(async () => { const { team } = await teamState(teamId); return team && SETTLED.includes(team.status) }, 15000, '首轮结束')

  // 负例：缺 to / 未知成员必须 400，绝不能静默退化为 @全体
  const missing = await req('POST', '/team-pulse/api/messages', { teamId, text: '没有指定对象的消息' })
  assert.equal(missing.status, 400, `缺少 to 必须 400（实际 ${missing.status} ${missing.text}）`)
  const unknown = await req('POST', '/team-pulse/api/messages', { teamId, to: 'r9', text: '发给不存在成员' })
  assert.equal(unknown.status, 400, `未知 to 必须 400（实际 ${unknown.status}）`)
  const empty = await req('POST', '/team-pulse/api/messages', { teamId, to: 'r1', text: '   ' })
  assert.equal(empty.status, 400, '空消息必须 400')
  let { team: afterNeg } = await teamState(teamId)
  assert.equal((afterNeg.messages || []).some(m => /没有指定对象的消息|发给不存在成员/.test(m.text)), false, '被拒绝的消息不得写入团队消息')

  // 正例：定向给 r1
  const text = '定向引导：只交给甲处理，乙不要响应'
  const sent = await req('POST', '/team-pulse/api/messages', { teamId, to: 'r1', text })
  assert.equal(sent.status, 200, `定向发送失败：${sent.text}`)
  assert.equal(sent.json.ok, true)
  let { team } = await teamState(teamId)
  const stored = (team.messages || []).find(m => m.text === text)
  assert.ok(stored, '定向消息必须进入团队消息流（侧栏可见）')
  assert.equal(stored.to, 'r1', '消息必须记录 to=r1，而不是 all')
  assert.equal(stored.from, 'user', '来自用户的消息 from 必须是 user')
  assert.equal((team.messages || []).some(m => m.text === text && m.to === 'all'), false, '定向消息不得同时以 @全体 广播')
  assert.equal(stored.kind === 'goal', false, '普通定向消息不能伪装成 goal 事件')

  // 唤醒后：r1 下一轮 prompt 必须包含该消息；r2 若被唤醒，其 prompt 不得包含
  await waitFor(async () => {
    const { team: tm } = await teamState(teamId)
    return probeFiles('r1').some(p => p.round >= 2) && tm && SETTLED.includes(tm.status)
  }, 20000, 'r1 第二轮完成')
  const r1Round2 = probeFiles('r1').filter(p => p.round >= 2)
  assert.ok(r1Round2.some(p => p.prompt.includes(text)), '定向消息必须进入 r1 下一轮 prompt（真实自定义 CLI 收到的 prompt 文本）')
  const r2Later = probeFiles('r2').filter(p => p.round >= 2)
  for (const p of r2Later) assert.equal(p.prompt.includes(text), false, '定向给 r1 的消息不得泄漏进 r2 的 prompt')

  // 广播仍然可用，但必须显式 to=all
  const allText = '广播：全体同步一次'
  const all = await req('POST', '/team-pulse/api/messages', { teamId, to: 'all', text: allText })
  assert.equal(all.status, 200, `显式广播失败：${all.text}`)
  await waitFor(async () => {
    const { team: tm } = await teamState(teamId)
    return probeFiles('r1').some(p => p.prompt.includes(allText)) && probeFiles('r2').some(p => p.prompt.includes(allText)) && tm && SETTLED.includes(tm.status)
  }, 20000, '全体收到广播')
  const { team: finalTeam } = await teamState(teamId)
  assert.equal((finalTeam.messages || []).find(m => m.text === allText)?.to, 'all')
})

test('建队后可编辑模型/思考强度：HTTP 校验、持久化、下一轮派活真实生效', async t => {
  // 清空上一测试留下的探针文件，避免同名角色 r1 的旧轮次文件污染本测试的断言。
  for (const f of fs.readdirSync(probeDir)) { if (/^r\d+-round.*\.json$|^codex-events\.jsonl$/.test(f)) { try { fs.rmSync(path.join(probeDir, f), { force: true }) } catch {} } }
  const created = await req('POST', '/team-pulse/api/teams', {
    goal: '可编辑模型/强度验收', workspace: projA,
    roles: [
      { title: '自定义成员', engine: 'custom', command: `node "${probeCli}" {prompt_file} {model}` },
      { title: 'Codex成员', engine: 'codex' },
    ],
  })
  assert.equal(created.status, 200, `创建团队失败：${created.text}`)
  const teamId = created.json.activeTeamId
  const roles = created.json.activeTeam.roles
  const customId = roles.find(r => r.engine === 'custom').id
  const codexRole = roles.find(r => r.engine === 'codex')
  assert.ok(codexRole, '应有 Codex 成员')
  assert.equal(codexRole.effort, 'low', '新建 Codex 成员必须默认 effort=low（不传 effort 时）')

  await waitFor(async () => { const { team } = await teamState(teamId); return team && SETTLED.includes(team.status) && !(team.roles || []).some(r => r.pid) }, 20000, '首轮结束')
  const events = () => fs.existsSync(path.join(probeDir, 'codex-events.jsonl'))
    ? fs.readFileSync(path.join(probeDir, 'codex-events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
  assert.ok(events().some(e => e.method === 'turn/start' && e.effort === 'low'), 'Codex 首轮 turn/start 必须真实带 effort=low')

  // 负例
  assert.equal((await req('POST', '/team-pulse/api/role', { teamId, roleId: customId, effort: 'turbo' })).status, 400, '非法 effort 必须 400')
  assert.equal((await req('POST', '/team-pulse/api/role', { teamId, roleId: 'r9', model: 'm' })).status, 400, '未知 roleId 必须 400')
  assert.equal((await req('POST', '/team-pulse/api/role', { teamId, roleId: customId, model: 'x'.repeat(121) })).status, 400, '超长模型名必须 400')
  assert.equal((await req('POST', '/team-pulse/api/role', { teamId: 'nope', roleId: customId, model: 'm' })).status, 400, '未知团队必须 400')

  // 正例：改自定义成员的 model
  const edited = await req('POST', '/team-pulse/api/role', { teamId, roleId: customId, model: 'model-new-1' })
  assert.equal(edited.status, 200, `编辑模型失败：${edited.text}`)
  assert.equal(edited.json.ok, true)
  const snapAfter = edited.json.activeTeam || edited.json.team || (await teamState(teamId)).team
  assert.equal(snapAfter.roles.find(r => r.id === customId).model, 'model-new-1', '响应快照必须立即反映新模型')
  // 改 Codex 成员的 model + effort
  const editedC = await req('POST', '/team-pulse/api/role', { teamId, roleId: codexRole.id, model: 'gpt-5.4-test', effort: 'high' })
  assert.equal(editedC.status, 200, `编辑 Codex 强度失败：${editedC.text}`)
  const { team: persistedView } = await teamState(teamId)
  assert.equal(persistedView.roles.find(r => r.id === codexRole.id).effort, 'high', '快照必须反映新 effort=high')
  assert.equal(persistedView.roles.find(r => r.id === codexRole.id).model, 'gpt-5.4-test', '快照必须反映新模型')

  // 持久化到 state.json（重启后仍在）
  const stateRaw = JSON.parse(fs.readFileSync(path.join(process.env.TEAM_PULSE_HOME, 'state.json'), 'utf8'))
  const diskTeam = stateRaw.teams.find(x => x.id === teamId)
  assert.equal(diskTeam.roles.find(r => r.id === codexRole.id).effort, 'high', 'effort 必须写入 state.json')
  assert.equal(diskTeam.roles.find(r => r.id === codexRole.id).model, 'gpt-5.4-test', 'model 必须写入 state.json')
  assert.equal(diskTeam.roles.find(r => r.id === customId).model, 'model-new-1', '自定义成员 model 必须写入 state.json')

  // 下一轮真实生效：resume 后自定义 CLI 收到的 {model} 参数变为新值；Codex 桩收到新 model 与 effort
  const beforeCount = events().length
  const resumed = await req('POST', '/team-pulse/api/resume', { teamId })
  assert.equal(resumed.status, 200, `resume 失败：${resumed.text}`)
  await waitFor(async () => {
    const { team } = await teamState(teamId)
    return probeFiles(customId).some(p => p.round >= 2 && p.model === 'model-new-1')
      && events().length > beforeCount && events().slice(beforeCount).some(e => e.method === 'turn/start' && e.effort === 'high')
      && team && SETTLED.includes(team.status) && !(team.roles || []).some(r => r.pid)
  }, 25000, '第二轮使用新 model/effort')
  const newEvents = events().slice(beforeCount)
  assert.ok(newEvents.some(e => (e.method === 'thread/start' || e.method === 'thread/resume') && e.model === 'gpt-5.4-test'), 'Codex 第二轮 thread 请求必须带新模型 gpt-5.4-test')
  assert.ok(newEvents.some(e => e.method === 'turn/start' && e.effort === 'high'), 'Codex 第二轮 turn/start 必须带新 effort=high')
  assert.equal(probeFiles(customId).filter(p => p.round >= 2).every(p => p.model === 'model-new-1'), true, '自定义成员第二轮 {model} 必须为新模型')

  // 模型/强度编辑不能重置团队、不能丢目标、不能把已结束团队偷偷重启
  const { team: afterEdit } = await teamState(teamId)
  assert.equal(afterEdit.goal, '可编辑模型/强度验收', '编辑模型不得改动目标')
})
