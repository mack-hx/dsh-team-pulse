// Read-only native DSH reconciliation: never prompt/steer/cancel the user's visible session.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { NativeDsh } from '../lib/native-dsh.js'

async function harness(t, { state, records }) {
  const methods = []
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const rpc = JSON.parse(body)
    methods.push(rpc.method)
    const value = rpc.method === 'session/state' ? state : rpc.method === 'session/events' ? { records } : {}
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ rpcId: rpc.rpcId, result: { ok: true, value } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const port = server.address().port
  const dsh = new NativeDsh({ port, token: 'fixture-token', home: '/nonexistent-dsh-home-for-test' })
  return { dsh, methods, port }
}

test('inspectSession reconciles a user-continued native turn using only state/events', async t => {
  const records = [
    { type: 'event', event: { type: 'assistant/message', seq: 10, data: { message: { content: [{ type: 'text', text: '用户手动继续后的完成结果' }] } } } },
    { type: 'event', event: { type: 'tool/call', seq: 11, data: { name: 'subagent', callId: 'c1' } } },
    { type: 'event', event: { type: 'turn/end', seq: 12, data: { reason: { kind: 'completed' } } } },
  ]
  const { dsh, methods } = await harness(t, { state: { running: false, cursor: 12, queue: [], pendingInput: [] }, records })
  const r = await dsh.inspectSession('session-user', { afterSeq: 9 })
  assert.equal(r.idle, true)
  assert.equal(r.running, false)
  assert.equal(r.report, '用户手动继续后的完成结果')
  assert.equal(r.endEvent.seq, 12)
  assert.equal(r.endEvent.reason, 'completed')
  assert.equal(r.subagentRuns, 1)
  assert.equal(r.maxSeq, 12)
  assert.deepEqual([...new Set(methods)].sort(), ['session/events', 'session/state'])
  assert.equal(methods.some(m => /prompt|steer|cancel|selectModel/.test(m)), false, 'must not interfere with the user-visible session')
})

test('inspectSession reports a running manual turn without injecting another turn', async t => {
  const { dsh, methods } = await harness(t, {
    state: { running: true, cursor: 5, queue: [{ id: 'q' }], pendingInput: [] },
    records: [{ type: 'event', event: { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: 'partial' }] } } } }],
  })
  const r = await dsh.inspectSession('session-busy', { afterSeq: 5 })
  assert.equal(r.idle, false)
  assert.equal(r.running, true)
  assert.equal(r.queue, 1)
  assert.equal(r.report, '')
  assert.equal(methods.some(m => /prompt|steer|cancel/.test(m)), false)
})

test('run saves its observed cursor through onCursor and returns it for later reconciliation', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const pathMod = (await import('node:path')).default
  const dir = await mkdtemp(pathMod.join(tmpdir(), 'tp-dsh-run-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let submitted = false, polls = 0
  const records = [
    { type: 'event', event: { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: 'native report' }] } } } },
    { type: 'event', event: { type: 'turn/end', seq: 4, data: { reason: 'completed' } } },
  ]
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c
    const rpc = JSON.parse(body); let value = {}
    if (rpc.method === 'session/list') value = { items: [{ sessionId: 'session-abc', cwd: dir }] }
    else if (rpc.method === 'session/state') {
      if (!submitted) value = { running: false, cursor: 2, queue: [], pendingInput: [] }
      else { polls++; value = polls === 1 ? { running: true, cursor: 3, queue: [], pendingInput: [] } : { running: false, cursor: 4, queue: [], pendingInput: [] } }
    } else if (rpc.method === 'session/events') value = { records }
    else if (rpc.method === 'session/prompt') { submitted = true; value = { accepted: true } }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ rpcId: rpc.rpcId, result: { ok: true, value } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const dsh = new NativeDsh({ port: server.address().port, token: 'fixture-token', home: '/nonexistent-dsh-home-for-test' })
  const cursors = []
  const res = await dsh.run({ nativeSessionId: 'session-abc', workspace: dir, roleTitle: '成员', prompt: 'do', applySelection: false }, { timeoutMs: 0, onCursor: (id, seq) => cursors.push([id, seq]) })
  assert.equal(res.text, 'native report')
  assert.equal(res.meta.nativeCursor, 4)
  assert.deepEqual(cursors, [['session-abc', 2], ['session-abc', 4]])
  assert.ok(polls >= 2)
})
