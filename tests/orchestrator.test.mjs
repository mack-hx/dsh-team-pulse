import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Writable, Readable } from 'node:stream'
import vm from 'node:vm'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'team-pulse-test-'))
process.env.TEAM_PULSE_HOME = path.join(tmp, 'store')
const { TeamPulse, tokenize, MAILBOX, applyDshRecord } = await import('../lib/orchestrator.js')
const { LinkNode, normalizeAddress } = await import('../lib/link.js')
const { extractNativeReport, nativeIdle } = await import('../lib/native-dsh.js')

async function waitFor(fn, ms = 12000) {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (await fn()) return
    await new Promise(r => setTimeout(r, 30))
  }
  throw new Error('timed out waiting for team state')
}
const finished = team => ['completed', 'partial', 'error', 'blocked', 'waiting', 'max_rounds', 'timeout', 'stopped'].includes(team.status)

test('command tokenizer groups quotes without invoking a shell', () => {
  assert.deepEqual(tokenize(`"/path with spaces/bin" --model 'a b' {prompt_file}`), ['/path with spaces/bin', '--model', 'a b', '{prompt_file}'])
  assert.throws(() => tokenize('broken "quote'))
})

test('dsh-headless NDJSON: committed text blocks stream, final text is authoritative, activity is not output', () => {
  const state = { blocks: [], final: '' }
  assert.deepEqual(applyDshRecord(state, { type: 'session', sessionId: 's' }), { kind: 'activity', phase: undefined })
  assert.equal(applyDshRecord(state, { type: 'status', phase: 'turn_start' }).kind, 'activity')
  assert.equal(applyDshRecord(state, { type: 'text', text: '第一段' }).text, '第一段')
  assert.equal(applyDshRecord(state, { type: 'tool_call', name: 'read' }).kind, 'activity')
  assert.equal(applyDshRecord(state, { type: 'text', text: '第二段\nTEAM_STATUS: DONE' }).text, '第一段\n第二段\nTEAM_STATUS: DONE')
  assert.equal(applyDshRecord(state, { type: 'final', text: '第一段\n第二段\nTEAM_STATUS: DONE', reason: { kind: 'completed' } }).kind, 'final')
  assert.equal(state.final, '第一段\n第二段\nTEAM_STATUS: DONE')
  assert.match(applyDshRecord(state, { type: 'error', message: 'boom' }).text, /boom/)
})

test('hand-written native client registers a real sidebar tab and opens it through the service', () => {
  const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let definition
  const saved = {}
  saved['dsh-team-pulse:native-opened:v0.6.6-resume'] = '1'
  const sandbox = {
    window: {
      __ModuleLoader__: { load(value) { definition = value } },
      localStorage: { getItem: k => saved[k] ?? null, setItem(k, v) { saved[k] = v } },
      setTimeout(fn) { fn(); return 1 }, clearTimeout() {},
    },
    console,
  }
  vm.runInNewContext(code, sandbox)
  assert.equal(definition.id, 'dsh-team-pulse')
  const react = { createElement: (type, props) => ({ type, props }) }
  const exp = definition.factory(name => { assert.equal(name, 'react'); return react })
  assert.deepEqual(Array.from(exp.inject), ['slots'])
  const events = []
  let activeTab = { id: 'tab-task', kind: 'task-management' }
  let tabIsOpen = false
  const ctx = {
    inject(names, fn) {
      if (names[0] === 'sidebarRightTabs') fn({
        sidebarRightTabs: { register(d) { events.push(['tab', d.id, d.kind]); return () => events.push(['tab-off']) } },
        slots: {
          inject(name, render) { events.push(['slot', name]); return render() },
          register(meta, Component) { events.push(['body', meta.key, Component().props.src]); return () => events.push(['body-off']) },
        },
        effect(fn) { fn() },
      })
      if (names[0] === 'sidebarRight') fn({ sidebarRight: {
        openTab(kind) { events.push(['open', kind]); tabIsOpen = true },
        mounted: { getSnapshot: () => 'session-1' },
        tabsIn: () => tabIsOpen ? [{ id: 'tab-team', kind: 'dsh-team-pulse' }] : [],
        focus(id) { events.push(['focus', id]); activeTab = { id: 'tab-team', kind: 'dsh-team-pulse' } },
        active: () => activeTab,
      }, effect(fn) { fn() } })
    },
  }
  exp.apply(ctx)
  assert.deepEqual(events.find(x => x[0] === 'tab'), ['tab', 'dsh-team-pulse', 'dsh-team-pulse'])
  assert.equal(events.find(x => x[0] === 'body')[1], 'dsh-team-pulse')
  assert.match(events.find(x => x[0] === 'body')[2], /^\/team-pulse\/\?v=0\.6\.8$/)
  assert.deepEqual(events.find(x => x[0] === 'open'), ['open', 'dsh-team-pulse'])
  assert.ok(events.some(x => x[0] === 'focus' && x[1] === 'tab-team'), '团队标签必须由原生侧栏激活，不能只在后台追加')
  assert.equal(saved['dsh-team-pulse:native-opened:v0.6.6-resume'], '1')
})

test('native client keeps retrying without recording completion until the team tab is actually focused', () => {
  const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let definition
  const saved = {}, timers = new Map(), listeners = new Map()
  let nextTimer = 0, allowFocus = false
  let activeTab = { id: 'tab-task', kind: 'task-management' }
  const tabs = []
  const sandbox = {
    window: {
      __ModuleLoader__: { load(value) { definition = value } },
      localStorage: { getItem: k => saved[k] ?? null, setItem(k, v) { saved[k] = v } },
      setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id },
      clearTimeout(id) { timers.delete(id) },
      addEventListener(name, fn) { listeners.set(name, fn) },
      removeEventListener(name) { listeners.delete(name) },
    },
    console,
  }
  const flushTimers = () => {
    while (timers.size) {
      const [id, task] = timers.entries().next().value
      timers.delete(id)
      task.fn()
    }
  }
  vm.runInNewContext(code, sandbox)
  const exp = definition.factory(() => ({ createElement: (type, props) => ({ type, props }) }))
  const disposers = []
  const right = {
    openTab(kind) { tabs.push({ id: 'tab-team', kind }) },
    mounted: { getSnapshot: () => 'session-1' },
    tabsIn: () => tabs,
    focus() { if (allowFocus) activeTab = { id: 'tab-team', kind: 'dsh-team-pulse' } },
    active: () => activeTab,
  }
  exp.apply({ inject(names, fn) {
    if (names[0] === 'sidebarRightTabs') fn({
      sidebarRightTabs: { register() { return () => {} } }, slots: { inject(n, render) { return render() }, register() { return () => {} } }, effect(fn) { disposers.push(fn()) },
    })
    if (names[0] === 'sidebarRight') fn({ sidebarRight: right, effect(fn) { disposers.push(fn()) } })
  } })
  flushTimers()
  assert.equal(tabs.length, 1, 'the team tab is opened once')
  assert.equal(activeTab.kind, 'task-management', 'a background window may not accept focus yet')
  assert.equal(saved['dsh-team-pulse:native-opened:v0.6.6-resume'], undefined, 'do not record success before team is active')
  allowFocus = true
  listeners.get('focus')()
  flushTimers()
  assert.equal(activeTab.kind, 'dsh-team-pulse')
  assert.equal(saved['dsh-team-pulse:native-opened:v0.6.6-resume'], '1')
  assert.equal(tabs.length, 1, 'retrying focus must not create duplicate tabs')
  listeners.get('blur')()
  activeTab = { id: 'tab-task', kind: 'task-management' }
  listeners.get('focus')()
  flushTimers()
  assert.equal(activeTab.kind, 'dsh-team-pulse', 'returning to DSH restores the Team page that was active when the user left')
  activeTab = { id: 'tab-task', kind: 'task-management' }
  listeners.get('blur')()
  listeners.get('focus')()
  flushTimers()
  assert.equal(activeTab.kind, 'task-management', 'leaving after the user deliberately chose another page must not fight that choice')
  for (const off of disposers.reverse()) if (typeof off === 'function') off()
  assert.equal(listeners.has('focus'), false, 'dispose removes the window focus listener')
})

test('generic goal + positions: parallel start, direct mailbox, next-round delivery, native completion', async t => {
  const workspace = path.join(tmp, 'workspace-one')
  fs.mkdirSync(workspace)
  const team = new TeamPulse()
  t.after(() => team.stop(team.active()?.id))
  const initial = team.createTeam({
    title: '两成员信箱闭环',
    goal: '做出一个可验证的小工具（测试场景）',
    workspace,
    maxRounds: 4,
    roles: [
      { title: '基座工程', instructions: '负责基座与向检查同事交接', engine: 'custom', command: `"${process.execPath}" "${path.join(HERE, 'fake-agent.mjs')}" {prompt_file}` },
      { title: '质量检查', instructions: '负责找出缺项并验证修复', engine: 'custom', command: `"${process.execPath}" "${path.join(HERE, 'fake-agent.mjs')}" {prompt_file}` },
    ],
  })
  const id = initial.activeTeamId
  const live = team.team(id)
  assert.equal('command' in initial.activeTeam.roles[0], false, 'launch commands and PIDs never enter public snapshots')
  assert.equal(team.appendMessage(live, { from: 'r1', to: 'r2', text: '伪造的同事消息' }), false, 'unsigned mailbox writes are rejected')
  assert.deepEqual(live.roles.map(r => [r.id, r.title, r.engine]), [['r1', '基座工程', 'custom'], ['r2', '质量检查', 'custom']])
  assert.equal(live.roles.some(r => ['modeler', 'whale', '一梦千工'].includes(r.id) || r.title.includes('鲸')), false)
  await waitFor(() => finished(team.team(id)))
  const done = team.team(id)
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.round, 3)
  assert.equal(done.messages.length, 3)
  const pairOrder = done.messages.slice(0, 2).map(m => [m.from, m.to]).sort((a, b) => a[0].localeCompare(b[0]))
  assert.deepEqual(pairOrder, [['r1', 'r2'], ['r2', 'r1']], 'parallel members may enqueue their direct messages in either order')
  assert.deepEqual(done.messages.slice(2).map(m => [m.from, m.to]), [['r1', 'all']], 'the broadcast stays the final mailbox entry')
  const handoff = done.messages.find(m => m.from === 'r1' && m.to === 'r2')
  const reply = done.messages.find(m => m.from === 'r2' && m.to === 'r1')
  assert.match(handoff.text, /检查清单/)
  assert.ok(handoff.delivered.includes('r2'))
  assert.ok(reply.delivered.includes('r1'))
  assert.ok(done.messages[2].delivered.includes('r2'))
  assert.match(done.roles[1].lastOutput, /全部通过/)
  assert.equal(done.roles.some(r => r._prompt), false, 'prompt must not leak into public state')
  // Persisted, complete team reloads without any replay.
  const reloaded = new TeamPulse()
  assert.equal(reloaded.team(id).status, 'completed')
  assert.equal(reloaded.team(id).round, 3)
})

test('echo mode is explicitly model-free and completes without network or credentials', async () => {
  const workspace = path.join(tmp, 'workspace-echo'); fs.mkdirSync(workspace)
  const team = new TeamPulse({ home: path.join(tmp, 'echo-store') })
  const s = team.createTeam({ goal: '验证流程，不执行真实任务', workspace, roles: [{ title: '任何职位甲', engine: 'echo' }, { title: '任何职位乙', engine: 'echo' }], maxRounds: 1 })
  const id = s.activeTeamId
  await waitFor(() => finished(team.team(id)))
  assert.equal(team.team(id).status, 'completed')
  assert.equal(team.team(id).round, 1)
  assert.match(team.team(id).roles[0].lastOutput, /未产生真实工作成果/)
})

test('idempotent launch, explicit user wake-up, explicit resume, and safe workspace checks', async t => {
  const workspace = path.join(tmp, 'workspace-resume'); fs.mkdirSync(workspace)
  const team = new TeamPulse({ home: path.join(tmp, 'resume-store') })
  t.after(() => team.stop(team.active()?.id))
  const input = { goal: '只测试显式唤醒与恢复，不调用模型', workspace, requestId: 'retry-safe-0001', maxRounds: 1, roles: [{ title: '测试成员', engine: 'echo' }] }
  assert.throws(() => team.createTeam({ ...input, requestId: 'retry-safe-0003', workspace: os.homedir() }), /不要直接在主目录/)
  const first = team.createTeam(input)
  const id = first.activeTeamId
  const retry = team.createTeam(input)
  assert.equal(retry.activeTeamId, id, 'same idempotency key must return the existing team')
  assert.equal(team.state.teams.length, 1)
  assert.throws(() => team.createTeam({ ...input, requestId: 'retry-safe-0002' }), /已有团队正在运行/)
  await waitFor(() => finished(team.team(id)) && team.runs.size === 0 && team.pendingRuns.size === 0)
  assert.equal(team.team(id).round, 1)
  team.sendUserMessage(id, '用户新的验收要求')
  await waitFor(() => team.team(id).round === 2 && finished(team.team(id)) && team.runs.size === 0)
  assert.match(team.team(id).roles[0].lastOutput, /未产生真实工作成果/)
  assert.equal(team.team(id).maxRounds, 0, 'explicit message woke the completed team without a round quota')
  team.resume(id)
  await waitFor(() => team.team(id).round === 3 && finished(team.team(id)) && team.runs.size === 0)
  assert.equal(team.team(id).status, 'completed')
  assert.equal(team.team(id).maxRounds, 0, 'explicit resume woke DONE roles without a round quota')
  assert.equal(team.state.teams.length, 1)
})

test('stop aborts live run and no further rounds start', async t => {
  const workspace = path.join(tmp, 'workspace-stop'); fs.mkdirSync(workspace)
  const team = new TeamPulse({ home: path.join(tmp, 'stop-store') })
  const s = team.createTeam({ goal: '可中断测试', workspace, roles: [{ title: '慢成员', engine: 'echo' }], maxRounds: 3 })
  const id = s.activeTeamId
  await new Promise(r => setTimeout(r, 100))
  team.stop(id)
  await waitFor(() => finished(team.team(id)))
  assert.equal(team.team(id).status, 'stopped')
  assert.ok(team.team(id).round <= 1)
})

test('validation rejects missing goal, duplicate jobs, unknown workspace, and custom command without executable', async () => {
  const workspace = path.join(tmp, 'workspace-validate'); fs.mkdirSync(workspace)
  const team = new TeamPulse({ home: path.join(tmp, 'validate-store') })
  assert.throws(() => team.createTeam({ goal: ' ', workspace, roles: [{ title: 'A' }] }), /目标/)
  assert.throws(() => team.createTeam({ goal: 'x', workspace, roles: [{ title: 'A' }, { title: ' a ' }] }), /重复/)
  assert.throws(() => team.createTeam({ goal: 'x', workspace: '/not/here/never', roles: [{ title: 'A' }] }), /工作目录不存在/)
  assert.throws(() => team.createTeam({ goal: 'x', workspace, roles: [{ title: 'A', engine: 'custom' }] }), /启动命令/)
})

test('HTTP bridge registers generic endpoints, serves widget, and validates writes', async t => {
  process.env.TEAM_PULSE_HOME = path.join(tmp, 'http-store')
  process.env.TEAM_PULSE_DISABLE_LINK = '1'
  t.after(() => { delete process.env.TEAM_PULSE_DISABLE_LINK })
  const mod = await import('../lib/index.js?test=' + Date.now())
  const routes = {}; const injections = []; const cleanups = []; let tapped = false
  const clientManifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(clientManifest.exports['./client'], './lib/client.js')
  assert.deepEqual(clientManifest.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-sidebar-right', '@deepseek-ai/dsh-client-ui-slots'])
  const root = {
    on(name, fn) { if (name === 'webserver/index-inject') fn(injections) },
    inject(_names, fn) {
      fn({
        webServer: {
          register(r) { routes[`${r.method} ${r.path}`] = r; return () => { delete routes[`${r.method} ${r.path}`] } },
          tapIndex() { tapped = true; return () => {} },
        },
        effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose) },
      })
    },
  }
  mod.apply(root)
  assert.equal(injections.length, 0, 'must not inject a floating legacy widget')
  assert.equal(tapped, false, 'native sidebar owns mounting and layout')
  assert.equal(Object.keys(routes).length, 25)
  assert.ok(routes['POST /team-pulse/api/teams/delete'])
  assert.ok(routes['GET /team-pulse/api/state'])
  assert.ok(routes['POST /team-pulse/api/teams'])
  const call = async (method, pathname, body, headers = {}) => {
    const handler = routes[`${method} /team-pulse/${pathname}`]; assert.ok(handler, pathname)
    let status = 200; let data = ''
    const res = new Writable({ write(chunk, _enc, cb) { data += chunk.toString(); cb() } })
    res.writeHead = s => { status = s }; res.end = chunk => { if (chunk) data += chunk.toString(); res.emit('done') }
    const done = new Promise(r => res.once('done', r))
    assert.equal(handler.kind, 'exact'); assert.equal(handler.auth, 'anonymous')
    const raw = method === 'POST' ? JSON.stringify(body || {}) : ''
    const req = method === 'POST' ? Readable.from([Buffer.from(raw)]) : {}
    if (method === 'POST') req.headers = { host: '127.0.0.1:60266', origin: 'http://127.0.0.1:60266', 'content-type': 'application/json', 'x-team-pulse-token': token, ...headers }
    await handler.handler(req, res); await done
    return { status, data: data.length && (/^[{[]/.test(data) || data === '[]') ? JSON.parse(data) : data }
  }
  const page = await call('GET', ''); assert.equal(page.status, 200); assert.match(page.data, /team-pulse-token/)
  const token = /<meta name="team-pulse-token" content="([a-f0-9]+)">/.exec(page.data)?.[1]; assert.match(token || '', /^[a-f0-9]{48}$/)
  const js = await call('GET', 'widget.js'); assert.equal(js.status, 200); assert.match(js.data, /多智能体协作台/); assert.doesNotMatch(js.data, /ensureDock|MutationObserver/)
  const css = await call('GET', 'widget.css'); assert.equal(css.status, 200); assert.match(css.data, /#team-pulse-root/)
  const state = await call('GET', 'api/state'); assert.equal(state.status, 200); assert.equal(state.data.activeTeam, null); assert.ok(state.data.engines.some(e => e.id === 'claude'))
  const noToken = await call('POST', 'api/teams', { goal: '' }, { 'x-team-pulse-token': '' }); assert.equal(noToken.status, 403); assert.match(noToken.data.error, /未授权/)
  const badOrigin = await call('POST', 'api/teams', { goal: '' }, { origin: 'https://evil.example' }); assert.equal(badOrigin.status, 403); assert.match(badOrigin.data.error, /Origin/)
  const wrongType = await call('POST', 'api/teams', { goal: '' }, { 'content-type': 'text/plain' }); assert.equal(wrongType.status, 415)
  const empty = await call('POST', 'api/teams', { goal: '' }); assert.equal(empty.status, 400); assert.match(empty.data.error, /目标/)
  const missing = await call('GET', 'does-not-exist').catch(e => e); assert.ok(missing instanceof Error)
  assert.equal(state.data.link, null, 'listener can be disabled independently of the HTTP bridge')
  const noLink = await call('POST', 'api/link/credentials', {}); assert.equal(noLink.status, 400); assert.match(noLink.data.error, /跨机连接尚未初始化/)
  assert.equal(Object.keys(routes).length, 25, 'routes stay registered until the plugin is actually disposed')
  for (const dispose of cleanups) dispose()
  assert.equal(Object.keys(routes).length, 0)
})

test('engine catalogue exposes model choices while custom and echo remain free-form or model-free', async () => {
  const mod = await import('../lib/orchestrator.js')
  const byId = Object.fromEntries(mod.ENGINES.map(e => [e.id, e]))
  assert.deepEqual(byId.dsh.models.map(x => x.value), ['', 'deepseek-v4.1-flash-1214', 'qwen4-max', 'deepseek-v4-pro', 'deepseek-v4-flash', 'glm-5.3'])
  assert.equal(byId.dsh.models.find(x => x.value === 'deepseek-v4.1-flash-1214').provider, 'aly-mgc')
  assert.ok(byId.codex.models.some(x => x.value === 'gpt-6.3-astra'))
  assert.deepEqual(byId.claude.models.map(x => x.value), ['', 'sonnet', 'opus', 'haiku'])
  assert.equal(byId.custom.models, undefined)
  assert.equal(byId.echo.models, undefined)
  assert.equal(normalizeAddress('192.168.1.23:18821'), 'http://192.168.1.23:18821')
  assert.equal(normalizeAddress('http://192.168.1.23:18821'), 'http://192.168.1.23:18821')
  assert.throws(() => normalizeAddress('http://user:pass@192.168.1.23:18821'), /账号|密码/)
  assert.throws(() => normalizeAddress('http://192.168.1.23:18821/other'), /只填地址和端口/)
})

test('two computers pair with an IP, port and shared key; status is reciprocal and keys stay private', async t => {
  const makeManager = title => ({
    state: { teams: [{}] },
    active: () => ({ id: 't1', title, status: 'running', round: 2, maxRounds: 5, roles: [{ id: 'r1', title: '设计', engine: 'claude', status: 'running' }] }),
  })
  const a = new LinkNode({ manager: makeManager('甲的团队'), home: path.join(tmp, 'link-a'), port: 0 })
  const b = new LinkNode({ manager: makeManager('乙的团队'), home: path.join(tmp, 'link-b'), port: 0 })
  const c = new LinkNode({ manager: makeManager('丙的团队'), home: path.join(tmp, 'link-c'), port: 0 })
  a.primary = () => '127.0.0.1'; b.primary = () => '127.0.0.1'; c.primary = () => '127.0.0.1'
  t.after(async () => { await Promise.allSettled([a.stop(), b.stop(), c.stop()]) })
  await a.start(); await b.start(); await c.start()
  const invite = a.credentials()
  assert.ok(invite.key.length >= 24)
  assert.ok(invite.endpoints.includes(`127.0.0.1:${a.port}`))
  assert.equal('key' in a.publicSnapshot(), false)
  assert.equal(JSON.stringify(a.publicSnapshot()).includes(invite.key), false)
  await assert.rejects(() => c.connect(`127.0.0.1:${a.port}`, 'wrong-key-that-is-long-enough'), /密钥不正确/)
  assert.equal(c.publicSnapshot().peers.length, 0, 'a failed login does not create a peer')
  const joined = await b.connect(`127.0.0.1:${a.port}`, invite.key)
  assert.equal(joined.peers.length, 1)
  assert.equal(joined.peers[0].online, true)
  assert.equal(joined.peers[0].address, `127.0.0.1:${a.port}`)
  assert.equal(joined.peers[0].remote.activeTeam.title, '甲的团队')
  assert.equal(JSON.stringify(joined).includes(invite.key), false, 'credentials never leave through the UI snapshot')
  await a.refreshPeers()
  const reciprocal = a.publicSnapshot().peers[0]
  assert.equal(reciprocal.online, true, 'handshake registers the other computer automatically')
  assert.equal(reciprocal.remote.activeTeam.roles[0].title, '设计')
  a.rotateKey()
  await b.refreshPeers()
  assert.equal(b.publicSnapshot().peers[0].online, false, 'rotating the key invalidates old logins')
  assert.equal(b.publicSnapshot().peers[0].remote, null)
  b.remove(a.cfg.nodeId)
  assert.equal(b.publicSnapshot().peers.length, 0)
  assert.equal(a.publicSnapshot().peers.length, 1, 'removal is local; the other computer is not silently altered')
})

test('a paired computer receives a real role over the LAN, runs it locally and returns its report to the shared team', async t => {
  const homeA = path.join(tmp, 'dist-a'), homeB = path.join(tmp, 'dist-b')
  const workspaceA = path.join(tmp, 'dist-work-a'), workspaceB = path.join(tmp, 'dist-work-b')
  await fsp.mkdir(workspaceA, { recursive: true }); await fsp.mkdir(workspaceB, { recursive: true })
  const a = new TeamPulse({ home: homeA }), b = new TeamPulse({ home: homeB })
  const la = new LinkNode({ manager: a, home: homeA, port: 0 }), lb = new LinkNode({ manager: b, home: homeB, port: 0 })
  la.primary = () => '127.0.0.1'; lb.primary = () => '127.0.0.1'
  t.after(async () => { await Promise.allSettled([la.stop(), lb.stop()]) })
  await la.start(); await lb.start()
  a.setRemoteRunner((payload, opts) => la.remoteWork(payload, opts))
  await la.connect(`127.0.0.1:${lb.port}`, lb.credentials().key)
  const peer = a.snapshot().link?.peers || la.publicSnapshot().peers[0]
  assert.equal(peer.online, true)
  const s = a.createTeam({
    title: '跨机协作测试', goal: '验证两机可以各自运行同一团队的不同职位。', workspace: workspaceA,
    maxRounds: 2, maxMinutes: 1, roles: [
      { title: '本机演练者', engine: 'echo' },
      { title: '远程演练者', engine: 'echo', peerId: lb.cfg.nodeId, remoteWorkspace: workspaceB },
    ],
  })
  const id = s.activeTeamId
  await waitFor(() => finished(a.team(id)), 15000)
  const team = a.team(id)
  assert.equal(team.status, 'completed')
  assert.equal(team.roles[0].status, 'done')
  assert.equal(team.roles[1].status, 'done')
  assert.match(team.roles[1].lastOutput, /演练完成/)
  assert.ok(team.messages.some(m => m.kind === 'report' && m.from === 'r2'))
  assert.equal(b.state.teams.length, 1, 'the receiving computer records and shows the dispatched real run')
  assert.equal(b.state.teams[0].roles[0].title, '远程演练者')
  const acceptedKey = lb.credentials().key
  const response = await fetch(`http://127.0.0.1:${lb.port}/link/v1/work`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-team-pulse-link-key': acceptedKey },
    body: JSON.stringify({ plugin: 'dsh-team-pulse', requestId: 'missing-goal-test', role: { title: '测试', engine: 'echo' }, workspace: workspaceB }),
  })
  assert.equal(response.status, 422, 'a paired caller still gets normal workspace/goal validation')
})

test('native DSH report extraction uses only text after the prior cursor and never reasoning/tool blocks', () => {
  const records = [
    { type: 'event', event: { type: 'assistant/message', seq: 68, data: { message: { content: [{ type: 'text', text: 'OLD ANSWER' }] } } } },
    { type: 'event', event: { type: 'assistant/message', seq: 75, data: { message: { content: [{ type: 'reasoning', text: 'PRIVATE THOUGHT' }, { type: 'tool_use', name: 'bash' }] } } } },
    { type: 'event', event: { type: 'tool/result', seq: 76, data: { text: 'tool output' } } },
    { type: 'event', event: { type: 'assistant/message', seq: 77, data: { message: { content: [{ type: 'reasoning', text: 'more planning' }, { type: 'text', text: 'FILE_OK\nTEAM_STATUS: DONE' }] } } } },
    { type: 'event', event: { type: 'turn/end', seq: 78 } },
  ]
  assert.equal(extractNativeReport(records, 70), 'FILE_OK\nTEAM_STATUS: DONE')
  assert.equal(extractNativeReport(records, 77), '')
  assert.equal(nativeIdle({ running: false, queue: [], pendingInput: [] }), true)
  assert.equal(nativeIdle({ running: true, queue: [], pendingInput: [] }), false)
  assert.equal(nativeIdle({ running: false, queue: [{}], pendingInput: [] }), false)
})
