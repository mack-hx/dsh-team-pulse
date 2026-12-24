// Exercise the orchestrator → stdio adapter with a disposable protocol peer.
// No account, Codex installation, or network access is used by these tests.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { TeamPulse, MAILBOX } from '../lib/orchestrator.js'
import { runNativeCodex } from '../lib/native-codex.js'

const stub = `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync, readFileSync } from 'node:fs'
const send = x => console.log(JSON.stringify(x))
const threadId = 'session'
let ran = false
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  const reply = result => send({id, result})
  const item = data => send({method:'item/completed',params:{threadId, turnId:'turn', item:data}})
  const trace = x => appendFileSync('events', JSON.stringify(x)+'\\n')
  trace({method, goal:params?.name, threadId:params?.threadId})
  if (method==='initialized') continue
  if (method==='project/list') reply({data:[{id:'project',roots:[{path:process.cwd()}]}]})
  else if (method==='thread/start'||method==='thread/resume') {
    trace({project:params.projectId,cwd:params.cwd,ephemeral:params.ephemeral})
    reply({thread:{id:threadId,projectId:'project',source:'vscode'}})
  } else if (method==='thread/list') {
    const data=[{id:'previous',parentThreadId:threadId}]
    if (ran) data.push({id:'new',parentThreadId:threadId},{id:'grandchild',parentThreadId:'new'})
    reply({data})
  } else if (method==='turn/start') {
    ran = true
    const text = params.input[0].text
    if (text.includes('mail-')) {
      const file = text.split('"')[1]
      trace({safe:!text.includes(process.env.DSH_TEAM_MAILBOX_KEY), launcher:readFileSync(file,'utf8').includes(process.env.DSH_TEAM_MAILBOX_KEY)})
    }
    reply({turn:{id:'turn'}})
    item({type:'collabAgentToolCall',tool:'wait',status:'completed',receiverThreadIds:['ignored']})
    item({type:'collabAgentToolCall',tool:'spawnAgent',status:'failed',receiverThreadIds:['failed']})
    item({type:'collabAgentToolCall',tool:'spawnAgent',status:'completed',receiverThreadIds:['new']})
    item({type:'subAgentActivity',kind:'started',agentThreadId:'new'})
    item({type:'agentMessage',text:'report'})
    if (text==='hang') continue
    send({method:'turn/completed',params:{threadId,turn:{id:'turn',status:'completed'}}})
  } else reply({})
}
`
const options = { skip: process.platform === 'win32' ? 'requires POSIX executable fixture' : false }
async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tp-codex-'))
  const cmd = path.join(dir, 'codex.mjs')
  await writeFile(cmd, stub, { mode: 0o700 })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const role = { engine: 'codex', id: 'r2', title: '成员', subagentRuns: 0 }
  const team = { id:'tstub', title:'测试', goal:'初始', workspace:dir, roles:[role] }
  const events = async () => (await readFile(path.join(dir, 'events'), 'utf8')).trim().split('\n').map(s => JSON.parse(s))
  return { cmd, dir, team, role, events }
}

test('Codex integrates through spawnAdapter, resumes the project, rotates mailbox and deduplicates descendants', options, async t => {
  const { cmd, dir, team, role, events } = await setup(t)
  const old = process.env.TEAM_PULSE_CODEX_BIN
  process.env.TEAM_PULSE_CODEX_BIN = cmd
  t.after(() => { if (old === undefined) delete process.env.TEAM_PULSE_CODEX_BIN; else process.env.TEAM_PULSE_CODEX_BIN = old })
  const tp = new TeamPulse({ home: path.join(dir, 'home') })
  for (const round of [1, 2]) {
    team.goal = '目标' + round
    const result = await tp.runAdapter(team, role, round, new AbortController().signal, () => {}, 'node "' + MAILBOX + '" inbox')
    assert.equal(result.text, 'report')
    assert.equal(result.meta.subagentRuns, 2)
    assert.equal(role.nativeSessionId, 'session')
    assert.equal(role.nativeProjectId, 'project')
    assert.equal((await readdir(tp.teamDir(team))).some(n => n.startsWith('mail-')), false)
  }
  const log = await events()
  assert.equal(log.filter(e => e.method === 'thread/start').length, 1)
  assert.equal(log.filter(e => e.method === 'thread/resume' && e.threadId === 'session').length, 1)
  assert.ok(log.some(e => e.goal?.includes('目标2')))
  assert.equal(log.filter(e => e.safe && e.launcher).length, 2)
  assert.ok(log.some(e => e.project === 'project' && e.ephemeral === false))
  assert.equal(role.subagentRuns, 4)
})

test('Codex manual stop interrupts a pending turn without a task deadline', options, async t => {
  const { cmd, team, role, events } = await setup(t)
  const control = new AbortController()
  await assert.rejects(runNativeCodex({ cmd, team, role, round: 1, prompt: 'hang', signal: control.signal,
    onText: () => control.abort() }), { name: 'AbortError' })
  for (let i = 0; i < 100; i++) {
    if ((await events()).some(e => e.method === 'turn/interrupt')) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('turn/interrupt was not received')
})
