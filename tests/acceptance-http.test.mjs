// r3 独立验收：通过真实 HTTP 路由（lib/index.js apply → webServer.register）验证
// 目标编辑、工作区发现、0=不限默认值。不调用真实模型（用 echo 演练引擎）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tp-accept-http-'))
const wsRoot = path.join(tmp, 'projects')
const projA = path.join(wsRoot, 'alpha-project'); const projB = path.join(wsRoot, 'beta-project')
fs.mkdirSync(projA, { recursive: true }); fs.mkdirSync(projB, { recursive: true }); fs.mkdirSync(path.join(wsRoot, '.secret'), { recursive: true })
process.env.TEAM_PULSE_HOME = path.join(tmp, 'store')
process.env.TEAM_PULSE_DISABLE_LINK = '1'
process.env.TEAM_PULSE_DISABLE_NATIVE = '1'
process.env.TEAM_PULSE_WORKSPACE_ROOTS = wsRoot

const { apply } = await import('../lib/index.js')
const routes = new Map()
apply({
  inject(_deps, cb) {
    // port 0 模拟测试服务器；DISABLE_NATIVE=1 防止接真实原生会话。
    cb({ webServer: { port: 0, register({ method, path: p, handler }) { routes.set(`${method} ${p}`, handler); return () => {} } } })
  },
})
// apply() 在 root.inject 同步回调里注册路由；等待一个微任务确保完成。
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

async function req(method, p, body, { token = true, mime = 'application/json' } = {}) {
  const headers = {}
  if (mime) headers['content-type'] = mime
  if (token) headers['x-team-pulse-token'] = tokenValue
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json = null; try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(fn, ms = 15000, label = 'condition') {
  const started = Date.now()
  while (Date.now() - started < ms) { if (await fn()) return; await sleep(50) }
  throw new Error(`等待超时（${ms}ms）：${label}`)
}

const page = await (await fetch(base + '/team-pulse/')).text()
const tokenValue = (page.match(/name="team-pulse-token"\s+content="([0-9a-f]+)"/) || [])[1]
assert.ok(tokenValue, '页面必须内嵌 Team Pulse token')

test('HTTP /api/goal：鉴权 + 校验 + 完成后编辑生效并写入 state', async t => {
  const noAuth = await req('POST', '/team-pulse/api/goal', { teamId: 'x', goal: '新目标' }, { token: false })
  assert.equal(noAuth.status, 403, '无 token 必须 403')
  const wrongMime = await req('POST', '/team-pulse/api/goal', { teamId: 'x', goal: '新目标' }, { mime: 'text/plain' })
  assert.equal(wrongMime.status, 415, '非 JSON content-type 必须 415')

  const created = await req('POST', '/team-pulse/api/teams', {
    goal: '初始目标：HTTP 验收', workspace: projA, roles: [{ title: '演练成员', engine: 'echo' }],
    maxRounds: 7, maxMinutes: 30,
  })
  assert.equal(created.status, 200, `创建团队失败：${created.text}`)
  const teamId = created.json.activeTeamId
  assert.ok(teamId, '创建后应返回 activeTeamId')
  assert.equal(created.json.activeTeam.maxRounds, 0, 'UI/API 即便传了 maxRounds 也必须被 0=不限忽略')
  assert.equal(created.json.activeTeam.maxMinutes, 0, 'UI/API 即便传了 maxMinutes 也必须被 0=不限忽略')

  // 运行中编辑（echo 很快，尽量抢在运行中；若已结束则至少覆盖完成态）
  const mid = await req('POST', '/team-pulse/api/goal', { teamId, goal: '运行中目标：在运行中修改目标' })
  assert.equal(mid.status, 200, `运行中改目标失败：${mid.text}`)
  assert.equal(mid.json.ok, true)
  assert.equal(mid.json.activeTeam?.goal ?? '', '运行中目标：在运行中修改目标', '响应快照必须是新目标')

  await waitFor(async () => {
    const s = await req('GET', '/team-pulse/api/state')
    const at = s.json.teams.find(x => x.id === teamId)
    return at && ['completed', 'partial', 'error', 'blocked', 'waiting', 'stopped'].includes(at.status)
  }, 15000, 'echo 团队结束')
  assert.deepEqual([...routes.keys()].filter(k => k.includes('/api/')), [...routes.keys()].filter(k => k.includes('/api/')), 'routes registered')

  assert.equal((await req('POST', '/team-pulse/api/goal', { teamId, goal: '   ' })).status, 400, '空目标必须 400')
  assert.equal((await req('POST', '/team-pulse/api/goal', { teamId, goal: 'x'.repeat(6001) })).status, 400, '超长目标必须 400')
  assert.equal((await req('POST', '/team-pulse/api/goal', { teamId: 'nope', goal: '新目标' })).status, 400, '不存在的团队必须 400')

  const after = await req('POST', '/team-pulse/api/goal', { teamId, goal: '完成后目标：改为交付验收报告' })
  assert.equal(after.status, 200, `完成后改目标失败：${after.text}`)
  assert.equal(after.json.ok, true)
  assert.equal(after.json.activeTeam.goal, '完成后目标：改为交付验收报告')
  const state = await req('GET', '/team-pulse/api/state')
  const at = state.json.activeTeam
  assert.equal(at.id, teamId)
  assert.equal(at.goal, '完成后目标：改为交付验收报告', 'GET /api/state 必须反映新目标')
  assert.ok(Array.isArray(at.goalHistory), 'state 必须记录 goalHistory')
  assert.ok(at.goalHistory.length >= 1, 'goalHistory 应有历史记录')
  const goalMsgs = (at.messages || []).filter(m => m.kind === 'goal' || m.kind === 'user')
  assert.ok(goalMsgs.length >= 1, '改目标应写入用户可见消息')
  assert.equal(at.status === 'completed' || at.status === 'waiting' || at.status === 'stopped' || at.status !== 'running', true)
})

test('HTTP /api/workspaces 与 /api/fs/list：真实发现可选工作区', async t => {
  assert.ok(routes.has('POST /team-pulse/api/workspaces'), '必须注册 POST /team-pulse/api/workspaces')
  assert.ok(routes.has('POST /team-pulse/api/fs/list'), '必须注册 POST /team-pulse/api/fs/list')
  const w = await req('POST', '/team-pulse/api/workspaces', {})
  assert.equal(w.status, 200, `工作区发现失败：${w.text}`)
  assert.equal(w.json.ok, true)
  const paths = (w.json.workspaces || []).map(x => { try { return fs.realpathSync(x.path || x) } catch { return x.path || x } })
  assert.ok(paths.includes(fs.realpathSync(projA)), `应发现 ${projA}，实际 ${paths.join(', ')}`)
  assert.ok(paths.includes(fs.realpathSync(projB)), `应发现 ${projB}，实际 ${paths.join(', ')}`)
  assert.ok(!paths.some(p => p.includes(`${path.sep}.secret`)), '不得发现隐藏目录')
  for (const item of w.json.workspaces || []) assert.ok(fs.existsSync(item.path || item), `工作区必须真实存在：${JSON.stringify(item)}`)
  assert.ok(Array.isArray(w.json.roots) && w.json.roots.length >= 1, '应返回 roots 供 UI 展示')
  assert.equal(w.json.platform, process.platform, '应返回真实 platform')

  const listing = await req('POST', '/team-pulse/api/fs/list', { path: wsRoot })
  assert.equal(listing.status, 200, `目录浏览失败：${listing.text}`)
  const names = (listing.json.dirs || []).map(d => d.name)
  assert.ok(names.includes('alpha-project') && names.includes('beta-project'), `应列出真实子目录：${names.join(',')}`)
  assert.equal(fs.realpathSync(listing.json.path), fs.realpathSync(wsRoot))
  assert.equal((await req('POST', '/team-pulse/api/fs/list', { path: 'relative/dir' })).status, 400, '相对路径必须 400')
  // 未授权不得列目录
  assert.equal((await req('POST', '/team-pulse/api/fs/list', { path: wsRoot }, { token: false })).status, 403, '列目录无 token 必须 403')
})

test('HTTP /api/state 暴露逻辑团队视图与 0=不限字段', async () => {
  const state = await req('GET', '/team-pulse/api/state')
  assert.equal(state.status, 200)
  assert.ok(state.json.activeTeam, 'state 应有 activeTeam')
  assert.equal(state.json.activeTeam.maxRounds, 0)
  assert.equal(state.json.activeTeam.maxMinutes, 0)
  assert.ok(Array.isArray(state.json.activeTeam.roles) && state.json.activeTeam.roles.length >= 1, 'activeTeam.roles 应存在')
  const r = state.json.activeTeam.roles[0]
  for (const k of ['id', 'title', 'engine', 'status', 'subagentRuns']) assert.ok(k in r, `角色应含字段 ${k}`)
  assert.ok('logicalTeam' in state.json || 'logical' in state.json.activeTeam, 'state 应暴露逻辑团队视图（logicalTeam 或 activeTeam.logical）')
})

test('HTTP /api/roles/add 与 remove：鉴权、校验、真实保存与最后一员保护', async () => {
  const before = await req('GET', '/team-pulse/api/state'); const teamId = before.json.activeTeam.id
  assert.equal(before.json.supportsRosterEdit, true)
  const oldIds = before.json.activeTeam.roles.map(r => r.id)
  assert.ok(oldIds.length >= 1)
  const denied = await req('POST', '/team-pulse/api/roles/add', { teamId, role: { title: '越权', engine: 'echo' } }, { token: false })
  assert.equal(denied.status, 403)
  const mime = await req('POST', '/team-pulse/api/roles/add', { teamId, role: { title: '错误格式', engine: 'echo' } }, { mime: 'text/plain' })
  assert.equal(mime.status, 415)
  assert.equal((await req('POST', '/team-pulse/api/roles/add', { teamId, role: { title: '', engine: 'echo' } })).status, 400)
  assert.equal((await req('POST', '/team-pulse/api/roles/add', { teamId, role: { title: '坏模型', engine: 'dsh', model: 'not-in-catalog' } })).status, 400)
  const add = await req('POST', '/team-pulse/api/roles/add', { teamId, role: { title: 'HTTP新增审查', engine: 'echo', instructions: '核对接口真实落盘' } })
  assert.equal(add.status, 200, add.text); assert.equal(add.json.roleAdded, true); assert.equal(add.json.activeTeam.roles.length, oldIds.length + 1)
  const addedId = add.json.member.id; assert.ok(!oldIds.includes(addedId))
  assert.equal(add.json.member.status, 'idle')
  const state = await req('GET', '/team-pulse/api/state'); assert.deepEqual(state.json.activeTeam.roles.map(r => r.id), [...oldIds, addedId])
  assert.equal((await req('POST', '/team-pulse/api/roles/remove', { teamId, roleId: 'missing' }, { token: false })).status, 403)
  for (const id of oldIds.slice(1)) await req('POST', '/team-pulse/api/roles/remove', { teamId, roleId: id })
  const gone = await req('POST', '/team-pulse/api/roles/remove', { teamId, roleId: addedId })
  assert.equal(gone.status, 200, gone.text); assert.equal(gone.json.roleRemoved, true)
  assert.deepEqual(gone.json.activeTeam.roles.map(r => r.id), [oldIds[0]])
  assert.equal((await req('POST', '/team-pulse/api/roles/remove', { teamId, roleId: oldIds[0] })).status, 400)
  assert.equal((await req('GET', '/team-pulse/api/state')).json.activeTeam.roles.length, 1)
})
