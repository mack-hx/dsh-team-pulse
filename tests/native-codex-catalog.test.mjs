// Real Codex model/effort catalog and project back-fill for resumed/old threads.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readCodexCatalog, applyCodexCatalog } from '../lib/codex-catalog.js'
import { runNativeCodex } from '../lib/native-codex.js'

test('Codex catalog exposes the CLI cache verbatim, including ultra/persistent and per-model defaults', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tp-codex-cat-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, 'models_cache.json'), JSON.stringify({
    fetched_at: '2026-12-24T13:51:10Z',
    models: [
      { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', default_reasoning_level: 'low',
        supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map(effort => ({ effort })), visibility: 'list' },
      { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', default_reasoning_level: 'medium',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'max' }], visibility: 'list' },
      { slug: 'secret-hidden', display_name: 'Hidden', default_reasoning_level: 'low',
        supported_reasoning_levels: [{ effort: 'low' }], visibility: 'hide' },
    ],
  }))
  const c = readCodexCatalog({ env: { CODEX_HOME: dir } })
  assert.equal(c.source, 'codex-models-cache')
  assert.deepEqual(c.models.map(m => m.value), ['gpt-6.3-astra', 'gpt-6-luna'])
  assert.deepEqual(c.models[0].efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
  assert.equal(c.models[0].defaultEffort, 'low')
  assert.equal(c.models[1].defaultEffort, 'medium')
  assert.deepEqual(c.hidden.map(m => m.value), ['secret-hidden'])
  const engines = applyCodexCatalog([{ id: 'codex', models: [{ value: '' }] }], { env: { CODEX_HOME: dir } })
  assert.equal(engines[0].models[0].value, '')
  assert.ok(engines[0].models[0].efforts.includes('ultra'))
  assert.equal(engines[0].models.find(m => m.value === 'gpt-6-luna').defaultEffort, 'medium')
  assert.equal(engines[0].models.some(m => m.value === 'secret-hidden'), false)
})

const stub = `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const send = x => console.log(JSON.stringify(x))
const log = x => appendFileSync(process.env.TRACE_FILE, JSON.stringify(x) + '\\n')
let boundProject = null
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line); if (m.id == null) continue
  const reply = result => send({ id: m.id, result })
  log({ method: m.method, params: m.params })
  if (m.method === 'project/list') reply({ data: [] })
  else if (m.method === 'project/create') reply({ project: { id: 'p-new' } })
  else if (m.method === 'thread/start' || m.method === 'thread/resume') reply({ thread: { id: 'thread-no-project', projectId: null, source: 'user' } })
  else if (m.method === 'thread/metadata/update') { boundProject = m.params.projectId; reply({}) }
  else if (m.method === 'thread/read') reply({ thread: { id: 'thread-no-project', projectId: boundProject, cwd: process.cwd() } })
  else if (m.method === 'thread/list') reply({ data: [] })
  else if (m.method === 'turn/start') {
    reply({ turn: { id: 'turn-1' } })
    send({ method: 'item/completed', params: { threadId: 'thread-no-project', turnId: 'turn-1', item: { type: 'agentMessage', text: 'done' } } })
    send({ method: 'turn/completed', params: { threadId: 'thread-no-project', turn: { id: 'turn-1', status: 'completed' } } })
  } else reply({})
}
`
test('Codex binds a thread that has no project back to the project of its real cwd', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tp-codex-bind-'))
  const trace = path.join(dir, 'trace.jsonl')
  const cmd = path.join(dir, 'codex.mjs')
  await writeFile(cmd, stub, { mode: 0o700 })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const role = { engine: 'codex', id: 'r2', title: '成员', subagentRuns: 0 }
  const team = { id: 'bind', title: '测试', goal: '绑定', workspace: dir, roles: [role] }
  const res = await runNativeCodex({ cmd, env: { ...process.env, TRACE_FILE: trace }, team, role, round: 1, prompt: '做一件事', signal: new AbortController().signal })
  assert.equal(res.text, 'done')
  assert.equal(role.nativeProjectId, 'p-new')
  assert.equal(role.nativeProjectVerified, false)
  assert.equal(role.nativeProjectMode, 'app-server-project')
  const calls = (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.ok(calls.some(c => c.method === 'thread/start' && c.params.projectId === 'p-new'))
  const bind = calls.find(c => c.method === 'thread/metadata/update')
  assert.equal(bind?.params.threadId, 'thread-no-project')
  assert.equal(bind?.params.projectId, 'p-new')
})
