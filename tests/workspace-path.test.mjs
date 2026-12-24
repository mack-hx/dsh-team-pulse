import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createWorkspaceResolver, canonicalPath } from '../lib/workspace-path.js'
import { TeamPulse } from '../lib/orchestrator.js'

const UNC = '\\\\nas.example\\moving\\work'

/** Deterministic Windows filesystem double: Z:\work does not exist, Z:\ is the share. */
function fakeWindows(extraDirs = []) {
  const dirs = new Set([UNC, UNC + '\\01_code', UNC + '\\01_code\\pulse', 'D:\\projects', 'C:\\Users\\tester', ...extraDirs])
  const existsSync = p => {
    const s = String(p).replace(/[\\/]+$/, '')
    return dirs.has(s) || /^[A-Za-z]:$/.test(s)
  }
  const statSync = p => {
    if (!existsSync(p)) throw Object.assign(new Error('ENOENT ' + p), { code: 'ENOENT' })
    return { isDirectory: () => true }
  }
  return {
    platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, home: 'C:\\Users\\tester',
    existsSync, statSync,
    realpathNative: p => { if (!existsSync(p) && !String(p).endsWith('\\')) throw new Error('not found'); return p },
    realpath: p => p,
    // Same persistent HKCU\Network mapping as the real machine.
    driveRemote: drive => /^[zZ]$/.test(drive) ? UNC : '',
  }
}

test('Windows blank workspace defaults to the UNC share even when Z:\\work is absent', () => {
  const r = createWorkspaceResolver(fakeWindows())
  assert.equal(r.defaultShared(), UNC)
  assert.equal(r.resolve(''), UNC)
  assert.equal(r.validate(''), UNC)
  assert.equal(r.mapDrive('Z:\\work'), UNC + '\\work')
  assert.equal(r.mapDrive('Z:\\01_code\\pulse'), UNC + '\\01_code\\pulse')
  // Both Z:\new (nonexistent) and Z:\01_code (exists) map to the share.
  assert.equal(r.canonical('Z:\\01_code\\pulse'), UNC + '\\01_code\\pulse')
  assert.equal(r.same('Z:\\01_code\\pulse', UNC + '\\01_code\\pulse'), true)
  assert.equal(r.same('Z:\\01_code\\pulse', UNC + '\\01_code\\other'), false)
})

test('shared root is a valid project default, normal drive roots/home are not', () => {
  const r = createWorkspaceResolver(fakeWindows())
  assert.doesNotThrow(() => r.validate(UNC))
  assert.doesNotThrow(() => r.validate('Z:\\01_code\\pulse'))
  assert.doesNotThrow(() => r.validate('D:\\projects'))
  assert.equal(r.validate('Z:\\01_code\\pulse'), UNC + '\\01_code\\pulse')
  assert.throws(() => r.validate('C:\\Users\\tester'), /不要直接在主目录或磁盘根目录/)
  assert.throws(() => r.validate('C:\\'), /不要直接在主目录或磁盘根目录/)
  // Z:\ is the root of the mapped shared drive, not a local disk root.
  assert.equal(r.validate('Z:\\'), UNC)
  assert.throws(() => r.validate('D:\\'), /不要直接在主目录或磁盘根目录/)
  assert.throws(() => r.validate('Z:\\work'), /工作目录不存在/)
  assert.throws(() => r.validate('/Users/me/work'), /工作目录不存在/)
})

test('an unmapped Windows drive never falls back to the process CWD or home', () => {
  const opts = fakeWindows(); opts.driveRemote = () => ''
  const r = createWorkspaceResolver(opts)
  assert.equal(r.mapDrive('Z:\\work'), '')
  assert.throws(() => r.validate('Z:\\01_code'), /工作目录不存在/)
  assert.equal(r.resolve('Z:\\01_code'), 'Z:\\01_code')
})

test('no available share is an explicit error, never C:\\', () => {
  const opts = fakeWindows(); opts.driveRemote = () => ''
  const r = createWorkspaceResolver(opts)
  assert.throws(() => r.resolve(''), /未找到可用的默认共享工作区/)
})

test('POSIX resolver is untouched by Windows drive logic', () => {
  const dirs = new Set(['/Volumes/Moving/work', '/Volumes/Moving/work/01_code'])
  const r = createWorkspaceResolver({ platform: 'darwin', home: '/Users/tester', env: {},
    existsSync: p => dirs.has(p), statSync: p => ({ isDirectory: () => dirs.has(p) }),
    realpathNative: p => p, realpath: p => p })
  assert.equal(r.defaultShared(), '')
  assert.equal(r.validate('/Volumes/Moving/work/01_code'), '/Volumes/Moving/work/01_code')
  assert.equal(r.same('/Volumes/Moving/work/01_code', '/Volumes/Moving/work/01_code/'), true)
  assert.throws(() => r.validate(''), /请填写一个明确的项目工作目录/)
})

async function settle(tp, id, timeout = 5000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    const team = tp.state.teams.find(t => t.id === id)
    if (team && !tp.runs.has(id) && !tp.pendingRuns.has(id) && team.status !== 'running' && team.status !== 'idle') return team
    await new Promise(r => setTimeout(r, 30))
  }
  throw new Error('team did not settle: ' + id)
}

test('real TeamPulse on this Windows host: default shared root, validation, persistence', { skip: process.platform !== 'win32' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-ws-real-'))
  try {
    const root = fs.realpathSync.native('C:\\')
    const tp = new TeamPulse({ home })
    assert.equal(tp.defaultWorkspace(), UNC_REAL())
    assert.equal(tp.validateLocalWorkspace(''), UNC_REAL())
    assert.throws(() => tp.validateLocalWorkspace('C:\\'), /不要直接在主目录或磁盘根目录/)
    assert.throws(() => tp.validateLocalWorkspace(os.homedir()), /不要直接在主目录或磁盘根目录/)
    assert.throws(() => tp.validateLocalWorkspace('/work'), /不存在|POSIX/)
    const sharedProject = path.win32.join(UNC_REAL(), '01_code', 'dsh-team-pulse')
    if (!fs.existsSync(sharedProject)) return
    const first = tp.createTeam({ title: 'ws-real', goal: 'workspace persistence probe', roles: [{ id: 'r1', title: 'A', engine: 'echo' }, { id: 'r2', title: 'B', engine: 'echo' }] })
    const team = await settle(tp, first.activeTeamId)
    assert.equal(team.workspace, UNC_REAL())
    assert.equal(team.roles[0].workspace, UNC_REAL())
    const res = tp.updateWorkspace(team.id, 'Z:\\01_code\\dsh-team-pulse', 'r1')
    assert.equal(res.workspace, sharedProject)
    assert.equal(team.roles[0].workspace, sharedProject)
    assert.equal(team.roles[1].workspace, UNC_REAL())
    tp.updateWorkspace(team.id, sharedProject, 'r2')
    assert.equal(tp.sameWorkspace(team.roles[0].workspace, team.roles[1].workspace), true)
    assert.equal(team.roles[0].workspace, team.roles[1].workspace)
    const reloaded = new TeamPulse({ home })
    const persisted = reloaded.state.teams.find(t => t.id === team.id)
    assert.equal(persisted.workspace, UNC_REAL())
    assert.equal(persisted.roles[0].workspace, sharedProject)
    assert.equal(persisted.roles[1].workspace, sharedProject)
    reloaded.updateWorkspace(team.id, UNC_REAL(), '')
    assert.equal(persisted.workspace, UNC_REAL())
    assert.equal(persisted.roles[0].workspace, UNC_REAL())
    assert.equal(new TeamPulse({ home }).state.teams.find(t => t.id === team.id).roles[1].workspace, UNC_REAL())
    assert.ok(root)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

function UNC_REAL() {
  const r = createWorkspaceResolver()
  return r.defaultShared()
}

test('native DSH runner receives the role directory, not the team directory', { skip: process.platform !== 'win32' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-ws-native-'))
  try {
    const sharedProject = path.win32.join(UNC_REAL(), '01_code', 'dsh-team-pulse')
    const sharedParent = path.win32.join(UNC_REAL(), '01_code')
    if (!fs.existsSync(sharedProject)) return
    const tp = new TeamPulse({ home })
    const calls = []
    tp.setNativeRunner(async (input, opts) => {
      calls.push({ id: input.roleId, workspace: input.workspace })
      assert.equal(opts.timeoutMs, 0)
      opts.onSession('native-probe-' + input.roleId)
      opts.onText('native probe DONE')
      return { text: 'native probe DONE\nTEAM_STATUS: DONE', meta: {} }
    })
    const first = tp.createTeam({ title: 'native-ws', goal: 'native runner workspace probe', roles: [
      { id: 'r1', title: 'A', engine: 'dsh', workspace: sharedParent },
      { id: 'r2', title: 'B', engine: 'dsh', workspace: sharedProject },
    ] })
    const team = await settle(tp, first.activeTeamId)
    assert.deepEqual(calls.sort((a, b) => a.id.localeCompare(b.id)).map(c => [c.id, c.workspace]), [['r1', sharedParent], ['r2', sharedProject]])
    for (const role of team.roles) {
      assert.equal(role.status, 'done')
      assert.match(role.lastOutput, /native probe DONE/)
      assert.equal(role.nativeWorkspace, role.workspace)
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('remote members keep their own path while local members can be changed independently', { skip: process.platform !== 'win32' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-ws-remote-'))
  try {
    const sharedProject = path.win32.join(UNC_REAL(), '01_code', 'dsh-team-pulse')
    if (!fs.existsSync(sharedProject)) return
    const tp = new TeamPulse({ home })
    tp.setRemoteRunner(async req => ({ text: 'remote probe DONE\nTEAM_STATUS: DONE', workspace: req.workspace }))
    const first = tp.createTeam({ title: 'mixed-ws', goal: 'mixed workspace probe', roles: [
      { id: 'r1', title: 'Win local', engine: 'echo' },
      { id: 'r2', title: 'Mac remote', engine: 'echo', peerId: 'peer-mac-1234', remoteWorkspace: '/Volumes/Moving/work' },
    ] })
    const team = await settle(tp, first.activeTeamId)
    assert.equal(team.roles[1].workspace, undefined)
    assert.equal(team.roles[1].remoteWorkspace, '/Volumes/Moving/work')
    tp.updateWorkspace(team.id, 'Z:\\01_code\\dsh-team-pulse', 'r1')
    assert.equal(team.roles[0].workspace, sharedProject)
    assert.equal(team.workspace, UNC_REAL())
    assert.equal(team.roles[1].remoteWorkspace, '/Volumes/Moving/work')
    tp.updateWorkspace(team.id, '/Volumes/Moving/work/01_code/dsh-team-pulse', 'r2')
    assert.equal(team.roles[1].remoteWorkspace, '/Volumes/Moving/work/01_code/dsh-team-pulse')
    assert.equal(team.roles[0].workspace, sharedProject)
    const reloaded = new TeamPulse({ home }).state.teams.find(t => t.id === team.id)
    assert.equal(reloaded.roles[0].workspace, sharedProject)
    assert.equal(reloaded.roles[1].remoteWorkspace, '/Volumes/Moving/work/01_code/dsh-team-pulse')
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})
