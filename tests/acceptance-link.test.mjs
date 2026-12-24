// r3 跨机链路独立验收（只读产品实现，只新增本文件）。
// 目标契约按后端 v1：
// - 目标编辑：TeamPulse.updateGoal(teamId, goal) / POST /team-pulse/api/goal，推送到 /link/v1/goal；
// - 逻辑团队：work 载荷带 logicalTeamId/originNodeId/logicalRoleId/logicalTeam，
//   wireSnapshot.activeTeam 是同一逻辑团队视角，接收端本地保留 logical 与逻辑角色 id（r2）；
// - 0=不限：maxMinutes / maxRounds 原样为 0，远程 team.workspace 必须是接收端路径；
// - 工作区发现与远端工作区信息可见。
// 全部使用 echo 或 mkdtemp 内的自定义假 CLI，不调用真实模型；在旧实现上预期红灯。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Writable, Readable } from 'node:stream'

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tp-accept-link-'))
process.env.TEAM_PULSE_HOME = path.join(tmp, 'default-store')
const { TeamPulse } = await import('../lib/orchestrator.js')
const { LinkNode } = await import('../lib/link.js')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const realOrSame = p => { try { return fs.realpathSync(p) } catch { return p } }
const finished = team => Boolean(team) && ['completed', 'partial', 'error', 'blocked', 'waiting', 'max_rounds', 'timeout', 'stopped', 'interrupted'].includes(team.status)

async function waitFor(fn, ms = 15000, label = '条件') {
  const started = Date.now()
  let lastError = null
  while (Date.now() - started < ms) {
    try {
      if (await fn()) return
    } catch (e) { lastError = e }
    await sleep(30)
  }
  throw new Error(`等待超时（${ms}ms）：${label}${lastError ? `；最后错误：${lastError.message}` : ''}`)
}

// r1 契约首选 updateGoal；若实际落地名为 setGoal，则在这里适配（不改产品文件）。
function goalEditor(manager) {
  for (const name of ['updateGoal', 'setGoal']) {
    if (typeof manager[name] === 'function') return { name, fn: manager[name].bind(manager) }
  }
  return null
}

function findReceiverTeam(manager, logicalId) {
  const matches = manager.state.teams.filter(t =>
    t.logicalTeamId === logicalId || t.logical?.id === logicalId || t.logical?.logicalTeamId === logicalId ||
    t.originTeamId === logicalId || (typeof t.requestId === 'string' && t.requestId.startsWith(`${logicalId}:`)),
  )
  return matches.at(-1) || null
}

function receiverGoal(manager, logicalId) {
  const team = findReceiverTeam(manager, logicalId)
  return team?.logical?.goal ?? team?.goal
}

/** 等链路感知循环完成一次真正发出的 refresh，避免读到 5s 轮询前的旧快照。 */
async function refreshBoth(la, lb) {
  for (let i = 0; i < 60; i++) {
    if (!la.refreshing && !lb.refreshing) {
      await Promise.allSettled([la.refreshPeers(), lb.refreshPeers()])
      if (!la.refreshing && !lb.refreshing) return
    }
    await sleep(25)
  }
}

async function waitWithRefresh(la, lb, predicate, ms = 15000, label = '跨机快照更新') {
  await waitFor(async () => {
    await refreshBoth(la, lb)
    return predicate()
  }, ms, label)
}

function workspacePaths(result) {
  const list = Array.isArray(result) ? result : (result?.workspaces || result?.items || result?.paths || result?.dirs || [])
  return list.map(item => typeof item === 'string' ? item : (item?.path || item?.workspace || item?.dir || '')).filter(Boolean)
}

/** 兼容 r1 实际字段名：remote.workspaces / workspaceOptions 等。 */
function remoteWorkspacePaths(remote) {
  const candidates = [
    remote?.workspaces, remote?.workspaceOptions, remote?.workspaceList, remote?.workspaceRoots,
    remote?.activeTeam?.workspaces, remote?.activeTeam?.workspaceOptions, remote?.node?.workspaces,
  ]
  for (const candidate of candidates) {
    if (Array.isArray(candidate) || (candidate && typeof candidate === 'object')) {
      const paths = workspacePaths(candidate)
      if (paths.length) return paths
    }
  }
  return []
}

async function setupPair(t, prefix) {
  const homeA = path.join(tmp, `${prefix}-home-a`)
  const homeB = path.join(tmp, `${prefix}-home-b`)
  const workspaceA = path.join(tmp, `${prefix}-work-a`)
  const workspaceB = path.join(tmp, `${prefix}-work-b`)
  await fsp.mkdir(workspaceA, { recursive: true })
  await fsp.mkdir(workspaceB, { recursive: true })

  const a = new TeamPulse({ home: homeA })
  const b = new TeamPulse({ home: homeB })
  const la = new LinkNode({ manager: a, home: homeA, port: 0 })
  const lb = new LinkNode({ manager: b, home: homeB, port: 0 })
  la.primary = () => '127.0.0.1'
  lb.primary = () => '127.0.0.1'

  t.after(async () => {
    for (const manager of [a, b]) {
      for (const team of manager.state.teams) {
        if (manager.runs.has(team.id) || manager.pendingRuns.has(team.id)) {
          try { manager.stop(team.id) } catch {}
        }
      }
    }
    await Promise.allSettled([la.stop(), lb.stop()])
    await waitFor(() => a.runs.size === 0 && b.runs.size === 0 && a.pendingRuns.size === 0 && b.pendingRuns.size === 0, 4000, '清理运行中的团队').catch(() => {})
  })

  await Promise.all([la.start(), lb.start()])
  assert.ok(la.server && la.port > 0, `发起端 LinkNode 未在随机端口启动：${la.error || '无监听'}`)
  assert.ok(lb.server && lb.port > 0, `接收端 LinkNode 未在随机端口启动：${lb.error || '无监听'}`)

  a.setRemoteRunner((payload, opts) => la.remoteWork(payload, opts))
  // 与 lib/index.js 的真实装配一致：目标变更通过链路推送到对端（否则单测的双节点只是半装配）。
  a.setGoalNotifier((team, goal, skipPeerId) => { la.pushGoalToAll(team, goal, skipPeerId).catch(() => {}) })
  b.setGoalNotifier((team, goal, skipPeerId) => { lb.pushGoalToAll(team, goal, skipPeerId).catch(() => {}) })
  await la.connect(`127.0.0.1:${lb.port}`, lb.credentials().key)
  await waitFor(() => {
    const pa = la.publicSnapshot().peers.find(p => p.id === lb.cfg.nodeId)
    const pb = lb.publicSnapshot().peers.find(p => p.id === la.cfg.nodeId)
    return pa?.online && pb?.online
  }, 15000, '两台电脑配对后的双向在线状态未建立')
  return { a, b, la, lb, homeA, homeB, workspaceA, workspaceB }
}

function createEchoTeam(a, lb, workspaceA, workspaceB) {
  return a.createTeam({
    title: '跨机验收 echo 团队',
    goal: '跨机验收初始目标：两端对同一逻辑团队显示一致成员，并各自使用本机工作区。',
    workspace: workspaceA,
    maxRounds: 0,
    maxMinutes: 0,
    roles: [
      { title: '本机发起成员', engine: 'echo' },
      { title: '远程执行成员', engine: 'echo', peerId: lb.cfg.nodeId, remoteWorkspace: workspaceB },
    ],
  })
}

test('跨机 echo：逻辑成员视图一致、0=不限透传、接收端独立工作区、报告回流与工作区发现', async t => {
  const { a, b, la, lb, workspaceA, workspaceB } = await setupPair(t, 'echo')
  const created = createEchoTeam(a, lb, workspaceA, workspaceB)
  const id = created.activeTeamId
  const initiator = a.team(id)
  assert.equal(initiator.roles[0].id, 'r1', '发起端本机成员应为逻辑 id r1')
  assert.equal(initiator.roles[1].id, 'r2', '发起端远程成员应为逻辑 id r2')
  assert.equal(initiator.roles[1].remoteWorkspace, workspaceB, '发起端远程角色必须保留接收端绝对工作区 remoteWorkspace')

  await waitFor(() => finished(a.team(id)) && !a.runs.has(id) && !a.pendingRuns.has(id), 15000, '跨机 echo 团队未在 15s 内结束（round 1 应两端均报告 DONE）')
  await waitFor(() => [...b.runs.keys()].length === 0 && [...b.pendingRuns].length === 0 && b.state.teams.length >= 1, 10000, '接收端 b 未记录或未结束远程团队')
  const team = a.team(id)
  assert.equal(team.status, 'completed', `跨机 echo 团队应 completed，实际 ${team.status}：${team.error || '无错误信息'}`)
  assert.equal(team.roles[0].status, 'done', '发起端本机 echo 成员 r1 应为 done')
  assert.equal(team.roles[1].status, 'done', `远程 echo 成员 r2 应为 done（不得被超时终止）：${team.roles[1].error || team.roles[1].status}`)
  assert.doesNotMatch(String(team.error || ''), /时间上限|超时|timeout/i, '0=不限时不得因时长上限终止远程成员')

  // 0=不限：发起端与接收端都保持 0，不得夹到 5/10 分钟或隐蔽 1 轮。
  assert.equal(team.maxMinutes, 0, '发起端 maxMinutes:0 必须原样为不限，不得有隐藏默认值')
  assert.equal(team.maxRounds, 0, '发起端 maxRounds:0 必须原样为不限，不得有隐藏默认值')
  const bTeam = findReceiverTeam(b, id)
  assert.ok(bTeam, '接收端 b 必须能按发起端逻辑团队 id 找到对应远程团队记录（logical.id/logicalTeamId/requestId）')
  assert.equal(bTeam.maxMinutes, 0, `0=不限必须透传到接收端：b 侧 team.maxMinutes 应为 0，实际 ${bTeam.maxMinutes}（旧代码会夹成 5/10）`)
  assert.equal(bTeam.maxRounds, 0, `0=不限必须透传到接收端：b 侧 team.maxRounds 应为 0，实际 ${bTeam.maxRounds}（不得强制 1 轮）`)

  // 每台设备独立工作区。
  const realA = fs.realpathSync(workspaceA)
  const realB = fs.realpathSync(workspaceB)
  assert.equal(bTeam.workspace, realB, `接收端必须使用接收端有效路径 realpath(workspaceB)=${realB}，实际 ${bTeam.workspace}`)
  assert.notEqual(bTeam.workspace, realA, `接收端不得使用发起机路径 ${realA}`)
  assert.equal(initiator.roles[1].remoteWorkspace, workspaceB, `发起端 role.remoteWorkspace 必须等于传入的接收端路径 ${workspaceB}`)

  // 接收端广播的逻辑团队视图：发起端看到的 b 端 remote，与 b 看到的发起端 remote。
  await refreshBoth(la, lb)
  const remoteFromB = lb.publicSnapshot().peers.find(p => p.id === la.cfg.nodeId)?.remote
  const remoteFromA = la.publicSnapshot().peers.find(p => p.id === lb.cfg.nodeId)?.remote
  const bPeerView = remoteFromB?.activeTeam
  const aPeerView = remoteFromA?.activeTeam
  assert.ok(bPeerView, 'lb.publicSnapshot().peers[].remote.activeTeam 缺失：链路未广播发起端的逻辑团队视图')
  assert.ok(aPeerView, 'la.publicSnapshot().peers[].remote.activeTeam 缺失：链路未广播接收端的逻辑团队视图')

  // 按逻辑 id 对齐 a.snapshot().activeTeam.roles 与 lb 看到的 remote.activeTeam.roles。
  const aSnap = a.snapshot()
  assert.ok(Array.isArray(aSnap.activeTeam?.roles), 'a.snapshot().activeTeam.roles 缺失')
  const aRoleById = new Map(aSnap.activeTeam.roles.map(r => [r.id, r]))
  assert.ok(aRoleById.has('r1') && aRoleById.has('r2'), `发起端公开快照应含 r1、r2 两个逻辑成员，实际：${[...aRoleById.keys()].join(',')}`)
  const peerIds = [bPeerView.id, bPeerView.logicalId, bPeerView.originTeamId].filter(Boolean)
  assert.ok(peerIds.includes(id), `lb 看到的 remote.activeTeam 必须标识同一逻辑团队 id=${id}，实际 id/logicalId/originTeamId=${peerIds.join('/') || '均缺失'}`)
  const bPeerRoles = Array.isArray(bPeerView.roles) ? bPeerView.roles : []
  assert.ok(bPeerRoles.length >= 2, `lb 看到的 remote.activeTeam.roles 至少应含两个成员，实际 ${bPeerRoles.length} 个（旧 summarizeRemote 会丢 id/成员）`)
  for (const roleId of ['r1', 'r2']) {
    const peerRole = bPeerRoles.find(r => r.id === roleId)
    assert.ok(peerRole, `对端 activeTeam.roles 缺少逻辑成员 id=${roleId}（旧 summarizeRemote 剥离了 id，只剩孤立条目）；实际成员：${bPeerRoles.map(r => r.id || r.title).join(',')}`)
    const localRole = aRoleById.get(roleId)
    assert.equal(peerRole.title, localRole.title, `逻辑成员 ${roleId} 职位名两端必须一致`)
    assert.equal(peerRole.status, localRole.status, `逻辑成员 ${roleId} 状态两端必须一致：发起端 ${localRole.status} / 对端快照 ${peerRole.status}`)
  }
  const aPeerIds = [aPeerView.id, aPeerView.logicalId, aPeerView.originTeamId].filter(Boolean)
  assert.ok(aPeerIds.includes(id), `la 看到的接收端 remote.activeTeam 必须标识同一逻辑团队 id=${id}，实际 ${aPeerIds.join('/') || '均缺失'}`)
  const aPeerRoleIds = (Array.isArray(aPeerView.roles) ? aPeerView.roles : []).map(r => r.id).filter(Boolean)
  for (const roleId of ['r1', 'r2']) {
    assert.ok(aPeerRoleIds.includes(roleId), `发起端看到的接收端 remote.activeTeam.roles 缺少逻辑成员 id=${roleId}，实际 id：${aPeerRoleIds.join(',') || '无'}`)
  }

  // 接收端 b 本地：保留来源逻辑团队 id 与逻辑角色 id，不把远程成员当作孤立本地 r1。
  const bSnap = b.snapshot()
  const bView = bSnap.activeTeam
  assert.ok(bView, 'b.snapshot().activeTeam 缺失：接收端 UI 无法显示远程团队')
  const bLogical = bTeam.logical || bView.logical
  const originCandidates = [
    bTeam.logicalTeamId, bLogical?.logicalTeamId, bLogical?.id, bTeam.logicalId, bTeam.originTeamId,
    bView.logicalTeamId, bView.logicalId, bView.originTeamId, bView.logical?.id, bView.logical?.logicalTeamId,
  ].filter(Boolean)
  assert.ok(originCandidates.includes(id), `接收端必须暴露来源逻辑团队 id=${id}（team.logical.id/logicalTeamId、snapshot.activeTeam.logicalId/originTeamId）；实际候选：${originCandidates.join(',') || '均缺失'}`)
  assert.equal(bTeam.roles[0]?.id, 'r2', `接收端本地承载角色必须沿用发起端逻辑 id 'r2'，不能自造孤立 'r1'；实际 ${bTeam.roles[0]?.id}`)
  const bRoleCandidates = [
    ...(bTeam.roles || []), ...(bView.roles || []),
    ...(bLogical?.roles || []), ...(bView.logical?.roles || []),
  ]
  assert.ok(bRoleCandidates.some(r => r.id === 'r2' || r.originRoleId === 'r2' || r.logicalRoleId === 'r2'), `接收端公开视图缺少来源角色映射 r2（id/originRoleId/logicalRoleId）`)
  const bRoster = bLogical?.roles || bView.logical?.roles || bView.roles || []
  const bRosterIds = bRoster.map(r => r.id)
  for (const roleId of ['r1', 'r2']) {
    assert.ok(bRosterIds.includes(roleId), `接收端逻辑成员视图必须列出完整名单 r1、r2（不能只见孤立 r1/r2）；实际：${bRosterIds.join(',') || '无'}`)
  }
  const bMessages = bLogical?.messages ?? bView.logical?.messages ?? bView.messages
  assert.ok(Array.isArray(bMessages), '接收端逻辑团队必须带来源消息数组（logical.messages / snapshot.messages）供显示')
  const bHostedRole = bTeam.roles.find(r => r.id === 'r2') || bTeam.roles[0]
  assert.equal(bHostedRole?.lastOutput, team.roles[1].lastOutput, '接收端本地角色 r2 的回报文本应与发起端记录的远程成员回报一致')

  // 报告作为 kind:'report' 回到发起端，且进入公开快照。
  const report = team.messages.find(m => m.kind === 'report' && m.from === 'r2')
  assert.ok(report, `远程 echo 完成后必须把 r2 报告作为 kind:'report' 消息送回发起端；实际消息：${team.messages.map(m => `${m.kind}:${m.from}`).join(',')}`)
  assert.equal(report.to, 'all', '远程成员报告应面向 all 以便两端显示')
  assert.match(report.text, /演练完成/, '远程成员报告应包含接收端 echo 的实际汇报文本')
  assert.ok(a.snapshot().activeTeam.messages.some(m => m.kind === 'report' && m.from === 'r2'), '报告消息必须出现在发起端公开快照中')

  // 工作区发现 API：真实目录，且能发现接收端工作区。
  assert.equal(typeof b.discoverWorkspaces, 'function', '缺少工作区发现 API：TeamPulse.discoverWorkspaces(roots)')
  const discovered = await b.discoverWorkspaces()
  const discoveredPaths = workspacePaths(discovered).map(realOrSame)
  assert.ok(discoveredPaths.length > 0, 'discoverWorkspaces 必须返回至少一个真实存在的目录，实际为空')
  for (const p of discoveredPaths) {
    assert.ok(fs.existsSync(p) && fs.statSync(p).isDirectory(), `discoverWorkspaces 返回了不存在的目录：${p}`)
  }
  assert.ok(discoveredPaths.includes(realB), `discoverWorkspaces() 应发现接收端工作区 realpath=${realB}，实际：${discoveredPaths.join(', ')}`)

  // 跨机远端工作区发现：UI 选择远端成员工作目录时走 GET /api/workspaces?peer=<id>
  // → link.workspaces(peerId) → 接收端 /link/v1/workspaces。这里直接验证该真实链路：
  // 发起端必须能列出接收端电脑上真实存在的可选目录（含接收端团队工作区 realB），
  // 并且远端浏览接口能列出接收端的真实目录项。不要求 remote 快照冗余广播 workspaces。
  assert.equal(typeof la.workspaces, 'function', '发起端 LinkNode 缺少 workspaces(peerId) 远端工作区发现方法')
  const discoveredRemote = await la.workspaces(lb.cfg.nodeId)
  const remotePaths = workspacePaths(discoveredRemote).map(realOrSame)
  assert.ok(remotePaths.length > 0, `发起端无法发现接收端可选工作区（link.workspaces 返回空）：${JSON.stringify(discoveredRemote).slice(0, 300)}`)
  assert.ok(remotePaths.includes(realB), `发起端通过 link.workspaces(peer) 应发现接收端工作区 realpath=${realB}，实际：${remotePaths.join(', ')}`)
  for (const p of remotePaths) {
    assert.ok(fs.existsSync(p) && fs.statSync(p).isDirectory(), `远端发现返回了不存在的目录：${p}`)
  }
  const browsed = await la.browse(lb.cfg.nodeId, path.dirname(realB))
  const browsedDirs = (browsed?.dirs || browsed?.items || browsed?.entries || []).map(e => typeof e === 'string' ? e : (e?.path || e?.name || ''))
  assert.ok(browsedDirs.some(d => path.basename(d) === path.basename(realB)), `远端浏览接口应列出接收端父目录下的 ${path.basename(realB)}；实际：${JSON.stringify(browsed).slice(0, 300)}`)
})

test('目标编辑：完成后跨机两端同步新目标并持久化，不自动唤醒已完成团队', async t => {
  const { a, b, la, lb, homeA, workspaceA, workspaceB } = await setupPair(t, 'goal-sync')
  const created = createEchoTeam(a, lb, workspaceA, workspaceB)
  const id = created.activeTeamId
  await waitFor(() => finished(a.team(id)) && !a.runs.has(id) && !a.pendingRuns.has(id), 15000, '跨机 echo 团队未结束，无法验证完成后改目标')
  assert.equal(a.team(id).status, 'completed', `预置团队应 completed，实际 ${a.team(id).status}：${a.team(id).error || ''}`)
  await waitFor(() => [...b.runs.keys()].length === 0 && b.state.teams.length >= 1, 10000, '接收端未结束远程团队')

  const editor = goalEditor(a)
  assert.ok(editor, '缺少目标编辑 API：TeamPulse.updateGoal(teamId, goal)（或 setGoal）')
  const oldGoal = a.team(id).goal
  const newGoal = '验收新目标：完成后改为跨机可审计的交付物，并在两端显示同一份新目标。'
  const roundsBefore = a.team(id).round
  const updated = editor.fn(id, newGoal)
  assert.equal(a.team(id).goal, newGoal, `${editor.name} 后发起端 team.goal 必须立即是新目标`)
  assert.equal(a.team(id).status, 'completed', '编辑已完成团队的目标不得自动唤醒/重跑该团队')
  assert.equal(a.team(id).round, roundsBefore, '编辑目标不得在未 resume 时增加轮次')
  assert.equal(a.runs.has(id) || a.pendingRuns.has(id), false, '编辑目标不得产生新的运行')
  assert.ok(Array.isArray(a.team(id).goalHistory) && a.team(id).goalHistory.length >= 1, '目标更新必须追加 goalHistory 记录（r1 契约）')
  assert.ok(a.team(id).messages.some(m => m.kind === 'goal' && m.from === 'user' && String(m.text).includes(newGoal)), '目标更新必须写入 kind:goal 的 user 消息（r1 契约）')
  assert.equal(updated?.activeTeam?.goal ?? a.snapshot().activeTeam?.goal, newGoal, 'updateGoal 返回值/发起端公开快照应反映新目标')

  const reloaded = new TeamPulse({ home: homeA })
  assert.equal(reloaded.team(id).goal, newGoal, '新目标必须持久化：新 TeamPulse 实例重载后仍是新目标')
  assert.notEqual(newGoal, oldGoal)

  // 接收端记录/显示同步新目标。
  await waitWithRefresh(la, lb, () => receiverGoal(b, id) === newGoal, 15000, '接收端 b 的 team.goal / team.logical.goal 未同步为新目标（/link/v1/goal 推送缺失或未落地）')
  const bTeam = findReceiverTeam(b, id)
  assert.equal(bTeam.logical?.goal ?? bTeam.goal, newGoal, '接收端团队记录必须反映新目标（team.logical.goal 或 team.goal）')
  const bView = b.snapshot().activeTeam
  assert.equal(bView?.logical?.goal ?? bView?.goal, newGoal, '接收端公开快照/UI 必须显示新目标')

  // 两端 peer remote.activeTeam.goal 同步，尤其 lb.publicSnapshot().peers[0].remote。
  await waitWithRefresh(la, lb, () => {
    const fromB = lb.publicSnapshot().peers.find(p => p.id === la.cfg.nodeId)?.remote?.activeTeam?.goal
    const fromA = la.publicSnapshot().peers.find(p => p.id === lb.cfg.nodeId)?.remote?.activeTeam?.goal
    return fromB === newGoal && fromA === newGoal
  }, 15000, '两端 peer remote.activeTeam.goal 未同步为新目标（lb 看到发起端 / la 看到接收端）')
  const lbRemote = lb.publicSnapshot().peers.find(p => p.id === la.cfg.nodeId)?.remote
  assert.equal(lbRemote?.activeTeam?.goal, newGoal, 'lb.publicSnapshot().peers[].remote.activeTeam.goal 必须是新目标（不能再显示旧目标）')
  const aRemote = la.publicSnapshot().peers.find(p => p.id === lb.cfg.nodeId)?.remote
  assert.equal(aRemote?.activeTeam?.goal, newGoal, '发起端看到的接收端 remote.activeTeam.goal 也必须是新目标')
})

test('目标编辑：运行中慢成员第一轮改目标，第二轮 prompt 文件使用新目标', async t => {
  const workspace = path.join(tmp, 'runtime-goal-work')
  await fsp.mkdir(workspace, { recursive: true })
  const home = path.join(tmp, 'runtime-goal-home')
  const startedFile = path.join(tmp, 'runtime-slow-started.txt')
  const releaseFile = path.join(tmp, 'runtime-slow-release.txt')
  const agentFile = path.join(tmp, 'runtime-slow-agent.mjs')
  // 测试自建的临时假 CLI：第一轮停在 WORKING 等测试改目标，释放后进入第二轮；不调用模型。
  await fsp.writeFile(agentFile, [
    "import fs from 'node:fs'",
    'const started = process.argv[2]',
    'const release = process.argv[3]',
    'const promptFile = process.argv[4]',
    "const round = Number(process.env.DSH_TEAM_ROUND || '1')",
    "const prompt = fs.readFileSync(promptFile, 'utf8')",
    "if (!prompt.includes('TEAM_STATUS')) { console.error('missing team instructions'); process.exit(3) }",
    "if (round === 1) {",
    "  fs.writeFileSync(started, prompt, 'utf8')",
    '  const deadline = Date.now() + 8000',
    '  while (!fs.existsSync(release) && Date.now() < deadline) await new Promise(r => setTimeout(r, 25))',
    "  console.log('第一轮仍在按原目标推进。')",
    "  console.log('TEAM_STATUS: WORKING')",
    "} else if (round === 2) {",
    "  console.log('第二轮已按新目标交付。')",
    "  console.log('TEAM_STATUS: DONE')",
    '} else {',
    "  console.error('unexpected round ' + round)",
    '  process.exit(8)',
    '}',
  ].join('\n'), 'utf8')

  const tp = new TeamPulse({ home })
  let id = null
  t.after(async () => {
    try { fs.writeFileSync(releaseFile, 'cleanup') } catch {}
    if (id && (tp.runs.has(id) || tp.pendingRuns.has(id))) { try { tp.stop(id) } catch {} }
    await waitFor(() => tp.runs.size === 0 && tp.pendingRuns.size === 0, 5000, '清理慢成员').catch(() => {})
  })

  const editor = goalEditor(tp)
  assert.ok(editor, '缺少目标编辑 API：TeamPulse.updateGoal(teamId, goal)（或 setGoal）')
  const oldGoal = '旧目标：第一轮先按旧方向做基线。'
  const newGoal = '运行中新目标：立刻切换到端到端验收并输出新证据。'
  const created = tp.createTeam({
    title: '运行中改目标验收', goal: oldGoal, workspace,
    roles: [{ title: '慢成员', engine: 'custom', command: `"${process.execPath}" "${agentFile}" "${startedFile}" "${releaseFile}" {prompt_file}` }],
  })
  id = created.activeTeamId
  const teamDir = tp.teamDir(tp.team(id))
  const prompt1Path = path.join(teamDir, 'prompt-1-r1.txt')
  const prompt2Path = path.join(teamDir, 'prompt-2-r1.txt')

  await waitFor(() => fs.existsSync(startedFile), 15000, '自定义慢成员未进入第 1 轮（userData 标记文件未产生）')
  assert.equal(tp.team(id).round, 1, '第一轮已启动，round 应为 1')
  assert.ok(tp.runs.has(id) || tp.pendingRuns.has(id), '第一轮运行期间团队应在运行中')
  assert.ok(fs.existsSync(prompt1Path), '第 1 轮 prompt 文件缺失：teamDir/prompt-1-r1.txt')
  const prompt1 = await fsp.readFile(prompt1Path, 'utf8')
  assert.match(prompt1, new RegExp(oldGoal), '第 1 轮 prompt 应包含初始目标')

  editor.fn(id, newGoal)
  assert.equal(tp.team(id).goal, newGoal, '运行中调用目标编辑后 team.goal 必须立即更新')
  assert.ok(tp.team(id).messages.some(m => m.kind === 'goal' && m.from === 'user' && String(m.text).includes(newGoal)), '运行中改目标必须写入 kind:goal 的 user 消息')
  fs.writeFileSync(releaseFile, 'go', 'utf8')

  await waitFor(() => fs.existsSync(prompt2Path) && fs.readFileSync(prompt2Path, 'utf8').includes(newGoal), 15000, '第 2 轮 prompt 文件（teamDir/prompt-2-r1.txt）未在 15s 内包含新目标文字')
  const prompt2 = await fsp.readFile(prompt2Path, 'utf8')
  assert.match(prompt2, new RegExp(newGoal), '下一轮 prompt 文件必须包含新目标全文')
  assert.doesNotMatch(prompt2, new RegExp(oldGoal), '下一轮 prompt 文件不应继续使用旧目标')

  await waitFor(() => finished(tp.team(id)) && !tp.runs.has(id) && !tp.pendingRuns.has(id), 15000, '慢成员第 2 轮未在 15s 内完成')
  assert.equal(tp.team(id).status, 'completed', `慢成员第 1 轮 WORKING、第 2 轮 DONE 后应 completed，实际 ${tp.team(id).status}：${tp.team(id).error || ''}`)
  assert.equal(tp.team(id).round, 2, '运行中改目标应驱动第二轮继续推进，实际 round 应为 2')
})

test('0=不限：executeRemoteJob 直接调用保留 maxMinutes=0 与 maxRounds=0', async t => {
  const workspace = path.join(tmp, 'direct-remote-work')
  await fsp.mkdir(workspace, { recursive: true })
  const tp = new TeamPulse({ home: path.join(tmp, 'direct-remote-home') })
  t.after(async () => {
    for (const team of tp.state.teams) if (tp.runs.has(team.id) || tp.pendingRuns.has(team.id)) { try { tp.stop(team.id) } catch {} }
    await waitFor(() => tp.runs.size === 0 && tp.pendingRuns.size === 0, 4000, '清理直接远程任务').catch(() => {})
  })
  assert.equal(typeof tp.executeRemoteJob, 'function', '缺少 TeamPulse.executeRemoteJob(input)')
  const res = await tp.executeRemoteJob({
    title: '直接远程 0 不限验收', goal: '验证接收端直接执行远程角色时不钳制 0=不限。',
    workspace, maxMinutes: 0,
    role: { title: 'x', engine: 'echo' }, requestId: 'accept-link-direct-zero-0001',
  })
  assert.ok(res?.teamId, 'executeRemoteJob 应返回本机新建 teamId')
  const remoteTeam = tp.team(res.teamId)
  assert.ok(remoteTeam, 'executeRemoteJob 返回的 teamId 应能找到本机团队')
  assert.equal(remoteTeam.maxMinutes, 0, `直接远程任务 maxMinutes:0 必须原样保留为 0，实际 ${remoteTeam.maxMinutes}（旧代码会夹到 5 或 10）`)
  assert.equal(remoteTeam.maxRounds, 0, `直接远程任务不得隐含 1 轮上限，实际 ${remoteTeam.maxRounds}`)
  assert.equal(remoteTeam.workspace, fs.realpathSync(workspace), '直接远程任务必须使用接收端真实工作区路径')
})

test('HTTP API：POST /team-pulse/api/goal 更新目标并反映到公开状态', async t => {
  const prevHome = process.env.TEAM_PULSE_HOME
  const prevLink = process.env.TEAM_PULSE_DISABLE_LINK
  const prevNative = process.env.TEAM_PULSE_DISABLE_NATIVE
  const apiHome = path.join(tmp, 'http-goal-home')
  const workspace = path.join(tmp, 'http-goal-work')
  await fsp.mkdir(workspace, { recursive: true })
  process.env.TEAM_PULSE_HOME = apiHome
  process.env.TEAM_PULSE_DISABLE_LINK = '1'
  process.env.TEAM_PULSE_DISABLE_NATIVE = '1'
  const routes = {}
  const cleanups = []
  t.after(() => {
    for (const dispose of cleanups) { try { dispose() } catch {} }
    if (prevHome === undefined) delete process.env.TEAM_PULSE_HOME; else process.env.TEAM_PULSE_HOME = prevHome
    if (prevLink === undefined) delete process.env.TEAM_PULSE_DISABLE_LINK; else process.env.TEAM_PULSE_DISABLE_LINK = prevLink
    if (prevNative === undefined) delete process.env.TEAM_PULSE_DISABLE_NATIVE; else process.env.TEAM_PULSE_DISABLE_NATIVE = prevNative
  })
  const mod = await import('../lib/index.js?accept-link-api=' + Date.now())
  const root = {
    on() {},
    inject(_names, fn) {
      fn({
        webServer: {
          register(r) { const key = `${r.method} ${r.path}`; routes[key] = r; return () => { delete routes[key] } },
          tapIndex() { return () => {} },
        },
        effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose) },
      })
    },
  }
  mod.apply(root)
  assert.ok(routes['POST /team-pulse/api/goal'], 'index.js 必须注册 POST /team-pulse/api/goal（目标编辑 HTTP 路由缺失）')

  const call = async (method, pathname, body, token) => {
    const route = routes[`${method} /team-pulse/${pathname}`]
    assert.ok(route, `路由未注册：${method} /team-pulse/${pathname}`)
    let status = 200
    let data = ''
    const res = new Writable({ write(chunk, _enc, cb) { data += chunk.toString(); cb() } })
    res.writeHead = s => { status = s }
    res.end = chunk => { if (chunk) data += chunk.toString(); res.emit('done') }
    const done = new Promise(resolve => res.once('done', resolve))
    const req = method === 'POST' ? Readable.from([Buffer.from(JSON.stringify(body || {}))]) : {}
    if (method === 'POST') {
      req.headers = {
        host: '127.0.0.1:60266', origin: 'http://127.0.0.1:60266', 'content-type': 'application/json',
        ...(token ? { 'x-team-pulse-token': token } : {}),
      }
    }
    await route.handler(req, res)
    await done
    return { status, data: data && (/^[{[]/.test(data) || data === '[]') ? JSON.parse(data) : data }
  }

  const page = await call('GET', '')
  const token = /<meta name="team-pulse-token" content="([a-f0-9]+)">/.exec(String(page.data))?.[1]
  assert.match(token || '', /^[a-f0-9]{48}$/, '无法从 GET /team-pulse/ 页面取得写操作 token')
  assert.equal(typeof token, 'string')

  const oldGoal = 'HTTP 旧目标：先启动 echo 流程。'
  const newGoal = 'HTTP 新目标：由 POST /team-pulse/api/goal 更新并可在公开状态中读取。'
  const created = await call('POST', 'api/teams', {
    goal: oldGoal, workspace, roles: [{ title: '接口 echo 成员', engine: 'echo' }],
  }, token)
  assert.equal(created.status, 200, `POST /team-pulse/api/teams 应成功，实际 HTTP ${created.status}：${JSON.stringify(created.data)}`)
  const id = created.data.activeTeamId
  assert.ok(id, '创建团队响应缺少 activeTeamId')
  await waitFor(async () => {
    const s = await call('GET', 'api/state')
    return s.data.activeTeam?.id === id && s.data.activeTeam.status === 'completed'
  }, 8000, 'HTTP 创建的 echo 团队未完成，无法验证目标更新路由')

  const updated = await call('POST', 'api/goal', { teamId: id, goal: newGoal }, token)
  assert.equal(updated.status, 200, `POST /team-pulse/api/goal 应返回 200，实际 HTTP ${updated.status}：${JSON.stringify(updated.data)}`)
  assert.equal(updated.data.ok, true, 'POST /team-pulse/api/goal 响应必须 ok:true')
  const state = await call('GET', 'api/state')
  assert.equal(state.data.activeTeam?.id, id, '目标编辑后 activeTeam 不应变化')
  assert.equal(state.data.activeTeam?.goal, newGoal, '目标编辑后 GET /api/state 的 activeTeam.goal 必须是新目标')
  assert.ok(state.data.teams?.some(t => t.id === id && t.goal === newGoal), 'GET /api/state teams 摘要中的 goal 也应更新为新目标')
})
