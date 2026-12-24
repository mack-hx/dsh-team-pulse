// Unattended Team Pulse-owned native DSH sessions must not inherit interactive Ask prompts.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { NativeDsh } from '../lib/native-dsh.js'

async function fixture(t, { catalog = { options: [{ value: 'workspace-write' }, { value: 'danger-full-access' }] }, selected = 'danger-full-access' } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tp-dsh-perm-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const seen = new Map()
  let submitted = false, polls = 0
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk
    const rpc = JSON.parse(body); seen.set(rpc.method, rpc.payload)
    let value = {}
    if (rpc.method === 'session/list') value = { items: [{ sessionId: 'session-owned', cwd: dir }] }
    else if (rpc.method === 'permissionPresets/catalog') value = catalog
    else if (rpc.method === 'permissionPresets/set') value = { currentValue: selected }
    else if (rpc.method === 'session/state') {
      if (!submitted) value = { running: false, cursor: 1, queue: [], pendingInput: [] }
      else value = ++polls === 1 ? { running: true, cursor: 2, queue: [], pendingInput: [] } : { running: false, cursor: 3, queue: [], pendingInput: [] }
    } else if (rpc.method === 'session/events') value = { records: [
      { type: 'event', event: { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'DONE' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 3, data: { reason: 'completed' } } },
    ] }
    else if (rpc.method === 'session/prompt') { submitted = true; value = { accepted: true } }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ rpcId: rpc.rpcId, result: { ok: true, value } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const dsh = new NativeDsh({ port: server.address().port, token: 'fixture', home: '/nonexistent-for-permission-test' })
  return { dsh, dir, seen }
}

test('native run selects full access for this owned session before its first prompt', async t => {
  const { dsh, dir, seen } = await fixture(t)
  const order = []
  const originalRpc = dsh.rpc.bind(dsh)
  dsh.rpc = async (method, payload, options) => { order.push(method); return originalRpc(method, payload, options) }
  const result = await dsh.run({ nativeSessionId: 'session-owned', workspace: dir, roleTitle: '成员', prompt: 'work', applySelection: false, provider: 'fixture', model: '' }, { timeoutMs: 0 })
  assert.equal(result.text, 'DONE')
  assert.equal(result.meta.autonomousPermissions, true)
  assert.deepEqual(seen.get('permissionPresets/catalog'), { args: {} })
  assert.deepEqual(seen.get('permissionPresets/set'), { args: { request: { sessionId: 'session-owned', preset: 'danger-full-access' } } })
  assert.ok(order.indexOf('permissionPresets/set') > order.indexOf('session/list'))
  assert.ok(order.indexOf('permissionPresets/set') < order.indexOf('session/prompt'))
})

test('older native host without catalog still runs and reports the policy was not confirmed', async t => {
  const { dsh, dir, seen } = await fixture(t, { catalog: {} })
  const result = await dsh.run({ nativeSessionId: 'session-owned', workspace: dir, roleTitle: '成员', prompt: 'work', applySelection: false, provider: 'fixture', model: '' }, { timeoutMs: 0 })
  assert.equal(result.text, 'DONE')
  assert.equal(result.meta.autonomousPermissions, false)
  assert.equal(seen.has('permissionPresets/set'), false)
})

test('known full-access preset but unconfirmed result is a hard setup failure, not success', async t => {
  const { dsh } = await fixture(t, { selected: 'workspace-write' })
  await assert.rejects(() => dsh.ensureAutonomousPermissions('session-owned'), /权限设置未生效/)
})
