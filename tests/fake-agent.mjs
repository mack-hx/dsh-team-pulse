// Deterministic local external CLI used by tests. It is not a model and makes no network calls.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
const role = process.env.DSH_TEAM_AGENT
const round = Number(process.env.DSH_TEAM_ROUND)
const promptFile = process.argv[2]
if (!fs.existsSync(promptFile)) { console.error('missing prompt file'); process.exit(2) }
const prompt = fs.readFileSync(promptFile, 'utf8')
if (!prompt.includes('TEAM_STATUS')) { console.error('missing team instructions'); process.exit(3) }
function send(to, text) {
  const r = spawnSync(process.execPath, [process.env.DSH_TEAM_MAILBOX, 'send', '--to', to, '--text', text], { env: process.env, encoding: 'utf8' })
  if (r.status !== 0) { console.error(r.stderr || r.error); process.exit(r.status || 1) }
}
if (role === 'r1' && round === 1) {
  send('r2', '我负责基座，先把检查清单交给你；测试输入甲稍后补齐。')
  console.log('基座初版已经落在工作目录。检查清单已发给 r2。\nTEAM_STATUS: DONE')
} else if (role === 'r2' && round === 1) {
  send('r1', '检查发现缺少输入甲，请补充；补齐后我会完成验证。')
  console.log('已开始检查；当前缺输入甲，等 r1 回复。\nTEAM_STATUS: WAITING')
} else if (role === 'r1' && round === 2) {
  if (!prompt.includes('检查发现缺少输入甲')) { console.error('did not receive r2 mailbox message'); process.exit(4) }
  send('all', '输入甲已补齐并保存：/test-input-a.txt。请 r2 用新输入重跑检查。')
  console.log('收到 r2 的补充请求；输入甲已补齐。\nTEAM_STATUS: DONE')
} else if (role === 'r2' && round === 2) {
  if (!prompt.includes('我负责基座')) { console.error('did not receive r1 handoff'); process.exit(5) }
  console.log('收到基座与检查清单，已检查；等待输入甲的新消息。\nTEAM_STATUS: DONE')
} else if (role === 'r2' && round === 3) {
  if (!prompt.includes('输入甲已补齐')) { console.error('did not receive broadcast in next round'); process.exit(6) }
  console.log('已用补齐的输入甲重跑验证，全部通过。\nTEAM_STATUS: DONE')
} else if (role === 'r1' && round === 4) {
  if (!prompt.includes('用户新的验收要求')) { console.error('user message was not delivered with priority context'); process.exit(8) }
  console.log('已按用户新的验收要求补充检查。\nTEAM_STATUS: DONE')
} else if (role === 'r2' && round === 4) {
  if (!prompt.includes('用户新的验收要求')) { console.error('user message was not delivered with priority context'); process.exit(9) }
  console.log('收到用户新的验收要求，相关项已复核。\nTEAM_STATUS: DONE')
} else {
  console.error(`unexpected schedule ${role} round ${round}`)
  process.exit(7)
}
