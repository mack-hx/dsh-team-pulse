import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TeamPulse, buildEngineCatalog, providerPriority } from '../lib/orchestrator.js'

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'team-pulse-model-policy-'))
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} })

const HOST = {
  providers: {
    deepseek: { models: [{ id: 'ds-official', reasoningEfforts: ['low', 'high'] }] },
    aliyun: { models: [{ id: 'ali-max', reasoningEfforts: ['low', 'high'] }] },
    workbuddy: { models: [{ id: 'wb-fast', reasoningEfforts: ['low', 'high'] }] },
  },
  defaultSelection: { provider: 'deepseek', model: 'ds-official', reasoningEffort: 'high' },
}

test('成本优先级：自动默认与故障切换顺序 WorkBuddy → Aliyun，官方 DeepSeek 不自动使用', () => {
  assert.equal(providerPriority('workbuddy'), 0)
  assert.equal(providerPriority('aly-mgc'), 1)
  assert.equal(providerPriority('aliyun'), 1)
  assert.equal(providerPriority('deepseek'), 3)

  const dsh = buildEngineCatalog(HOST).find(e => e.id === 'dsh')
  assert.equal(dsh.models[0].defaultProvider, 'workbuddy', '即使宿主原默认写的是官方 DeepSeek，自动默认仍是 WorkBuddy')
  assert.equal(dsh.models[0].defaultModel, 'wb-fast')

  const tp = new TeamPulse({ home: path.join(tmp, 'rank'), hostModelConfig: HOST })
  assert.deepEqual(tp.defaultDshSelection(), { model: 'wb-fast', provider: 'workbuddy' })
  assert.deepEqual(tp.retryModelPlans({ engine: 'dsh', model: 'wb-fast', peerId: '' }).map(x => x.model), ['wb-fast', 'ali-max'])
  assert.equal(tp.retryModelPlans({ engine: 'dsh', model: 'wb-fast', peerId: '' }).some(x => x.model === 'ds-official'), false)
})

test('用户明确选官方 DeepSeek：保持为首选且先重试它，耗尽后只切到非官方模型', () => {
  const tp = new TeamPulse({ home: path.join(tmp, 'explicit'), hostModelConfig: HOST })
  const workspace = path.join(tmp, 'ws'); fs.mkdirSync(workspace, { recursive: true })
  const s = tp.createTeam({ goal: '明确指定才可用官方模型', workspace, roles: [{ title: '显式成员', engine: 'dsh', model: 'ds-official', effort: 'high' }] })
  const role = tp.team(s.activeTeamId).roles[0]
  assert.equal(role.model, 'ds-official')
  assert.equal(role.effort, 'high')
  assert.deepEqual(tp.resolveDshSelection(role), { model: 'ds-official', provider: 'deepseek' })
  assert.deepEqual(tp.retryModelPlans(role).map(x => x.model), ['ds-official', 'wb-fast', 'ali-max'])
  tp.stop(s.activeTeamId)
})

test('新成员未显式选模型：实际原生调用仍应用 WorkBuddy 自动选择，不沿用旧会话或宿主官方默认', async () => {
  const tp = new TeamPulse({ home: path.join(tmp, 'native'), hostModelConfig: HOST })
  const workspace = path.join(tmp, 'native-ws'); fs.mkdirSync(workspace, { recursive: true })
  const calls = []
  tp.setNativeRunner(async (input, options) => {
    calls.push({ model: input.model, provider: input.provider, applySelection: input.applySelection, effort: input.effort })
    options.onSession?.('session-policy-fixture')
    return { text: '模型策略调用完成。\nTEAM_STATUS: DONE', meta: { native: true } }
  })
  tp.createTeam({ goal: '自动用免费额度', workspace, roles: [{ title: '默认成员', engine: 'dsh', effort: 'low' }] })
  const started = Date.now()
  while (!calls.length && Date.now() - started < 3000) await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(calls[0], { model: 'wb-fast', provider: 'workbuddy', applySelection: true, effort: 'low' })
  const id = tp.active().id
  const until = Date.now() + 3000
  while (!['completed', 'error', 'stopped'].includes(tp.team(id).status) && Date.now() < until) await new Promise(r => setTimeout(r, 20))
  tp.stop(id)
})
