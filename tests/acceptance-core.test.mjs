// r3 独立验收：目标编辑生命周期、0=不限、递归子代理、远程 0 透传、工作区发现。
// 这些测试针对「六项修复」的目标契约编写；在旧代码上应当红灯（暴露缺陷），
// 修复落地后应当全部转绿。只使用 echo / 自定义本地假 CLI / 注入的 fake nativeRunner，
// 不调用任何真实模型。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tp-accept-core-'))
process.env.TEAM_PULSE_HOME = path.join(tmp, 'default-store')
const { TeamPulse, parseSubagentReport } = await import('../lib/orchestrator.js')

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(fn, ms = 20000, label = 'condition') {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (await fn()) return
    await sleep(25)
  }
  throw new Error(`等待超时（${ms}ms）：${label}`)
}
const finished = team => ['completed', 'partial', 'error', 'blocked', 'waiting', 'max_rounds', 'timeout', 'stopped'].includes(team.status)

/** 统一读取工作区发现结果：接受数组或 { workspaces/items: [...] }。 */
function workspacePaths(result) {
  const list = Array.isArray(result) ? result : (result?.workspaces || result?.items || result?.paths || [])
  return list.map(x => typeof x === 'string' ? x : (x?.path || x?.workspace || x?.dir || '')).filter(Boolean)
}

test('目标编辑：完成后可改并持久化，resume 的下一轮使用新目标', async t => {
  const workspace = path.join(tmp, 'goal-after'); fs.mkdirSync(workspace)
  const home = path.join(tmp, 'goal-after-store')
  const tp = new TeamPulse({ home })
  t.after(() => tp.stop(tp.active()?.id))
  assert.equal(typeof tp.updateGoal, 'function', '缺少目标编辑 API：TeamPulse.updateGoal(teamId, goal)')
  const s = tp.createTeam({ goal: '旧目标：完成基础功能', workspace, roles: [{ title: '演练成员', engine: 'echo' }] })
  const id = s.activeTeamId
  await waitFor(() => finished(tp.team(id)) && !tp.runs.has(id), 12000, 'echo 团队结束')
  assert.equal(tp.team(id).status, 'completed')
  assert.throws(() => tp.updateGoal(id, '   '), /目标|空/, '空目标必须被拒绝')
  assert.throws(() => tp.updateGoal(id, 'x'.repeat(6001)), /太长|6000/, '超长目标必须被拒绝')
  assert.throws(() => tp.updateGoal('no-such-team', '新目标'), /找不到|不存在/, '不存在的团队必须被拒绝')
  const updated = tp.updateGoal(id, '新目标：把输出改为中文并补充验收报告')
  assert.equal(tp.team(id).goal, '新目标：把输出改为中文并补充验收报告', '保存后 team.goal 必须是新目标')
  assert.equal(updated?.activeTeam?.goal ?? tp.snapshot().activeTeam.goal, '新目标：把输出改为中文并补充验收报告', '返回快照必须带新目标')
  const reloaded = new TeamPulse({ home })
  assert.equal(reloaded.team(id).goal, '新目标：把输出改为中文并补充验收报告', '新目标必须持久化到 state.json')
  // 原生会话标题/可见摘要钩子：index.js 把 goalRenamer 接到原生会话重命名。
  const renames = []; const notices = []
  tp.setGoalRenamer((team, goal) => renames.push({ teamId: team.id, goal }))
  tp.setGoalNotifier((team, goal) => notices.push({ teamId: team.id, goal }))
  tp.updateGoal(id, '新目标：把输出改为中文并补充验收报告（标题同步）')
  assert.equal(renames.length, 1, 'updateGoal 必须调用 goalRenamer 钩子以同步原生会话标题/可见摘要')
  assert.match(renames[0].goal, /标题同步/, 'goalRenamer 必须收到新目标')
  assert.equal(notices.length, 1, 'updateGoal 必须调用 goalNotifier 钩子以同步对端/原生侧栏')
  assert.match(notices[0].goal, /标题同步/, 'goalNotifier 必须收到新目标')
  // 原生会话标题/可见摘要也要随目标更新：用 fake nativeRunner 捕获下一轮 payload。
  const calls = []
  tp.setNativeRunner(async (payload) => { calls.push(payload); return { text: '按新目标完成。\nTEAM_STATUS: DONE', meta: { native: true } } })
  const s2 = tp.createTeam({ goal: '目标甲：先写接口', workspace, roles: [{ title: '原生成员', engine: 'dsh' }] })
  const id2 = s2.activeTeamId
  await waitFor(() => calls.length >= 1 && finished(tp.team(id2)) && !tp.runs.has(id2), 12000, 'fake native 第一轮结束')
  assert.equal(calls[0].goal, '目标甲：先写接口')
  tp.updateGoal(id2, '目标乙：改为写验收测试')
  tp.resume(id2)
  await waitFor(() => calls.length >= 2 && finished(tp.team(id2)) && !tp.runs.has(id2), 12000, 'fake native 第二轮结束')
  assert.equal(calls[1].goal, '目标乙：改为写验收测试', '目标更新后 resume 的 nativeRunner payload.goal 必须是新目标')
  assert.equal(calls[1].goalSummary, '目标乙：改为写验收测试', 'nativeRunner payload.goalSummary 必须反映新目标')
  const prompt2 = fs.readFileSync(path.join(tp.teamDir(tp.team(id2)), 'prompt-2-r1.txt'), 'utf8')
  assert.match(prompt2, /目标乙：改为写验收测试/, '下一轮提示词必须包含新目标')
})

test('目标编辑：运行中修改后，下一轮提示词与 native payload 立即使用新目标', async t => {
  const workspace = path.join(tmp, 'goal-mid'); fs.mkdirSync(workspace)
  const tp = new TeamPulse({ home: path.join(tmp, 'goal-mid-store') })
  t.after(() => tp.stop(tp.active()?.id))
  assert.equal(typeof tp.updateGoal, 'function', '缺少目标编辑 API：TeamPulse.updateGoal(teamId, goal)')
  let release
  const gate = new Promise(r => { release = r })
  const calls = []
  tp.setNativeRunner(async (payload) => {
    calls.push(payload)
    if (calls.length === 1) await gate
    const round = Number(payload.round) || calls.length
    return { text: round === 1 ? '第一轮完成，继续推进。\nTEAM_STATUS: WORKING' : '按新目标完成。\nTEAM_STATUS: DONE', meta: { native: true } }
  })
  const s = tp.createTeam({ goal: '初始目标：旧方向', workspace, roles: [{ title: '原生成员', engine: 'dsh' }] })
  const id = s.activeTeamId
  await waitFor(() => calls.length === 1, 8000, '第一轮进入运行')
  assert.equal(calls[0].goal, '初始目标：旧方向')
  const updated = tp.updateGoal(id, '运行中目标：切换到新方向并输出验收证据')
  assert.equal(tp.team(id).goal, '运行中目标：切换到新方向并输出验收证据')
  assert.equal(updated?.activeTeam?.goal ?? tp.snapshot().activeTeam.goal, '运行中目标：切换到新方向并输出验收证据')
  release()
  await waitFor(() => calls.length >= 2 && finished(tp.team(id)) && !tp.runs.has(id), 12000, '第二轮结束')
  assert.equal(calls[1].goal, '运行中目标：切换到新方向并输出验收证据', '运行中改目标后下一轮 payload.goal 必须是新目标')
  const prompt2 = fs.readFileSync(path.join(tp.teamDir(tp.team(id)), 'prompt-2-r1.txt'), 'utf8')
  assert.match(prompt2, /运行中目标：切换到新方向并输出验收证据/, '运行中改目标后，第 2 轮提示词必须带新目标')
  assert.doesNotMatch(prompt2, /初始目标：旧方向/, '旧目标不得继续出现在新轮提示词中')
})

test('目标编辑：等待/停止状态（尚未再次运行）也能改，下一次 resume 生效', async t => {
  const workspace = path.join(tmp, 'goal-wait'); fs.mkdirSync(workspace)
  const tp = new TeamPulse({ home: path.join(tmp, 'goal-wait-store') })
  t.after(() => tp.stop(tp.active()?.id))
  assert.equal(typeof tp.updateGoal, 'function', '缺少目标编辑 API：TeamPulse.updateGoal(teamId, goal)')
  const calls = []
  tp.setNativeRunner(async (payload) => { calls.push(payload); return { text: '完成。\nTEAM_STATUS: DONE', meta: { native: true } } })
  const s = tp.createTeam({ goal: '初始目标：A', workspace, roles: [{ title: '原生成员', engine: 'dsh' }] })
  const id = s.activeTeamId
  await waitFor(() => finished(tp.team(id)) && !tp.runs.has(id), 8000, '首次运行结束')
  // 处于 completed（未运行）状态时编辑
  tp.updateGoal(id, '停止态新目标：B')
  assert.equal(tp.team(id).goal, '停止态新目标：B')
  tp.resume(id)
  await waitFor(() => calls.length >= 2 && finished(tp.team(id)) && !tp.runs.has(id), 8000, 'resume 结束')
  assert.equal(calls[1].goal, '停止态新目标：B', '未运行状态改目标后 resume 必须用新目标')
  const prompt = fs.readFileSync(path.join(tp.teamDir(tp.team(id)), 'prompt-2-r1.txt'), 'utf8')
  assert.match(prompt, /停止态新目标：B/)
})

test('0=不限：默认无轮次/时长上限，WORKING 连续 23 轮仍继续，直到成员自己 DONE', async t => {
  const workspace = path.join(tmp, 'unlimited'); fs.mkdirSync(workspace)
  const agent = path.join(tmp, 'working-agent.mjs')
  fs.writeFileSync(agent, [
    "import fs from 'node:fs'",
    'const round = Number(process.env.DSH_TEAM_ROUND)',
    'const prompt = fs.readFileSync(process.argv[2], "utf8")',
    'if (!prompt.includes("TEAM_STATUS")) { console.error("missing team instructions"); process.exit(3) }',
    'if (round < 23) console.log(`第 ${round} 轮仍在推进，尚未完成。\\nTEAM_STATUS: WORKING`)',
    'else console.log(`第 ${round} 轮全部完成。\\nTEAM_STATUS: DONE`)',
  ].join('\n'))
  const tp = new TeamPulse({ home: path.join(tmp, 'unlimited-store') })
  t.after(() => tp.stop(tp.active()?.id))
  const s = tp.createTeam({
    goal: '验证没有隐藏轮次/时间上限', workspace,
    roles: [{ title: '长跑成员', engine: 'custom', command: `"${process.execPath}" "${agent}" {prompt_file}` }],
  })
  const id = s.activeTeamId
  assert.equal(tp.team(id).maxRounds, 0, '未指定 maxRounds 时必须是 0（不限），不得有隐藏默认值')
  assert.equal(tp.team(id).maxMinutes, 0, '未指定 maxMinutes 时必须是 0（不限），不得有隐藏默认值')
  await waitFor(() => finished(tp.team(id)) && !tp.runs.has(id), 60000, '23 轮 WORKING 后自然完成')
  const team = tp.team(id)
  assert.notEqual(team.status, 'max_rounds', '不得因轮次上限停止')
  assert.notEqual(team.status, 'timeout', '不得因墙钟上限停止')
  assert.equal(team.status, 'completed', `团队应自然完成，实际 ${team.status}：${team.error || ''}`)
  assert.ok(team.round >= 23, `必须真实跑过 23 轮（旧隐含 20 轮墙会停在 20），实际 round=${team.round}`)
  assert.ok(team.roles[0].turns >= 23, `成员实际被调用次数应 >= 23，实际 ${team.roles[0].turns}`)
})

test('0=不限：远程派活 maxMinutes=0 不得被夹到 10/5 分钟', async t => {
  const workspace = path.join(tmp, 'remote-unlimited'); fs.mkdirSync(workspace)
  const tp = new TeamPulse({ home: path.join(tmp, 'remote-unlimited-store') })
  t.after(() => tp.stop(tp.active()?.id))
  assert.equal(typeof tp.executeRemoteJob, 'function')
  const res = await tp.executeRemoteJob({
    title: '远程不限时验收', goal: '验证远程 0=不限', workspace, maxMinutes: 0,
    role: { title: '远程演练者', engine: 'echo' }, requestId: 'accept-remote-zero-0001',
  })
  assert.ok(res?.teamId, '远程任务应创建本机团队记录')
  const remoteTeam = tp.team(res.teamId)
  assert.equal(remoteTeam.maxMinutes, 0, `maxMinutes=0 必须原样保留为不限，实际 ${remoteTeam.maxMinutes}`)
  assert.equal(remoteTeam.maxRounds, 0, `远程任务不得隐含 1 轮上限，实际 ${remoteTeam.maxRounds}`)
})

test('子代理：systemPrompt 与 roundPrompt 每轮都明确默认积极使用子代理且允许递归', async t => {
  const workspace = path.join(tmp, 'subagent-rule'); fs.mkdirSync(workspace)
  const tp = new TeamPulse({ home: path.join(tmp, 'subagent-rule-store') })
  t.after(() => tp.stop(tp.active()?.id))
  const s = tp.createTeam({ goal: '子代理规则验收', workspace, roles: [{ title: '成员甲', engine: 'echo' }] })
  const team = tp.team(s.activeTeamId)
  const role = team.roles[0]
  for (const engine of ['dsh', 'codex', 'claude']) {
    const probe = { ...role, engine }
    const sys = tp.systemPrompt(team, probe, true)
    assert.match(sys, /默认[^。\n]*子代理/, `${engine}: systemPrompt 必须明确『默认』积极使用子代理`)
    assert.match(sys, /递归|继续(?:使用|委派|调用)?子代理|子代理[^。\n]*子代理/, `${engine}: systemPrompt 必须写明子代理可以继续使用子代理（递归）`)
  }
  const round = tp.roundPrompt(team, role)
  assert.match(round, /子代理/, 'roundPrompt（每一轮续轮提示）必须重申使用子代理')
  assert.match(round, /递归|继续(?:使用|委派|调用)?子代理|子代理[^。\n]*子代理/, 'roundPrompt 必须重申子代理可递归')
  const sysText = tp.systemPrompt(team, role, true)
  assert.match(sysText, /TEAM_SUBAGENTS|计数|可核验|证据/, '提示应要求可观察的子代理使用证据/计数（TEAM_SUBAGENTS）')
})

test('子代理：汇报计数与证据可观察（parseSubagentReport + role.subagentRuns + snapshot）', async t => {
  const workspace = path.join(tmp, 'subagent-count'); fs.mkdirSync(workspace)
  const tp = new TeamPulse({ home: path.join(tmp, 'subagent-count-store') })
  t.after(() => tp.stop(tp.active()?.id))
  assert.equal(typeof parseSubagentReport, 'function', 'orchestrator.js 必须导出 parseSubagentReport(text)')
  const parsed = parseSubagentReport('完成。\nTEAM_SUBAGENTS: 3\nTEAM_SUBAGENT_EVIDENCE: subagent×3 (探索/实现/对抗)')
  assert.equal(parsed.count, 3, 'parseSubagentReport 应解析 TEAM_SUBAGENTS: 3')
  assert.match(parsed.evidence, /subagent×3/, 'parseSubagentReport 应解析 TEAM_SUBAGENT_EVIDENCE')
  assert.equal(parseSubagentReport('没有使用子代理。').count, 0, '未报告时必须为 0，不得伪造')
  // 假原生引擎：本轮汇报 2 次子代理 → role.subagentRuns 累计并进入公开快照
  let turn = 0
  tp.setNativeRunner(async () => {
    turn++
    return turn === 1
      ? { text: '已委派子代理探索并实现。\nTEAM_SUBAGENTS: 2\nTEAM_SUBAGENT_EVIDENCE: subagent×2(explore, implement)\nTEAM_STATUS: WORKING', meta: { native: true } }
      : { text: '已委派子代理复核。\nTEAM_SUBAGENTS: 1\nTEAM_SUBAGENT_EVIDENCE: subagent×1(review)\nTEAM_STATUS: DONE', meta: { native: true } }
  })
  const s = tp.createTeam({ goal: '子代理计数验收', workspace, roles: [{ title: '原生成员', engine: 'dsh' }] })
  const id = s.activeTeamId
  await waitFor(() => finished(tp.team(id)) && !tp.runs.has(id), 8000, 'fake native 结束')
  const team = tp.team(id)
  const role = team.roles[0]
  assert.ok(team.round >= 2, '第 1 轮 WORKING 后应继续第 2 轮')
  assert.equal(role.subagentRuns, 3, '两轮汇报 2+1 必须累计进 role.subagentRuns=3')
  assert.match(String(role.subagentEvidence), /subagent×1|subagent×2/, 'role.subagentEvidence 必须保留最近一次证据')
  const snap = tp.snapshot()
  assert.equal(snap.activeTeam.roles[0].subagentRuns, 3, '公开快照必须暴露 subagentRuns 计数')
  assert.ok(Array.isArray(snap.activeTeam.roles[0].subagentEvidence) || String(snap.activeTeam.roles[0].subagentEvidence || '').length > 0, '公开快照必须暴露 subagentEvidence')
})

test('工作区发现：discoverWorkspaces 返回真实存在目录，可发现指定根下的项目', async t => {
  const root = path.join(tmp, 'ws-root'); const projA = path.join(root, 'proj-a'); const projB = path.join(root, 'proj-b')
  fs.mkdirSync(projA, { recursive: true }); fs.mkdirSync(projB, { recursive: true }); fs.mkdirSync(path.join(root, '.hidden'), { recursive: true })
  const tp = new TeamPulse({ home: path.join(tmp, 'ws-store') })
  assert.equal(typeof tp.discoverWorkspaces, 'function', '缺少工作区发现 API：TeamPulse.discoverWorkspaces()')
  const prev = process.env.TEAM_PULSE_WORKSPACE_ROOTS
  process.env.TEAM_PULSE_WORKSPACE_ROOTS = root
  try {
    const result = await tp.discoverWorkspaces()
    const paths = workspacePaths(result).map(p => { try { return fs.realpathSync(p) } catch { return p } })
    assert.ok(paths.includes(fs.realpathSync(projA)), `发现结果应包含 ${projA}，实际：${paths.join(', ')}`)
    assert.ok(paths.includes(fs.realpathSync(projB)), `发现结果应包含 ${projB}，实际：${paths.join(', ')}`)
    assert.ok(!paths.some(p => p.includes(`${path.sep}.hidden`)), '不应把隐藏目录当成项目工作区')
    for (const p of paths) assert.ok(fs.existsSync(p) && fs.statSync(p).isDirectory(), `发现的目录必须真实存在：${p}`)
    const browsed = tp.browseDirs(root)
    assert.equal(fs.realpathSync(browsed.path), fs.realpathSync(root), 'browseDirs 必须返回真实目录')
    const names = (browsed.dirs || []).map(d => d.name)
    assert.ok(names.includes('proj-a') && names.includes('proj-b'), 'browseDirs 必须列出真实子目录 proj-a/proj-b')
    assert.throws(() => tp.browseDirs('relative/not-allowed'), /绝对|absolute/, 'browseDirs 必须拒绝相对路径')
  } finally {
    if (prev === undefined) delete process.env.TEAM_PULSE_WORKSPACE_ROOTS; else process.env.TEAM_PULSE_WORKSPACE_ROOTS = prev
  }
})
