import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TeamPulse, buildEngineCatalog } from '../lib/orchestrator.js'

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'team-pulse-host-models-'))
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} })

const waitFor = async (fn, ms = 8000) => {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (await fn()) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error('timed out waiting for team state')
}
const finished = team => ['completed', 'partial', 'error', 'blocked', 'waiting', 'stopped'].includes(team.status)

// Shaped like the real macOS DSH profile: providers are profile-local and some
// model IDs are offered by more than one provider / with different efforts.
const MAC_HOST = {
  providers: {
    aly: { models: [
      { id: 'deepseek-v4.1-flash-1214', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'qwen4-max', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
    ] },
    'aly-mgc': { models: [
      { id: 'deepseek-v4.1-flash-1214', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    ] },
    workbuddy: { models: {
      'deepseek-v4.1-flash': { reasoningEfforts: ['low', 'high', 'max'] },
      'deepseek-v4-pro': { reasoningEfforts: ['low', 'high'] },
      'glm-5.2': { reasoningEfforts: ['high', 'xhigh'] },
    } },
  },
  defaultSelection: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
}

// Shaped like the Windows profile: no `aly` / `aly-mgc`; the same model id is
// registered under `aliyun`, and Windows-only `global:*` models exist.
const WIN_HOST = {
  providers: {
    workbuddy: { models: [
      { id: 'global:grok-4.7', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'global:gpt-6.3-astra', reasoningEfforts: ['high'] },
      { id: 'hy4flash-free', reasoningEfforts: ['high'] },
    ] },
    aliyun: { models: [
      { id: 'deepseek-v4.1-flash-1214', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    ] },
  },
  defaultSelection: { provider: 'aliyun', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'medium' },
}

const macTeam = () => new TeamPulse({ home: path.join(tmp, 'mac-' + Math.random().toString(36).slice(2)), hostModelConfig: MAC_HOST })
const winTeam = () => new TeamPulse({ home: path.join(tmp, 'win-' + Math.random().toString(36).slice(2)), hostModelConfig: WIN_HOST })

test('DSH 模型目录按本机配置解析 provider 与 allowed efforts，不把静态默认 provider 硬套到 Windows', () => {
  const macDsh = buildEngineCatalog(MAC_HOST).find(e => e.id === 'dsh')
  const mac1214 = macDsh.models.find(m => m.value === 'deepseek-v4.1-flash-1214')
  assert.equal(mac1214.provider, 'aly-mgc')
  assert.deepEqual(mac1214.efforts, ['low', 'medium', 'high', 'xhigh', 'max'], '按宿主声明原样暴露 reasoningEfforts；不再截断 xhigh/max')
  assert.deepEqual(macDsh.models.find(m => m.value === 'deepseek-v4-pro').efforts, ['low', 'high'])
  assert.deepEqual(macDsh.models.find(m => m.value === 'glm-5.2').efforts, ['high', 'xhigh'])
  assert.equal(macDsh.models[0].value, '', '保留默认选项')
  assert.equal(macDsh.models[0].defaultProvider, 'workbuddy')
  assert.equal(macDsh.models[0].defaultModel, 'deepseek-v4.1-flash')
  assert.equal(macDsh.models[0].defaultEffort, 'high')

  const winDsh = buildEngineCatalog(WIN_HOST).find(e => e.id === 'dsh')
  const win1214 = winDsh.models.find(m => m.value === 'deepseek-v4.1-flash-1214')
  assert.equal(win1214.provider, 'aliyun', 'Windows 的 1214 只能解析到本机注册的 aliyun')
  assert.deepEqual(win1214.efforts, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(winDsh.models.find(m => m.value === 'global:grok-4.7').efforts, ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(winDsh.models.find(m => m.value === 'global:gpt-6.3-astra').efforts, ['high'])
  assert.equal(winDsh.models.some(m => m.provider === 'aly' || m.provider === 'aly-mgc'), false)
  assert.equal(winDsh.models[0].defaultProvider, 'workbuddy', '自动默认优先 WorkBuddy，即使宿主配置写的是 aliyun')
  assert.equal(winDsh.models[0].defaultModel, 'global:grok-4.7')
  assert.equal(winDsh.models[0].defaultEffort, 'medium', '宿主默认强度在该 WorkBuddy 模型支持范围内则保留')

  const codex = buildEngineCatalog(WIN_HOST).find(e => e.id === 'codex')
  assert.equal(codex.defaultEffort, 'low', 'Codex 默认保持 low')
  assert.deepEqual(codex.models[0].efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], 'CLI 实际暴露的更广等级集合原样保留')
  assert.ok(codex.models.filter(m => !m.value).length === 1 && codex.models[1].efforts.includes('persistent'))
})

test('不可用的跨机模型明确报错；模型支持的 effort 子集强制校验', async t => {
  const ws = path.join(tmp, 'validation-ws'); fs.mkdirSync(ws, { recursive: true })
  const tp = macTeam()
  const s = tp.createTeam({ goal: '校验模型目录', workspace: ws, roles: [
    { title: '成员甲', engine: 'dsh', model: 'deepseek-v4.1-flash-1214', effort: 'high' },
    { title: '成员乙', engine: 'dsh', model: 'glm-5.2', effort: 'high' },
  ] })
  t.after(() => tp.stop(s.activeTeamId))
  const id = s.activeTeamId
  const team = tp.team(id)
  const [a, b] = team.roles
  assert.equal(a.effort, 'high')
  assert.equal(b.effort, 'high', '仅支持 high 的模型如果源请求 low 应落到 allowed 默认')
  assert.equal(tp.snapshot().engines.find(e => e.id === 'dsh').models.find(m => m.value === 'deepseek-v4.1-flash-1214').provider, 'aly-mgc')
  assert.throws(() => tp.updateRole(id, a.id, { model: 'global:grok-4.7' }), /不在此成员运行电脑的 DSH 配置中/, 'Mac 选择 Windows-only 模型必须明确拒绝，不能猜 provider')
  assert.throws(() => tp.updateRole(id, b.id, { effort: 'low' }), /只支持以下思考强度：high/)
  assert.throws(() => tp.updateRole(id, a.id, { effort: 'turbo' }), /不支持的思考强度/)
  const changed = tp.updateRole(id, a.id, { model: 'deepseek-v4-pro', effort: 'high' })
  assert.equal(changed.member.model, 'deepseek-v4-pro')
  assert.equal(changed.member.effort, 'high')
  assert.equal(tp.team(id).roles[0].nativeConfigDirty, true)
})

test('远程 DSH 成员：显式 model/effort 随逻辑团队下发，由接收端本机目录解析 provider 并标记 nativeConfigDirty', async t => {
  const ws = path.join(tmp, 'remote-sync-ws'); fs.mkdirSync(ws, { recursive: true })
  const origin = macTeam()
  const receiver = winTeam()
  t.after(() => { try { origin.stop(origin.active()?.id) } catch {} })
  t.after(() => { try { receiver.stop(receiver.active()?.id) } catch {} })

  const fakeCalls = []
  receiver.setNativeRunner(async (input, options) => {
    fakeCalls.push({ model: input.model, provider: input.provider, effort: input.effort, applySelection: input.applySelection, dirty: receiver.active()?.roles?.[0]?.nativeConfigDirty })
    options.onSession?.('session-fake-' + fakeCalls.length)
    options.onConfigApplied?.()
    return { text: '远程原生成员已完成。\nTEAM_STATUS: DONE', meta: { native: true } }
  })

  // Origin starts as echo only to capture a completed local row, then switches
  // its member engine to dsh so this test drives the actual remote protocol.
  const s = origin.createTeam({ goal: '远程显式模型同步', workspace: ws, roles: [{ title: 'Windows 原生成员', engine: 'echo' }] })
  const id = s.activeTeamId
  await waitFor(() => finished(origin.team(id)) && !origin.runs.has(id))
  const oTeam = origin.team(id)
  const oRole = oTeam.roles[0]
  oRole.engine = 'dsh'; oRole.effort = 'medium'; oRole.model = ''
  origin.updateRole(id, oRole.id, { model: 'deepseek-v4.1-flash-1214', effort: 'high' })
  assert.equal(oRole.model, 'deepseek-v4.1-flash-1214')
  const logicalId = 'logical-model-sync-001'
  const dispatch = (role, requestId) => ({
    title: '远程显式模型同步', goal: origin.team(id).goal, workspace: ws, prompt: '继续',
    requestId, logicalTeamId: logicalId, originNodeId: origin.nodeId, logicalRoleId: role.id,
    logicalTeam: origin.logicalWireTeam(origin.team(id)),
    role: { id: role.id, title: role.title, instructions: role.instructions || '', engine: role.engine, model: role.model || '', effort: role.effort, command: role.command || '' },
  })

  // First dispatch: explicit model/effort are transmitted and Windows resolves
  // the model ID to its own registered `aliyun` provider (never Mac's aly-mgc).
  const wire1 = origin.logicalWireTeam(origin.team(id)).roles.find(r => r.id === oRole.id)
  assert.equal(wire1.model, 'deepseek-v4.1-flash-1214')
  assert.equal(wire1.effort, 'high')
  const res1 = await receiver.executeRemoteJob(dispatch(oRole, 'req-model-sync-0001'))
  assert.match(res1.text, /远程原生成员已完成/)
  assert.equal(fakeCalls.at(-1).model, 'deepseek-v4.1-flash-1214')
  assert.equal(fakeCalls.at(-1).provider, 'aliyun')
  assert.equal(fakeCalls.at(-1).effort, 'high')
  assert.equal(fakeCalls.at(-1).applySelection, true)
  const recvTeam = receiver.team(res1.teamId)
  assert.equal(recvTeam.roles[0].model, 'deepseek-v4.1-flash-1214', '接收端不得把显式 model 擦成空')
  assert.equal(recvTeam.roles[0].effort, 'high')
  assert.equal(!!recvTeam.roles[0].nativeConfigDirty, false, '成功应用选择后清除 dirty')

  // Next round: update to a Windows-only explicit model + effort; the same
  // receiver-side native team/role is resumed, marked dirty and kept, not recreated.
  origin.team(id).roles[0].model = 'global:grok-4.7'
  origin.team(id).roles[0].effort = 'medium'
  const res2 = await receiver.executeRemoteJob(dispatch(origin.team(id).roles[0], 'req-model-sync-0002'))
  assert.equal(res2.teamId, res1.teamId, '同一逻辑团队续聊应复用接收端团队/原生会话')
  assert.equal(fakeCalls.at(-1).model, 'global:grok-4.7')
  assert.equal(fakeCalls.at(-1).provider, 'workbuddy')
  assert.equal(fakeCalls.at(-1).effort, 'medium')
  assert.equal(receiver.team(res1.teamId).roles[0].model, 'global:grok-4.7')

  // Blank means the receiver's WorkBuddy-first automatic policy on Windows.
  origin.team(id).roles[0].model = ''
  origin.team(id).roles[0].effort = 'medium'
  const res3 = await receiver.executeRemoteJob(dispatch(origin.team(id).roles[0], 'req-model-sync-0003'))
  assert.equal(res3.teamId, res1.teamId)
  assert.equal(fakeCalls.at(-1).model, 'global:grok-4.7', '显式 model 为空时选择接收机实际可用的 WorkBuddy 模型')
  assert.equal(fakeCalls.at(-1).provider, 'workbuddy')
  assert.equal(fakeCalls.at(-1).effort, 'medium')

  // A model absent from the receiver's profile fails clearly and does not
  // silently fall back to a guessed provider.
  origin.team(id).roles[0].model = 'mac-only-model-not-on-win'
  await assert.rejects(() => receiver.executeRemoteJob(dispatch(origin.team(id).roles[0], 'req-model-sync-0004')), /不在此设备的 DSH 配置中/)
})
