#!/usr/bin/env node
// A transport-neutral team mailbox. Agents call this executable through their shell tool.
// It only writes to this team's outbox; the Team Pulse backend validates and publishes it.
import { createHmac, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HOME = path.resolve(process.env.TEAM_PULSE_HOME || path.join((await import('node:os')).homedir(), '.dsh', 'team-pulse'))
const teamId = process.env.DSH_TEAM_ID || ''
const me = process.env.DSH_TEAM_AGENT || ''
const key = process.env.DSH_TEAM_MAILBOX_KEY || ''
const dir = path.join(HOME, 'teams', teamId, 'outbox')
const args = process.argv.slice(2)
const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const fail = msg => { console.error('mailbox: ' + msg); process.exit(1) }
if (!/^t[a-z0-9-]+$/i.test(teamId) || !/^r\d+$/.test(me)) fail('仅团队成员可调用：缺少有效的 DSH_TEAM_ID / DSH_TEAM_AGENT')
if (!/^[a-f0-9]{64}$/.test(key)) fail('邮箱运行密钥缺失或无效；请从由 Team Pulse 启动的成员进程调用')
const command = args[0] || 'help'
const limit = Math.max(1, Math.min(100, Number(opt('--limit')) || 20))
const asJson = args.includes('--json')

async function messages() {
  let files = []
  try { files = (await fs.promises.readdir(dir)).filter(x => x.endsWith('.json')) } catch { return [] }
  const out = []
  for (const f of files) {
    try {
      const m = JSON.parse(await fs.promises.readFile(path.join(dir, f), 'utf8'))
      if (m.teamId === teamId && m.text) out.push(m)
    } catch {}
  }
  return out.sort((a, b) => (a.ts || 0) - (b.ts || 0) || String(a.id).localeCompare(String(b.id)))
}
function show(m) {
  const receiver = m.to === 'all' ? '@全体' : '@' + m.to
  const time = new Date(m.ts || Date.now()).toLocaleTimeString('zh-CN', { hour12: false })
  return `[${time}] ${m.fromTitle || m.from} (${m.from}) → ${receiver}\n${m.text}`
}
try {
  if (command === 'send') {
    const to = opt('--to')
    if (!to || !/^(all|r\d+)$/.test(to)) fail('用法：send --to <r1|r2|all> --text "内容"（也可以从 stdin 读内容）')
    let text = opt('--text')
    if (text === undefined) text = await new Promise((resolve, reject) => { let s = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => s += d); process.stdin.on('end', () => resolve(s)); process.stdin.on('error', reject) })
    text = String(text || '').trim()
    if (!text) fail('消息不能为空'); if (text.length > 8000) fail('消息最多 8000 字，请压缩为结论、文件路径和行动请求')
    const ts = Date.now()
    const m = { id: 'm' + randomUUID(), teamId, from: me, fromTitle: process.env.DSH_TEAM_ROLE || me, to, text, ts, round: Number(process.env.DSH_TEAM_ROUND) || 0 }
    m.auth = createHmac('sha256', key).update([m.id, m.teamId, m.from, m.to, m.text, m.ts, m.round].join('\n')).digest('hex')
    await fs.promises.mkdir(dir, { recursive: true })
    const name = `${String(ts).padStart(16, '0')}-${me}-${m.id}.json`
    const temp = path.join(dir, '.' + name + '.tmp')
    await fs.promises.writeFile(temp, JSON.stringify(m), { mode: 0o600 })
    await fs.promises.rename(temp, path.join(dir, name))
    console.log(`已发送 → ${to === 'all' ? '全体成员' : to}（${m.id}）。消息会在下一轮进入对方上下文。`)
  } else if (command === 'inbox') {
    const list = (await messages()).filter(m => m.from !== me && (m.to === me || m.to === 'all')).slice(-limit)
    if (asJson) console.log(JSON.stringify(list, null, 2))
    else console.log(list.length ? list.map(show).join('\n\n') : `你的收件箱（${me}）暂时没有同事消息。`)
  } else if (command === 'history') {
    const list = (await messages()).slice(-limit)
    if (asJson) console.log(JSON.stringify(list, null, 2))
    else console.log(list.length ? list.map(show).join('\n\n') : '团队还没有发言。')
  } else if (command === 'roster') {
    let roster = []
    try { roster = JSON.parse(process.env.DSH_TEAM_ROSTER || '[]') } catch {}
    if (!roster.length) console.log('当前身份：' + me + '；名单未传入本进程，请查看第一轮任务提示。')
    else for (const r of roster) console.log(`${r.id}\t${r.title}\t${r.engine}${r.id === me ? '\t（你）' : ''}`)
  } else if (command === 'whoami') {
    console.log(`team=${teamId} member=${me} role=${process.env.DSH_TEAM_ROLE || ''}`)
  } else {
    console.log('Team Pulse mailbox\n  send --to <rN|all> --text "..."\n  inbox [--limit N] [--json]\n  history [--limit N] [--json]\n  roster\n  whoami')
  }
} catch (e) { fail(e.message || String(e)) }
