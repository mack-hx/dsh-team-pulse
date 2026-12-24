// Static / source-level acceptance checks for the six Team Pulse fixes.
// These tests assert the TARGET contract, not the legacy 0.6.0 behaviour.
// They are expected to fail while the source is still being repaired.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const read = rel => fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8')
const tempRoots = []
const originalHomeEnv = process.env.TEAM_PULSE_HOME

after(() => {
  if (originalHomeEnv === undefined) delete process.env.TEAM_PULSE_HOME
  else process.env.TEAM_PULSE_HOME = originalHomeEnv
  for (const dir of tempRoots) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

/** Extract a class method body by brace matching (strings/comments are skipped). */
function extractMethod(source, name) {
  const re = new RegExp(`^[ \\t]*(?:async\\s+)?${name}\\s*\\([^\\n]*\\)\\s*\\{`, 'm')
  const m = re.exec(source)
  assert.ok(m, `未在源码中找到方法 ${name}()`)
  const start = m.index + m[0].length - 1
  let depth = 0
  let mode = 'code'
  for (let i = start; i < source.length; i++) {
    const c = source[i]
    const n = source[i + 1]
    if (mode === 'code') {
      if (c === "'" || c === '"' || c === '`') { mode = c; continue }
      if (c === '/' && n === '/') { mode = 'line'; i++; continue }
      if (c === '/' && n === '*') { mode = 'block'; i++; continue }
      if (c === '{') depth++
      else if (c === '}') {
        depth--
        if (depth === 0) return source.slice(m.index, i + 1)
      }
    } else if (mode === 'line') {
      if (c === '\n') mode = 'code'
    } else if (mode === 'block') {
      if (c === '*' && n === '/') { mode = 'code'; i++ }
    } else {
      if (c === '\\') { i++; continue }
      if (c === mode) mode = 'code'
    }
  }
  assert.fail(`方法 ${name}() 的大括号没有闭合`)
}

/** Create an isolated TeamPulse fixture; never starts a real engine. */
let TeamPulseClass = null
async function makeFixture({ roles = [{ title: '验收成员', engine: 'echo' }], goal = '验收目标：真实协作并积极委派子代理', input = {}, nodeId = 'accept-node-a' } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'team-pulse-accept-static-'))
  tempRoots.push(root)
  const home = path.join(root, 'store')
  const workspace = path.join(root, 'project')
  fs.mkdirSync(workspace, { recursive: true })
  process.env.TEAM_PULSE_HOME = home
  if (!TeamPulseClass) ({ TeamPulse: TeamPulseClass } = await import('../lib/orchestrator.js'))
  const tp = new TeamPulseClass({ home, nodeId })
  // Keep createTeam's queued run from spawning anything real.
  tp.run = async () => {}
  const snap = tp.createTeam({ goal, workspace, roles, ...input })
  await new Promise(resolve => setImmediate(resolve))
  const team = tp.team(snap.activeTeamId)
  assert.ok(team, 'fixture: createTeam did not create a team')
  return { root, home, workspace, tp, team, TeamPulse: TeamPulseClass }
}

function walkFiles(dir, out = []) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walkFiles(p, out)
    else if (e.isFile()) out.push(p)
  }
  return out
}

// ───────────────────────── A. 无隐藏轮次/墙钟上限 ─────────────────────────

test('[A1] widget.js 不含默认轮次/时长上限、配额输入框、进度条或上限文案', () => {
  const src = read('public/widget.js')
  const rules = [
    ['默认 maxRounds: 3', /maxRounds\s*:\s*3\b/g],
    ['默认 maxMinutes: 25', /maxMinutes\s*:\s*25\b/g],
    ['任何正数 maxRounds 默认值', /maxRounds\s*:\s*[1-9]\d*\b/g],
    ['任何正数 maxMinutes 默认值', /maxMinutes\s*:\s*[1-9]\d*\b/g],
    ['配额输入框 max="12"', /max\s*=\s*["']12["']/g],
    ['配额输入框 max="180"', /max\s*=\s*["']180["']/g],
    ['旧配额输入 id tp-max-*', /tp-max-[a-z-]+/g],
    ['轮次/时间进度条 tp-progress', /tp-progress/g],
    ['「上限 ${team.maxMinutes} 分钟」', /上限\s*\$\{[^}\n]*maxMinutes[^}\n]*\}/g],
    ['「/ ${team.maxRounds} 轮」', /\/\s*\$\{[^}\n]*maxRounds[^}\n]*\}\s*轮/g],
    ['draft 初始化/重置里的正数 maxRounds', /draft\s*=\s*\{[^}\n]*maxRounds\s*:\s*[1-9]\d*/g],
    ['draft 初始化/重置里的正数 maxMinutes', /draft\s*=\s*\{[^}\n]*maxMinutes\s*:\s*[1-9]\d*/g],
  ]
  const hits = []
  for (const [label, re] of rules) {
    for (const m of src.matchAll(re)) hits.push(`${label} → ${JSON.stringify(m[0])}`)
  }
  assert.deepEqual(
    hits, [],
    `[A1] public/widget.js 仍含旧配额/进度条默认值。应完全移除配额输入框与进度条，允许保留「不限」或发送 0/0。命中：\n${hits.join('\n')}`,
  )
})

test('[A2] orchestrator.executeRemoteJob 不再把 maxMinutes 夹到 10、不写死 maxRounds/maxMinutes 默认值', () => {
  const src = read('lib/orchestrator.js')
  const body = extractMethod(src, 'executeRemoteJob')
  const forbidden = [
    ['Math.min(10, …) 夹取（旧上限）', /Math\.min\s*\(\s*10\s*,/g],
    ['Math.min(20/30/180, …) 隐藏上限', /Math\.min\s*\(\s*(?:20|30|180)\s*,/g],
    ['maxMinutes 正数字面量默认值', /maxMinutes\s*:\s*[1-9]\d*\b/g],
    ['maxRounds 正数字面量默认值', /maxRounds\s*:\s*[1-9]\d*\b/g],
    ['maxMinutes 落入正数兜底 || 5', /maxMinutes[^\n]{0,80}\|\|\s*[1-9]\d*/g],
    ['maxRounds 落入正数兜底 || N', /maxRounds[^\n]{0,80}\|\|\s*[1-9]\d*/g],
  ]
  const hits = []
  for (const [label, re] of forbidden) {
    for (const m of body.matchAll(re)) hits.push(`${label} → ${JSON.stringify(m[0])}`)
  }
  assert.deepEqual(
    hits, [],
    `[A2] executeRemoteJob 仍含轮次/时长硬闸（旧代码为 maxRounds:1 / Math.min(10, …) / ||5）。命中：\n${hits.join('\n')}`,
  )
})

test('[A3] orchestrator.js 全源没有正数 maxRounds/maxMinutes 字面量或 Math.min(10, …)', () => {
  const src = read('lib/orchestrator.js')
  const hits = []
  for (const m of src.matchAll(/\b(?:maxRounds|maxMinutes)\s*:\s*([1-9]\d*)\b/g)) hits.push(m[0])
  for (const m of src.matchAll(/Math\.min\s*\(\s*(?:5|10|20|30|180)\s*,/g)) hits.push(m[0])
  assert.deepEqual(
    hits, [],
    `[A3] lib/orchestrator.js 不应再有正数轮次/分钟配额默认值；0 表示不限。命中：\n${hits.join('\n')}`,
  )
})

test('[A4] 新建团队默认 maxRounds/maxMinutes 为 0（不限）', async () => {
  const { team } = await makeFixture()
  assert.ok(
    !(Number(team.maxRounds) > 0),
    `[A4] 新团队默认不得带轮次上限，期望 0（不限），实际 maxRounds=${JSON.stringify(team.maxRounds)}`,
  )
  assert.ok(
    !(Number(team.maxMinutes) > 0),
    `[A4] 新团队默认不得带墙钟上限，期望 0（不限），实际 maxMinutes=${JSON.stringify(team.maxMinutes)}`,
  )
})

test('[A5] link.js 无任务总配额；remoteWork 将 timeoutMs=0 透传为不限时（单次 RPC timeout 合法）', () => {
  const src = read('lib/link.js')
  const badCaps = [...src.matchAll(/\b(?:maxRounds|maxMinutes)\s*:\s*[1-9]\d*\b/g)].map(m => m[0])
  assert.deepEqual(
    badCaps, [],
    `[A5] lib/link.js 不应有正数轮次/任务分钟配额；命中：${badCaps.join(', ')}`,
  )
  const body = extractMethod(src, 'remoteWork')
  const timeoutLine = body.split('\n').find(l => /timeoutMs\s*:/.test(l))
  assert.ok(timeoutLine, '[A5] remoteWork 中找不到传给 fetchJson 的 timeoutMs 选项')
  const zeroMeansUnlimited = /timeoutMs\s*\)?\s*>\s*0\s*\?[^\n]*:\s*0\b/.test(timeoutLine)
    || /timeoutMs\s*\)?\s*===?\s*0\s*\?\s*0\b/.test(timeoutLine)
  assert.ok(
    zeroMeansUnlimited,
    `[A5] remoteWork 必须把 timeoutMs=0 映射为 0（fetchJson 中 0 表示不设计时器），而不是正数兜底。实际：${timeoutLine.trim()}`,
  )
  assert.doesNotMatch(
    timeoutLine,
    /timeoutMs\s*\)?\s*\?\s*Math\.max\s*\(/,
    `[A5] remoteWork 不得把 timeoutMs=0 当成正数超时处理。实际：${timeoutLine.trim()}`,
  )
})

test('[A6] native-dsh.js 的 cap 在 timeoutMs=0（或非正/缺省）时为 Infinity，且无任务总配额字段', () => {
  const src = read('lib/native-dsh.js')
  const capLine = src.split('\n').find(l => /^\s*(?:const|let)\s+cap\s*=/.test(l) && /timeoutMs/.test(l))
  assert.ok(capLine, '[A6] lib/native-dsh.js 中找不到由 timeoutMs 决定的 cap 声明')
  const zeroIsInfinity = /===\s*0\s*\?\s*Infinity/.test(capLine)
    || /(?:>\s*0|!==\s*0)\s*\)?\s*\?[^\n]*:\s*(?:Infinity|Number\.POSITIVE_INFINITY)/.test(capLine)
    || /<=\s*0\s*\?\s*(?:Infinity|Number\.POSITIVE_INFINITY)/.test(capLine)
  assert.ok(
    zeroIsInfinity,
    `[A6] native-dsh.js 的 cap 必须满足 timeoutMs===0 => Infinity（或等价：非正/未给 timeoutMs 时不设总时限）。实际：${capLine.trim()}`,
  )
  const badCaps = [...src.matchAll(/\b(?:maxRounds|maxMinutes)\s*:\s*[1-9]\d*\b/g)].map(m => m[0])
  assert.deepEqual(
    badCaps, [],
    `[A6] lib/native-dsh.js 不应有正数轮次/分钟总配额；命中：${badCaps.join(', ')}`,
  )
})

// ───────────────────────── B. 每轮默认积极使用可递归子代理 ─────────────────────────

function assertSubagentRule(text, label) {
  assert.match(text, /默认/, `[B] ${label} 必须包含「默认」启用子代理的要求`)
  assert.match(text, /子代理/, `[B] ${label} 必须包含「子代理」要求`)
  assert.match(
    text,
    /默认[^。\n]{0,60}(?:子代理|委派)/,
    `[B] ${label} 必须把「默认」与「子代理/委派」写成同一条积极要求`,
  )
  assert.match(
    text,
    /递归|子代理[^。\n]{0,20}(?:可以|可)继续(?:使用|委派)[^。\n]{0,12}子代理/,
    `[B] ${label} 必须包含可递归委派子代理（「递归」或「子代理可以继续使用/委派子代理」）的规则`,
  )
}

test('[B1] systemPrompt 与 roundPrompt 每轮都含「默认 + 积极委派子代理 + 可递归」规则', async () => {
  const { tp, team } = await makeFixture()
  const role = team.roles[0]
  const first = tp.systemPrompt(team, role, true)
  const round = tp.roundPrompt(team, role)
  assert.equal(typeof first, 'string')
  assert.equal(typeof round, 'string')
  assertSubagentRule(first, 'systemPrompt')
  assertSubagentRule(round, 'roundPrompt（每轮提示）')
  assert.ok(first.includes(team.goal), '[B1] systemPrompt 应包含当前团队目标')
  assert.ok(round.includes(team.goal), '[B1] roundPrompt 应包含当前最新团队目标')
})

test('[B2] 子代理规则对 claude / dsh / codex 等引擎共享（两处提示均含）', async () => {
  const { tp, team } = await makeFixture()
  for (const engine of ['claude', 'dsh', 'codex', 'echo']) {
    const role = { ...team.roles[0], engine }
    assertSubagentRule(tp.systemPrompt(team, role, true), `systemPrompt(engine=${engine})`)
    assertSubagentRule(tp.roundPrompt(team, role), `roundPrompt(engine=${engine})`)
  }
})

test('[B3] Codex 路径显式开启原生子代理（spawnAdapter --subagents 或原生 app-server multi_agent_v2）', () => {
  const src = read('lib/orchestrator.js')
  const body = extractMethod(src, 'spawnAdapter')
  assert.match(body, /role\.engine\s*===\s*['"]codex['"]/, '[B3] spawnAdapter 找不到 codex 分支')
  // Legacy `codex exec` used --subagents. The visible-session implementation
  // uses Codex app-server and must explicitly enable its native multi-agent
  // (subagent) feature there instead.
  if (/['"]--subagents['"]/.test(body)) return
  assert.match(
    body,
    /runNativeCodex\s*\(/,
    '[B3] spawnAdapter 的 codex 分支既没有 --subagents，也没有走原生 Codex app-server（runNativeCodex）路径，子代理不会被启用',
  )
  const nativeSrc = read('lib/native-codex.js')
  assert.match(
    nativeSrc,
    /['"]--enable['"][^\n]*['"]multi_agent_v2['"]|multi_agent_v2[^\n]*['"]--enable['"]/,
    '[B3] 原生 Codex app-server 启动参数必须显式 --enable multi_agent_v2，默认允许原生子代理',
  )
  assert.match(
    nativeSrc,
    /subAgentActivity|collabAgentToolCall|spawnAgent/,
    '[B3] 原生 Codex 路径应识别并记录子代理事件（subAgentActivity/collabAgentToolCall/spawnAgent）',
  )
})

// ───────────────────────── C. 每设备真实工作区发现 ─────────────────────────

test('[C1] discoverWorkspaces() 返回本机真实目录；/Volumes/Moving 存在时包含其下真实项目', async () => {
  const { tp } = await makeFixture()
  assert.equal(
    typeof tp.discoverWorkspaces, 'function',
    '[C1] missing workspace discovery API (discoverWorkspaces / GET /team-pulse/api/workspaces)',
  )
  const result = tp.discoverWorkspaces()
  assert.ok(result && Array.isArray(result.workspaces), '[C1] discoverWorkspaces() 必须返回 { workspaces: [...] }')
  assert.ok(result.workspaces.length > 0, '[C1] discoverWorkspaces() 未返回任何工作区')
  for (const ws of result.workspaces) {
    assert.equal(typeof ws.path, 'string', '[C1] 每个工作区必须有字符串 path')
    assert.ok(path.isAbsolute(ws.path), `[C1] 工作区 path 必须是绝对路径：${JSON.stringify(ws.path)}`)
    if (ws.exists !== false) {
      assert.ok(fs.existsSync(ws.path), `[C1] 返回的工作区不存在（伪造/过期路径）：${ws.path}`)
      assert.ok(fs.statSync(ws.path).isDirectory(), `[C1] 返回的工作区不是目录：${ws.path}`)
    }
  }
  const realDirs = result.workspaces.filter(ws => {
    try { return ws.exists !== false && fs.statSync(ws.path).isDirectory() } catch { return false }
  })
  assert.ok(realDirs.length > 0, '[C1] discoverWorkspaces() 没有任何本机真实存在的目录')
  if (fs.existsSync('/Volumes/Moving')) {
    const underMoving = realDirs.filter(ws => ws.path === '/Volumes/Moving' || ws.path.startsWith('/Volumes/Moving/'))
    assert.ok(
      underMoving.length > 0,
      '[C1] /Volumes/Moving 存在时，discoverWorkspaces() 必须包含其下真实工作区（当前未发现任何 /Volumes/Moving 路径）',
    )
    const projectsUnderWork = underMoving.filter(ws => {
      const rel = path.relative('/Volumes/Moving/work', ws.path)
      return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    })
    assert.ok(
      projectsUnderWork.length > 0,
      `[C1] /Volumes/Moving 存在时，应发现 /Volumes/Moving/work 下的真实项目（例如 01_code/dsh-team-pulse）。实际发现：${underMoving.map(x => x.path).slice(0, 10).join(', ')}`,
    )
  }
})

function postRoutesPresent(src, paths) {
  const missing = []
  for (const p of paths) {
    const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`['"\`]${esc}['"\`]`, 'g')
    let foundPath = false
    let foundPost = false
    let m
    while ((m = re.exec(src))) {
      foundPath = true
      const lineStart = src.lastIndexOf('\n', m.index) + 1
      const lineEndIdx = src.indexOf('\n', m.index)
      const lineEnd = lineEndIdx < 0 ? src.length : lineEndIdx
      // Route registrations may span a couple of lines; never scan backwards
      // into a preceding GET registration for the same path.
      const context = src.slice(lineStart, Math.min(src.length, Math.max(lineEnd, m.index + 180)))
      if (/\bPOST\b/.test(context)) { foundPost = true; break }
    }
    if (!foundPath) missing.push(`POST ${p}（路由路径缺失）`)
    else if (!foundPost) missing.push(`POST ${p}（找到路径但只有 GET 或附近没有 POST 注册）`)
  }
  return missing
}

test('[C2] lib/index.js 暴露 POST /team-pulse/api/workspaces 与 POST /team-pulse/api/fs/list', () => {
  const src = read('lib/index.js')
  const missing = postRoutesPresent(src, ['/team-pulse/api/workspaces', '/team-pulse/api/fs/list'])
  assert.deepEqual(
    missing, [],
    `[C2] lib/index.js 缺少工作区发现/浏览路由：${missing.join(', ') || '无'}`,
  )
})

test('[C3] widget.js 的工作区选择调用真实发现端点 /api/workspaces 与 /api/fs/list', () => {
  const src = read('public/widget.js')
  assert.match(src, /\/api\/workspaces/, '[C3] widget.js 未调用工作区发现端点 /api/workspaces')
  assert.match(src, /\/api\/fs\/list/, '[C3] widget.js 未调用目录浏览端点 /api/fs/list')
  assert.match(
    src,
    /api\(\s*['"]\/api\/workspaces['"]\s*,\s*\{\s*peerId\s*\}/,
    '[C3] widget.js 应以 api(\'/api/workspaces\', { peerId }) 形式按设备发现工作区',
  )
})

// ───────────────────────── D. 目标可编辑（启动前/运行中/完成后） ─────────────────────────

test('[D1] widget.js 提供编辑目标控件、处理分支与 /api/goal 保存调用，不依赖运行状态', () => {
  const src = read('public/widget.js')
  assert.match(
    src,
    /data-action\s*=\s*["']edit-goal["']/,
    '[D1] widget.js 缺少 data-action="edit-goal" 的编辑目标按钮',
  )
  assert.match(src, /编辑目标/, '[D1] widget.js 缺少「编辑目标」文案')
  assert.match(
    src,
    /action\s*===\s*['"]edit-goal['"]/,
    '[D1] widget.js 缺少 edit-goal 点击分支（打开编辑器）',
  )
  assert.match(
    src,
    /data-action\s*=\s*["']save-goal["']/,
    '[D1] widget.js 缺少 data-action="save-goal" 的保存目标按钮',
  )
  assert.match(
    src,
    /api\(\s*['"]\/api\/goal['"]\s*,\s*\{\s*teamId\s*,\s*goal\s*\}\)/,
    '[D1] widget.js 的保存目标必须调用 api(\'/api/goal\', { teamId, goal })',
  )
  assert.match(src, /id\s*=\s*["']tp-goal-edit["']/, '[D1] widget.js 缺少可编辑的目标输入框 #tp-goal-edit')
  assert.match(src, /id\s*=\s*["']tp-goal-editor["']/, '[D1] widget.js 缺少目标编辑容器 #tp-goal-editor')
  // 编辑按钮必须在团队顶部的公共区渲染，不放在 running/done 专属分支里。
  const buttonIdx = src.search(/data-action\s*=\s*["']edit-goal["']/)
  const before = src.slice(Math.max(0, buttonIdx - 420), buttonIdx)
  const openConditional = (before.match(/\$\{[^}]*\brunning\b/) || []).length
  const closeConditional = (before.match(/\}/g) || []).length
  assert.ok(
    openConditional === 0 || closeConditional > openConditional,
    '[D1] 「编辑目标」按钮似乎被包在 running 专属条件里，完成后将无法编辑',
  )
})

test('[D2] lib/index.js 暴露 POST /team-pulse/api/goal', () => {
  const src = read('lib/index.js')
  const missing = postRoutesPresent(src, ['/team-pulse/api/goal'])
  assert.deepEqual(
    missing, [],
    `[D2] lib/index.js 缺少目标更新路由：${missing.join(', ') || '无'}`,
  )
})

test('[D3] 目标更新在启动前/运行中/完成后均生效、持久化，并进入下一轮提示', async () => {
  const { tp, team, home, TeamPulse } = await makeFixture()
  assert.equal(typeof tp.updateGoal, 'function', '[D3] TeamPulse 缺少 updateGoal(teamId, goal)')
  const role = team.roles[0]
  const stages = [
    { label: '启动前', status: 'idle', goal: '阶段一（启动前）目标：先做真实工作区发现' },
    { label: '运行中', status: 'running', goal: '阶段二（运行中）目标：立即委派子代理并核查证据' },
    { label: '完成后', status: 'done', goal: '阶段三（完成后）目标：复盘并沉淀验收记录' },
  ]
  for (const stage of stages) {
    team.status = stage.status
    if (stage.status === 'running') { team.startedAt = Date.now(); team.endedAt = null }
    if (stage.status === 'done') team.endedAt = Date.now()
    const res = tp.updateGoal(team.id, stage.goal)
    assert.equal(res?.goalChanged, true, `[D3] ${stage.label} updateGoal 未报告目标已变化`)
    assert.equal(team.goal, stage.goal, `[D3] ${stage.label} updateGoal 未写入 team.goal`)
    assert.ok(
      tp.roundPrompt(team, role).includes(stage.goal),
      `[D3] ${stage.label} 目标更新后，下一轮 roundPrompt 仍读不到最新目标`,
    )
  }
  const reloaded = new TeamPulse({ home, nodeId: 'accept-node-a' })
  const persisted = reloaded.state.teams.find(t => t.id === team.id)
  assert.equal(
    persisted?.goal,
    stages[stages.length - 1].goal,
    '[D3] 目标更新未持久化到 state.json（重新加载 TeamPulse 后目标丢失）',
  )
})

// ───────────────────────── E. Codex / Windows 真实证据 ─────────────────────────

const EVIDENCE_FRESH_AFTER = new Date('2026-12-24T21:00:00+08:00').getTime()

// 只接受修复窗口内产出的真实证据：旧基线（19:59 的 windows-qa.*）和
// `.codex-*` 临时目录里的副产物不能把 E1/E2 洗绿。
function freshEvidenceFiles(dir, namePattern) {
  return walkFiles(dir).filter((p) => {
    const rel = path.relative(dir, p)
    if (rel.split(path.sep).some(seg => seg.includes('.codex-'))) return false
    if (!namePattern.test(path.basename(p))) return false
    try {
      const st = fs.statSync(p)
      return st.isFile() && st.size > 0 && st.mtimeMs >= EVIDENCE_FRESH_AFTER
    } catch { return false }
  })
}

test('[E1] evidence/ 存在 21:00 后产出的真实 Codex 证据（含 thread 或 app-server）', (t) => {
  const dir = fileURLToPath(new URL('../evidence/', import.meta.url))
  const matches = freshEvidenceFiles(dir, /codex.*\.(json|log|md)$/i).filter((p) => {
    const text = fs.readFileSync(p, 'utf8')
    return /thread|app-server/i.test(text)
  })
  for (const f of matches) t.diagnostic(`found codex evidence: ${path.relative(path.resolve(dir, '..'), f)}`)
  assert.ok(
    matches.length > 0,
    `[E1] 缺少 r2 修复后（mtime >= 2026-12-24T21:00:00+08:00）的真实 Codex 证据：未在 evidence/ 下找到匹配 /codex.*\\.(json|log|md)$/i、非空、且含 'thread' 或 'app-server' 的常规文件（例如 evidence/codex-r2.json）；排除 .codex-* 临时目录与旧基线。`,
  )
})

test('[E2] evidence/ 存在 21:00 后产出的真实 Windows 证据（logical/role + session/workspace/UNC）', (t) => {
  const dir = fileURLToPath(new URL('../evidence/', import.meta.url))
  const matches = freshEvidenceFiles(dir, /windows.*\.(json|log|md|ps1)$/i).filter((p) => {
    const text = fs.readFileSync(p, 'utf8').toLowerCase()
    return /logical|role/.test(text) && /session|workspace|unc/.test(text)
  })
  for (const f of matches) t.diagnostic(`found windows evidence: ${path.relative(path.resolve(dir, '..'), f)}`)
  assert.ok(
    matches.length > 0,
    `[E2] r4 尚未提交修复后 Windows 证据：未在 evidence/ 下找到 mtime >= 2026-12-24T21:00:00+08:00、匹配 /windows.*\\.(json|log|md|ps1)$/i、非空、且同时含 (logical 或 role) 与 (session 或 workspace 或 UNC) 的常规文件；排除 .codex-* 临时目录与 19:59 旧 windows-qa 基线。`,
  )
})

// ───────────────────────── F. 跨机成员视图一致（wireSnapshot 逻辑视图） ─────────────────────────

test('[F1] link.wireSnapshot().activeTeam 是跨机一致的逻辑视图（logicalId/originNodeId/roles 状态字段/recentMessages）', async () => {
  const { tp, team, root } = await makeFixture()
  const { LinkNode } = await import('../lib/link.js')
  const link = new LinkNode({ manager: tp, home: path.join(root, 'link-store'), port: 0 })
  const wire = link.wireSnapshot()
  assert.ok(wire?.activeTeam, '[F1] wireSnapshot() 缺少 activeTeam')
  const at = wire.activeTeam
  for (const key of ['logicalId', 'originNodeId', 'title', 'goal', 'status', 'roles', 'recentMessages']) {
    assert.ok(key in at, `[F1] wireSnapshot.activeTeam 缺少逻辑视图字段 ${key}（实际键：${Object.keys(at).join(', ')}）`)
  }
  assert.equal(at.logicalId, team.id, '[F1] 本地团队的逻辑视图 logicalId 应等于 team.id')
  assert.equal(at.originNodeId, 'accept-node-a', '[F1] 本地团队的 originNodeId 应为创建节点 nodeId')
  assert.ok(Array.isArray(at.roles) && at.roles.length === team.roles.length, '[F1] 逻辑视图 roles 应完整包含全部成员')
  for (const role of at.roles) {
    for (const key of ['id', 'title', 'engine', 'status', 'lastStatus', 'peerId', 'local']) {
      assert.ok(key in role, `[F1] 逻辑视图成员 ${role.id || '?'} 缺字段 ${key}（跨机两端视图需一致）`)
    }
    assert.equal(typeof role.peerId, 'string', `[F1] 成员 ${role.id} 的 peerId 应为字符串`)
    assert.equal(typeof role.local, 'boolean', `[F1] 成员 ${role.id} 的 local 应为布尔值`)
    assert.equal(typeof role.lastStatus, 'string', `[F1] 成员 ${role.id} 的 lastStatus 应为字符串（旧版只有 status）`)
  }
  assert.ok(Array.isArray(at.recentMessages), '[F1] 逻辑视图必须带 recentMessages 数组')
  assert.ok(at.recentMessages.length <= 30, '[F1] recentMessages 最多保留最近 30 条')
  assert.ok(
    !(Number(at.maxRounds) > 0) && !(Number(at.maxMinutes) > 0),
    `[F1] 逻辑视图不应携带正数配额，实际 maxRounds=${at.maxRounds} maxMinutes=${at.maxMinutes}`,
  )
})
