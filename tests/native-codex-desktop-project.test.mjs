// Regression for the desktop-visible Codex project binding. A project row in
// the CLI's own database is not proof that Codex desktop lists the project.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { resolveDesktopProject, runNativeCodex } from '../lib/native-codex.js'

const root = '/tmp/team-pulse-desktop-project'
const legacy = { id: 'legacy-cli-only', roots: [{ path: root }], createdAt: 1 }
const canonical = { id: 'desktop-canonical', roots: [{ path: root }], createdAt: 2 }

test('desktop registration waits for and picks the canonical project, not the CLI-only legacy row', async () => {
  let registered = false
  let opens = 0
  const rpc = async method => {
    assert.equal(method, 'project/list')
    return { data: registered ? [legacy, canonical] : [legacy] }
  }
  const id = await resolveDesktopProject(rpc, root, {
    knownLegacyId: legacy.id, verified: false, seen: [legacy], pollMs: 5, timeoutMs: 400,
    register: async () => { opens++; registered = true },
  })
  assert.equal(id, canonical.id)
  assert.equal(opens, 1)
})

test('verified canonical project is reused without opening the desktop again', async () => {
  let opens = 0
  const id = await resolveDesktopProject(async () => { throw new Error('must not list again') }, root, {
    knownLegacyId: canonical.id, verified: true, seen: [legacy, canonical],
    register: async () => { opens++ },
  })
  assert.equal(id, canonical.id)
  assert.equal(opens, 0)
})

test('unregistered project fails explicitly and never labels legacy CLI row as desktop-bound', async () => {
  let opens = 0
  await assert.rejects(resolveDesktopProject(async () => ({ data: [legacy] }), root, {
    knownLegacyId: legacy.id, seen: [legacy], pollMs: 5, timeoutMs: 30,
    register: async () => { opens++ },
  }), /Codex 桌面项目注册未完成/)
  assert.equal(opens, 1)
})

test('a launcher error does not abandon a desktop registration that arrives during the poll window', async () => {
  let canonicalVisible = false
  const timer = setTimeout(() => { canonicalVisible = true }, 20)
  try {
    const id = await resolveDesktopProject(async () => ({
      data: canonicalVisible ? [legacy, canonical] : [legacy],
    }), root, {
      knownLegacyId: legacy.id, seen: [legacy], pollMs: 5, timeoutMs: 300,
      register: async () => { throw new Error('simulated LauncherServices timeout') },
    })
    assert.equal(id, canonical.id)
  } finally { clearTimeout(timer) }
})

const stub = `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
const send = x => console.log(JSON.stringify(x))
const log = x => appendFileSync(process.env.TRACE_FILE, JSON.stringify(x) + '\\n')
let bound = null
let started = false
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line); if (m.id == null) continue
  const reply = result => send({ id: m.id, result })
  log({ method: m.method, params: m.params })
  if (m.method === 'project/list') reply({ data: existsSync(process.env.REGISTER_MARK) ? [{ id: 'legacy-cli-only', roots: [{ path: process.env.TEST_DIR }], createdAt: 1 }, { id: 'desktop-canonical', roots: [{ path: process.env.TEST_DIR }], createdAt: 2 }] : [{ id: 'legacy-cli-only', roots: [{ path: process.env.TEST_DIR }], createdAt: 1 }] })
  else if (m.method === 'project/create') reply({ project: { id: 'must-not-create-phantom' } })
  else if (m.method === 'thread/start' || m.method === 'thread/resume') reply({ thread: { id: 'thread-desktop', projectId: null, source: 'vscode' } })
  else if (m.method === 'thread/metadata/update') { if (process.env.DEFER_BIND && !started) send({ id: m.id, error: { code: -32603, message: 'failed to read thread metadata: invalid thread-store request: no rollout found for thread id' } }); else { bound = m.params.projectId; reply({}) } }
  else if (m.method === 'thread/read') reply({ thread: { id: 'thread-desktop', projectId: process.env.BAD_READBACK ? 'legacy-cli-only' : bound, cwd: process.env.TEST_DIR } })
  else if (m.method === 'thread/list') reply({ data: [] })
  else if (m.method === 'turn/start') {
    started = true
    if (process.env.PROJECT_APPEARS_AT_TURN) writeFileSync(process.env.REGISTER_MARK, 'registered')
    reply({ turn: { id: 'turn-desktop' } })
    send({ method: 'item/completed', params: { threadId: 'thread-desktop', turnId: 'turn-desktop', item: { type: 'agentMessage', text: 'done' } } })
    send({ method: 'turn/completed', params: { threadId: 'thread-desktop', turn: { id: 'turn-desktop', status: 'completed' } } })
  } else reply({})
}
`

test('native Codex registers, binds through thread/metadata/update, reads back, then runs the turn', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tp-codex-desktop-'))
  const trace = path.join(dir, 'trace.jsonl'), mark = path.join(dir, 'registered')
  const cmd = path.join(dir, 'codex.mjs')
  await writeFile(cmd, stub, { mode: 0o700 })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const role = { engine: 'codex', id: 'r2', title: '成员', subagentRuns: 0, nativeProjectId: 'legacy-cli-only' } 
  const team = { id: 'desktop-bind', title: '测试', goal: '真实桌面项目绑定', workspace: dir, roles: [role] }
  let registrations = 0
  const env = { ...process.env, TRACE_FILE: trace, TEST_DIR: dir, REGISTER_MARK: mark }
  const res = await runNativeCodex({ cmd, env, team, role, round: 1, prompt: '做一件事', signal: new AbortController().signal,
    desktopProjects: true, projectPollMs: 5, projectRegisterTimeoutMs: 500,
    registerProject: async () => { registrations++; await writeFile(mark, 'registered') } })
  assert.equal(res.text, 'done')
  assert.equal(registrations, 1)
  assert.equal(role.nativeProjectId, 'desktop-canonical')
  assert.equal(role.nativeProjectVerified, true)
  assert.equal(role.nativeProjectMode, 'desktop-local-project')
  assert.equal(role.nativeWarning, '')
  const calls = (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(calls.some(c => c.method === 'project/create'), false)
  assert.equal(calls.find(c => c.method === 'thread/start')?.params.projectId, 'desktop-canonical')
  const bind = calls.find(c => c.method === 'thread/metadata/update')
  assert.deepEqual(bind?.params, { threadId: 'thread-desktop', projectId: 'desktop-canonical' })
  assert.equal(calls.some(c => c.method === 'thread/read'), true)
  assert.equal(calls.find(c => c.method === 'turn/start')?.params.threadId, 'thread-desktop')
})

test('new thread defers the expected no-rollout bind error, then confirms the project once the turn starts', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tp-codex-desktop-new-'))
  const trace = path.join(dir, 'trace.jsonl'), mark = path.join(dir, 'registered')
  const cmd = path.join(dir, 'codex.mjs')
  await writeFile(cmd, stub, { mode: 0o700 })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const role = { engine: 'codex', id: 'r2', title: '成员', subagentRuns: 0, nativeProjectId: 'legacy-cli-only' }
  const team = { id: 'desktop-new', title: '测试', goal: '新线程启动后确认绑定', workspace: dir, roles: [role] }
  const env = { ...process.env, TRACE_FILE: trace, TEST_DIR: dir, REGISTER_MARK: mark, DEFER_BIND: '1' }
  const res = await runNativeCodex({ cmd, env, team, role, round: 1, prompt: '做一件事', signal: new AbortController().signal,
    desktopProjects: true, projectPollMs: 5, projectRegisterTimeoutMs: 500, registerProject: async () => { await writeFile(mark, 'registered') } })
  assert.equal(res.text, 'done')
  assert.equal(role.nativeProjectId, 'desktop-canonical')
  assert.equal(role.nativeProjectVerified, true)
  assert.equal(role.nativeProjectWarning, '')
  assert.equal(role.nativeWarning, '')
  const calls = (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse)
  const startAt = calls.findIndex(c => c.method === 'turn/start')
  const boundAt = calls.findLastIndex(c => c.method === 'thread/metadata/update' && c.params.projectId === 'desktop-canonical')
  assert.ok(boundAt > startAt, 'successful metadata update must happen after the first turn creates the rollout')
})

test('failed project read-back is visible and never reported as verified', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tp-codex-desktop-red-'))
  const trace = path.join(dir, 'trace.jsonl'), mark = path.join(dir, 'registered')
  const cmd = path.join(dir, 'codex.mjs')
  await writeFile(cmd, stub, { mode: 0o700 })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const role = { engine: 'codex', id: 'r2', title: '成员', subagentRuns: 0, nativeProjectId: 'legacy-cli-only' } 
  const team = { id: 'desktop-bind-red', title: '测试', goal: '拒绝假通过', workspace: dir, roles: [role] }
  const env = { ...process.env, TRACE_FILE: trace, TEST_DIR: dir, REGISTER_MARK: mark, BAD_READBACK: '1' }
  const res = await runNativeCodex({ cmd, env, team, role, round: 1, prompt: '做一件事', signal: new AbortController().signal,
    desktopProjects: true, projectPollMs: 5, projectRegisterTimeoutMs: 500, registerProject: async () => { await writeFile(mark, 'registered') } })
  assert.equal(res.text, 'done')
  assert.equal(role.nativeProjectId, null)
  assert.equal(role.nativeProjectVerified, false)
  assert.equal(role.nativeProjectMode, 'unbound')
  assert.match(role.nativeWarning, /回读的线程归属与目标项目不一致/)
})

test('project appearing after the initial lookup is recovered after turn start and clears the stale warning', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tp-codex-desktop-late-'))
  const trace = path.join(dir, 'trace.jsonl'), mark = path.join(dir, 'registered')
  const cmd = path.join(dir, 'codex.mjs')
  await writeFile(cmd, stub, { mode: 0o700 })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const role = { engine: 'codex', id: 'r2', title: '成员', subagentRuns: 0, nativeProjectId: 'legacy-cli-only' }
  const team = { id: 'desktop-late', title: '测试', goal: '迟到的桌面项目也能自动归属', workspace: dir, roles: [role] }
  const env = { ...process.env, TRACE_FILE: trace, TEST_DIR: dir, REGISTER_MARK: mark, PROJECT_APPEARS_AT_TURN: '1' }
  const progress = []
  const res = await runNativeCodex({ cmd, env, team, role, round: 1, prompt: '做一件事', signal: new AbortController().signal,
    desktopProjects: true, projectPollMs: 5, projectRegisterTimeoutMs: 30,
    registerProject: async () => { throw new Error('simulated LauncherServices timeout') },
    onChange: () => { if (role.nativeProjectWarning) progress.push(role.nativeProjectWarning) } })
  assert.equal(res.text, 'done')
  assert.ok(progress.some(message => /Codex 桌面项目注册未完成/.test(message)), 'the initial lookup must report its failure instead of pretending to bind')
  assert.equal(role.nativeProjectId, 'desktop-canonical')
  assert.equal(role.nativeProjectVerified, true)
  assert.equal(role.nativeProjectMode, 'desktop-local-project')
  assert.equal(role.nativeProjectWarning, '')
  assert.equal(role.nativeWarning, '')
  assert.equal(role.nativeLegacyProjectId, undefined)
  const calls = (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(calls.find(c => c.method === 'project/create'), undefined)
  assert.equal(calls.find(c => c.method === 'thread/start')?.params.projectId, undefined)
  const startAt = calls.findIndex(c => c.method === 'turn/start')
  const boundAt = calls.findLastIndex(c => c.method === 'thread/metadata/update' && c.params.projectId === 'desktop-canonical')
  assert.ok(boundAt > startAt, 'late project discovery must bind the already-created native thread')
})
