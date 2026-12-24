// Run with playwright-core on NODE_PATH and TEAM_PULSE_BROWSER pointing to
// a Chromium executable. Uses fixtures and an isolated loopback echo plugin.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright-core')) } catch (err) {
  if (err.code !== 'MODULE_NOT_FOUND') throw err
}
const executablePath = process.env.TEAM_PULSE_BROWSER || chromium?.executablePath()
const skip = !process.env.TEAM_PULSE_BROWSER && (!chromium || !existsSync(executablePath))
  ? 'Set NODE_PATH for playwright-core and TEAM_PULSE_BROWSER for Chromium'
  : false

const local = '/Volumes/Moving/work'
const project = local + '/团队 & 项目'
const unc = String.raw`\\server\work\团队 & 项目`
const win = { id: 'win', name: 'Windows', online: true, platform: 'win32', remote: { engines: [
  { id: 'dsh', label: 'Windows DeepSeek Harness', defaultEffort: 'high', models: [
    { value: '', label: '本机默认模型', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    { value: 'win-only-pro', label: 'Windows 专用模型', efforts: ['low', 'high'], defaultEffort: 'low' },
  ] },
] } }
const session = '00112233-4455-6677-8899-000011112222'
const engines = [
  { id: 'dsh', label: 'DeepSeek Harness', defaultEffort: 'medium', models: [
    { value: '', label: '默认', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'medium' },
    { value: 'qwen4-max', label: 'Qwen4 Max', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  ] },
  { id: 'codex', label: 'Codex', defaultEffort: 'low', models: [
    { value: '', label: 'CLI 默认', efforts: ['low', 'medium', 'high', 'max', 'ultra'], defaultEffort: 'low' },
    { value: 'gpt-6.3-astra', label: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'max', 'ultra'], defaultEffort: 'low' },
    { value: 'gpt-6.2-sol', label: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high'], defaultEffort: 'low' },
  ] },
  { id: 'claude', label: 'Claude Code', models: [{ value: '', label: 'CLI 默认' }, { value: 'sonnet', label: 'Claude Sonnet' }] },
  { id: 'custom', label: '自定义 CLI' }, { id: 'echo', label: '演练 · 不调用模型' },
]
const team = () => ({
  id: 'team-1', title: '联调', goal: '共同目标', status: 'running',
  workspace: project, round: 35, maxRounds: 0, maxMinutes: 0,
  roles: [
    { id: 'r1', title: '总控', engine: 'dsh', status: 'running', subagentRuns: 0 },
    { id: 'r2', title: '前端', engine: 'codex', status: 'done', subagentRuns: 4, subagentEvidence: 'spawn_agent × 4',
      lastOutput: '已提交前端', nativeSessionId: session },
    { id: 'r3', title: '现场', engine: 'dsh', status: 'running', peerId: win.id, remoteWorkspace: unc },
  ],
  messages: [{ id: 'message-1', from: 'r2', fromTitle: '前端', to: 'r3', text: '请核验 <b>显示</b>', ts: 1 }],
})

async function widget(t, browser, activeTeam) {
  const state = { ok: true, activeTeam, engines, supportsRoleConfig: true, supportsTargetedMessages: true, link: { running: true, name: 'Mac', peers: [win] } }
  const posts = [], errors = []
  const page = await browser.newPage({ viewport: { width: 320, height: 670 } })
  t.after(async () => { await page.close(); assert.deepEqual(errors, []) })
  page.setDefaultTimeout(5000)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.slice('/team-pulse/'.length)
    if (!path) return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><meta name="team-pulse-token" content="fixture"><link href="widget.css" rel="stylesheet"><div id="team-pulse-page"></div><script src="widget.js"></script>',
    })
    if (['widget.js', 'widget.css'].includes(path)) {
      return route.fulfill({ path: fileURLToPath(new URL('../public/' + path, import.meta.url)) })
    }
    if (path === 'api/state') return route.fulfill({ json: state })
    if (req.method() !== 'POST' || req.headers()['x-team-pulse-token'] !== 'fixture') {
      errors.push('Unexpected request ' + req.url())
      return route.abort()
    }
    const body = req.postDataJSON()
    posts.push({ path, body })
    if (path === 'api/workspaces') {
      const dir = body.peerId ? unc : local
      return route.fulfill({ json: { platform: body.peerId ? 'win32' : 'darwin', roots: [dir],
        workspaces: [{ path: dir, label: dir, source: 'fixture', exists: true }] } })
    }
    if (path === 'api/fs/list') return route.fulfill({ json: {
      path: local, parent: '/Volumes/Moving', dirs: [{ path: project, name: '团队 & 项目' }], roots: [local],
    } })
    if (path === 'api/teams') state.activeTeam = { ...team(), goal: body.goal }
    else if (path === 'api/goal') state.activeTeam.goal = body.goal
    else if (path === 'api/workspace') state.activeTeam.roles.find(r => r.id === body.roleId).remoteWorkspace = body.workspace
    else if (path === 'api/role') {
      const role = state.activeTeam.roles.find(r => r.id === body.roleId)
      if (!role) { errors.push('Unknown role ' + body.roleId); return route.abort() }
      role.model = body.model; role.effort = body.effort
    } else if (path === 'api/messages') {
      state.activeTeam.messages.push({ id: 'message-' + (posts.length + 1), from: 'user', fromTitle: '你', to: body.to, text: body.text, ts: posts.length + 3 })
    } else if (path === 'api/teams/delete') {
      state.activeTeam = null
      state.teams = []
      state.ok = true
    }
    else errors.push('Unexpected mutation ' + path)
    return route.fulfill({ json: path === 'api/messages' ? { ...state, queued: true, to: body.to, delivered: body.to === 'r3' ? ['r3'] : [] } : state })
  })
  await page.goto('http://localhost/team-pulse/')
  await page.locator(activeTeam ? '#tp-team' : '#tp-form').waitFor()
  return { page, posts, state }
}

test('Team Pulse sidebar in Chromium', { skip }, async t => {
  const browser = await chromium.launch({ executablePath })
  t.after(() => browser.close())

  await t.test('default DSH controls, local and Windows workspaces, unlimited launch', async t => {
    const { page, posts } = await widget(t, browser, null)
    await page.locator('#tp-goal').fill('启动前编辑')
    assert.equal(await page.locator('#tp-max-rounds, #tp-max-minutes').count(), 0)
    await page.locator('#tp-add-role').click()
    assert.equal(await page.locator('.tp-role-edit').count(), 4)
    await page.locator('[data-remove]').last().click()
    for (const [i, role] of team().roles.entries()) {
      await page.locator('[data-f=title]').nth(i).fill(role.title)
    }
    await page.locator('[data-f=engine]').nth(1).selectOption('codex')
    const localBox = page.locator('.tp-workspace').filter({ has: page.locator('#tp-workspace') })
    await localBox.locator('[data-browse]').click()
    await localBox.locator(`[data-dir="${local}"]`).first().click()
    await localBox.locator(`[data-pick="${project}"]`).click()
    assert.equal(await page.locator('#tp-workspace').inputValue(), project)
    assert.ok(posts.some(p => p.path === 'api/fs/list' && !p.body.peerId && p.body.path === local))
    const last = page.locator('.tp-role-edit').last()
    await last.locator('[data-f=peerId]').selectOption(win.id)
    await last.locator('[data-browse]').click()
    await last.locator('[data-pick]').first().click()
    assert.equal(await last.locator('[data-f=remoteWorkspace]').inputValue(), unc)
    assert.ok(posts.some(p => p.path === 'api/workspaces' && p.body.peerId === win.id))
    await last.locator('[data-f=peerId]').selectOption('')
    await last.locator('[data-f=peerId]').selectOption(win.id)
    assert.equal(await last.locator('[data-f=remoteWorkspace]').inputValue(), '')
    await last.locator('[data-f=remoteWorkspace]').fill(unc)
    await page.locator('#tp-launch').click()
    await page.locator('#tp-team').waitFor()
    const launch = posts.find(p => p.path === 'api/teams').body
    assert.deepEqual([launch.goal, launch.workspace, launch.maxRounds, launch.maxMinutes], ['启动前编辑', project, 0, 0])
    assert.equal(launch.roles[2].remoteWorkspace, unc)
    assert.equal(launch.roles[2].peerId, win.id)
    assert.equal(launch.roles[1].engine, 'codex')
    assert.deepEqual(launch.roles.map(r => r.effort), ['medium', 'low', 'medium'], 'each engine keeps its own default; Codex defaults to low')
    assert.doesNotMatch(await page.locator('.tp-facts').innerText(), /\/\s*0\s*轮|上限\s*0\s*分钟|NaN/)
    assert.equal(await page.locator('.tp-progress').isVisible(), false)
    assert.equal(await page.locator('[data-role=r2] .tp-thread').getAttribute('href'), 'codex://threads/' + session)
    assert.ok(await page.locator('#tp-body').evaluate(el => el.scrollWidth <= el.clientWidth))
    await page.locator('[data-role=r3] summary').click()
    await page.locator('[data-role=r3] [data-action=edit-workspace]').click()
    await page.locator('#tp-work-editor [data-browse]').click()
    await page.locator('#tp-work-editor [data-pick]').first().click()
    const next = unc + '\\new'
    await page.locator('#tp-work-edit').fill(next)
    await page.locator('[data-action=save-workspace]').click()
    await page.locator('#tp-work-editor').waitFor({ state: 'hidden' })
    assert.deepEqual(posts.at(-1), { path: 'api/workspace', body: { teamId: 'team-1', roleId: 'r3', workspace: next } })
  })

  await t.test('model and effort can be edited after creation and survive polling', async t => {
    const { page, posts, state } = await widget(t, browser, team())
    const card = page.locator('[data-role=r2]')
    await card.locator('summary').click()
    await card.locator('[data-action=edit-role]').click()
    assert.equal(await page.locator('#tp-role-editor').isVisible(), true)
    assert.equal(await page.locator('#tp-role-effort').inputValue(), 'low', 'existing role with no stored effort is shown as the new low default')
    await page.locator('#tp-role-model [data-f=model]').selectOption('gpt-6.3-astra')
    await page.locator('#tp-role-effort').selectOption('medium')
    state.activeTeam.round++ // polling must not erase or close the editor
    await page.waitForFunction(round => document.querySelector('.tp-facts').innerText.includes(String(round)), state.activeTeam.round)
    assert.equal(await page.locator('#tp-role-effort').inputValue(), 'medium')
    await page.locator('[data-action=save-role]').click()
    await page.locator('#tp-role-editor').waitFor({ state: 'hidden' })
    assert.deepEqual(posts.at(-1), { path: 'api/role', body: { teamId: 'team-1', roleId: 'r2', model: 'gpt-6.3-astra', effort: 'medium' } })
    assert.match(await card.locator('.tp-role-meta').innerText(), /gpt-6\.3-astra/)
    await card.locator('[data-action=edit-role]').click()
    assert.equal(await page.locator('#tp-role-effort').inputValue(), 'medium')
    await page.locator('#tp-role-effort').selectOption('low')
    await page.locator('[data-action=save-role]').click()
    await page.locator('#tp-role-editor').waitFor({ state: 'hidden' })
    assert.deepEqual(posts.at(-1).body, { teamId: 'team-1', roleId: 'r2', model: 'gpt-6.3-astra', effort: 'low' })
  })

  await t.test('remote members edit using the receiver catalog, not the coordinator catalog', async t => {
    const { page, posts } = await widget(t, browser, team())
    const card = page.locator('[data-role=r3]')
    await card.locator('summary').click()
    await card.locator('[data-action=edit-role]').click()
    const model = page.locator('#tp-role-model [data-f=model]')
    const effort = page.locator('#tp-role-effort')
    assert.equal(await model.inputValue(), '')
    assert.deepEqual(await model.locator('option').evaluateAll(xs => xs.map(x => x.value)), ['', 'win-only-pro'])
    assert.equal(await model.locator('option').allTextContents().then(xs => xs.join('|')), '本机默认模型|Windows 专用模型')
    assert.deepEqual(await effort.locator('option').evaluateAll(xs => xs.map(x => x.value)), ['low', 'medium', 'high'])
    await model.selectOption('win-only-pro')
    assert.deepEqual(await effort.locator('option').evaluateAll(xs => xs.map(x => x.value)), ['low', 'high'])
    assert.equal(await effort.inputValue(), 'low', 'new model selects the receiver-declared default')
    await effort.selectOption('high')
    await page.locator('[data-action=save-role]').click()
    await page.locator('#tp-role-editor').waitFor({ state: 'hidden' })
    assert.deepEqual(posts.at(-1), { path: 'api/role', body: { teamId: 'team-1', roleId: 'r3', model: 'win-only-pro', effort: 'high' } })
    await card.locator('[data-action=edit-role]').click()
    assert.equal(await model.inputValue(), 'win-only-pro')
    assert.equal(await effort.inputValue(), 'high')
  })

  await t.test('real per-model levels including max and ultra are preserved; unsupported levels are not offered', async t => {
    const { page, posts } = await widget(t, browser, team())
    const card = page.locator('[data-role=r2]')
    await card.locator('summary').click()
    await card.locator('[data-action=edit-role]').click()
    const model = page.locator('#tp-role-model [data-f=model]')
    const effort = page.locator('#tp-role-effort')
    await model.selectOption('gpt-6.3-astra')
    assert.deepEqual(await effort.locator('option').evaluateAll(xs => xs.map(x => x.value)), ['low', 'medium', 'high', 'max', 'ultra'])
    await effort.selectOption('max')
    await page.locator('[data-action=save-role]').click()
    await page.locator('#tp-role-editor').waitFor({ state: 'hidden' })
    assert.equal(posts.at(-1).body.effort, 'max')
    assert.match(await card.locator('.tp-role-meta').innerText(), /max/)
    await card.locator('[data-action=edit-role]').click()
    await effort.selectOption('ultra')
    await page.locator('[data-action=save-role]').click()
    await page.locator('#tp-role-editor').waitFor({ state: 'hidden' })
    assert.equal(posts.at(-1).body.effort, 'ultra')
    await card.locator('[data-action=edit-role]').click()
    await model.selectOption('gpt-6.2-sol')
    assert.deepEqual(await effort.locator('option').evaluateAll(xs => xs.map(x => x.value)), ['low', 'medium', 'high'], 'changing model removes max/ultra if it does not support them')
    assert.equal(await effort.inputValue(), 'low')
  })

  await t.test('newest message is first, long messages fold by default, and expansion survives polling', async t => {
    const initial = team()
    const longText = '长汇报：' + '真实进度与阻塞说明。'.repeat(26)
    initial.messages.push({ id: 'new-long', from: 'r1', fromTitle: '总控', to: 'all', text: longText, ts: 10 })
    const { page, state } = await widget(t, browser, initial)
    assert.deepEqual(await page.locator('.tp-msg').evaluateAll(xs => xs.map(x => x.dataset.msg)), ['new-long', 'message-1'], 'newest message appears at the top')
    const newest = page.locator('[data-msg="new-long"]')
    assert.equal(await newest.locator('.tp-msg-text').evaluate(el => getComputedStyle(el).webkitLineClamp), '3')
    assert.equal(await newest.locator('.tp-msg-more').innerText(), '展开全文')
    await newest.locator('.tp-msg-more').click()
    assert.equal(await newest.locator('.tp-msg-more').innerText(), '收起')
    assert.equal(await newest.evaluate(el => el.classList.contains('tp-expanded')), true)
    state.activeTeam.round++
    await page.waitForFunction(() => document.querySelector('.tp-facts').innerText.includes('36'))
    assert.equal(await page.locator('[data-msg="new-long"] .tp-msg-more').innerText(), '收起', 'polling does not collapse a message the user opened')
    state.activeTeam.messages.push({ id: 'even-newer', from: 'r2', fromTitle: '前端', to: 'all', text: '刚到的新消息', ts: 20 })
    await page.locator('[data-msg="even-newer"]').waitFor()
    assert.equal(await page.locator('.tp-msg').first().getAttribute('data-msg'), 'even-newer')
    assert.equal(await page.locator('[data-msg="new-long"]').evaluate(el => el.classList.contains('tp-expanded')), true)
  })

  await t.test('automatic recovery is not shown as final error, and success clears the old error while Stop stays available', async t => {
    const recovering = team()
    recovering.status = 'running'; recovering.error = '503 no_healthy_account'
    recovering.roles[0] = { ...recovering.roles[0], status: 'running', retrying: true, retryAttempt: 3,
      maxAttempts: 20, nextRetryAt: Date.now() + 15000, model: 'gpt-6.3-astra', originalError: '503 no_healthy_account: 上游暂时没有可用账号' }
    const { page, state } = await widget(t, browser, recovering)
    assert.match(await page.locator('.tp-team-top').innerText(), /自动恢复中，不是最终失败/)
    assert.match(await page.locator('.tp-team-top').innerText(), /第 3\/20 次重试/)
    assert.equal(await page.locator('.tp-team-top [data-action=stop]').isEnabled(), true, 'user can stop automatic recovery')
    const card = page.locator('[data-role=r1]')
    assert.match(await card.innerText(), /等待重试/)
    await card.locator('summary').click()
    assert.match(await card.innerText(), /gpt-6\.3-astra/)
    assert.match(await card.innerText(), /503 no_healthy_account: 上游暂时没有可用账号/)
    state.activeTeam.error = ''; state.activeTeam.status = 'completed'
    state.activeTeam.roles[0] = { ...state.activeTeam.roles[0], status: 'done', retrying: false, retryAttempt: 0,
      error: '', originalError: '', lastOutput: '恢复后完成' }
    state.activeTeam.roles[1].status = 'done'; state.activeTeam.roles[2].status = 'done'
    await page.locator('.tp-st-completed').waitFor()
    assert.equal(await page.locator('.tp-retry-banner').count(), 0)
    assert.equal(await page.locator('.tp-output-error').count(), 0)
    assert.match(await page.locator('[data-role=r1]').innerText(), /恢复后完成/)
  })

  await t.test('finished team can be dismissed without touching members who are still running', async t => {
    const { page, posts, state } = await widget(t, browser, { ...team(), status: 'error', error: '达到时间上限' })
    assert.equal(await page.locator('[data-action=dismiss]').count(), 1)
    page.once('dialog', async dialog => { assert.match(dialog.message(), /共同工作目录和成员写的文件不会删除/); await dialog.accept() })
    await page.locator('[data-action=dismiss]').click()
    await page.locator('#tp-form').waitFor()
    assert.deepEqual(posts.at(-1), { path: 'api/teams/delete', body: { teamId: 'team-1' } })
    assert.equal(state.activeTeam, null)
  })

  await t.test('composer addresses one member and reports actual steer or queue outcome', async t => {
    const { page, posts, state } = await widget(t, browser, team())
    await page.locator('#tp-recipient').selectOption('r3')
    await page.locator('#tp-message').fill('只发给现场 Windows')
    await page.locator('#tp-send').click()
    await page.locator('#tp-compose-status').filter({ hasText: '已直接转入现场' }).waitFor()
    assert.deepEqual(posts.at(-1), { path: 'api/messages', body: { teamId: 'team-1', to: 'r3', text: '只发给现场 Windows' } })
    const latest = state.activeTeam.messages.at(-1)
    await page.locator('[data-msg="' + latest.id + '"] .tp-msg-to').filter({ hasText: '现场' }).waitFor()
    await page.locator('#tp-recipient').selectOption('r1')
    await page.locator('#tp-message').fill('这条只排队给总控')
    await page.locator('#tp-send').click()
    await page.locator('#tp-compose-status').filter({ hasText: '已排入总控' }).waitFor()
    assert.equal(posts.at(-1).body.to, 'r1')
    await page.locator('#tp-recipient').selectOption('all')
    assert.match(await page.locator('#tp-message').getAttribute('placeholder'), /全体/)
  })

  await t.test('running and completed goal edits survive polling without restarting', async t => {
    const { page, posts, state } = await widget(t, browser, team())
    for (const status of ['running', 'completed']) {
      state.activeTeam.status = status
      await page.locator('.tp-st-' + status).waitFor()
      await page.locator('[data-action=edit-goal]').click()
      const editor = page.locator('#tp-goal-edit')
      assert.equal(await editor.inputValue(), state.activeTeam.goal)
      await editor.fill('  ')
      await page.locator('[data-action=save-goal]').click()
      await page.locator('#tp-goal-error').waitFor()
      assert.equal(await editor.isVisible(), true)
      const goal = status + ' 新目标 <b>保留原文</b>\n第二行'
      await editor.fill(goal)
      state.activeTeam.round++
      await page.waitForFunction(round => document.querySelector('.tp-facts').innerText.includes(String(round)), state.activeTeam.round)
      assert.equal(await editor.inputValue(), goal)
      await page.locator('[data-action=save-goal]').click()
      await editor.waitFor({ state: 'hidden' })
      assert.equal(await page.locator('.tp-goal').textContent(), goal)
      assert.equal(await page.locator('.tp-goal b').count(), 0)
      assert.equal(posts.at(-1).body.teamId, state.activeTeam.id)
      assert.equal(posts.at(-1).body.goal, goal)
    }
    assert.deepEqual(posts.map(p => p.path), ['api/goal', 'api/goal'])
  })

  await t.test('a changed goal requires confirmation and switching teams closes a stale editor', async t => {
    const { page, posts, state } = await widget(t, browser, team())
    await page.locator('[data-action=edit-goal]').click()
    const editor = page.locator('#tp-goal-edit')
    await editor.fill('本地草稿')
    state.activeTeam.goal = '另一台电脑保存的目标'
    await page.locator('.tp-goal').filter({ hasText: state.activeTeam.goal }).waitFor()
    let prompted = false
    page.once('dialog', async dialog => { prompted = dialog.type() === 'confirm'; await dialog.dismiss() })
    await page.locator('[data-action=save-goal]').click()
    assert.ok(prompted)
    assert.equal(await editor.inputValue(), '本地草稿')
    state.activeTeam = { ...team(), id: 'other-team' }
    await editor.waitFor({ state: 'hidden' })
    assert.deepEqual(posts, [])
  })

  await t.test('receiver shows logical roster, membership, reports and deduplicated mail', async t => {
    const shared = team()
    const localRole = { ...shared.roles[2], peerId: '', local: true, lastOutput: 'Windows 端的回报' }
    const localMail = { id: 'message-2', from: 'r3', fromTitle: '现场', to: 'r1', text: '核验完成', ts: 2 }
    const receiver = {
      ...shared, id: 'windows-1', workspace: unc, roles: [localRole],
      messages: [...shared.messages, localMail],
      logical: { id: shared.id, originNodeId: 'mac', title: shared.title, goal: shared.goal,
        roles: [...shared.roles.slice(0, 2), localRole], messages: shared.messages },
    }
    const { page, state } = await widget(t, browser, receiver)
    assert.deepEqual(await page.locator('.tp-role-card').evaluateAll(cards => cards.map(c => c.dataset.role)), ['r1', 'r2', 'r3'])
    const codex = page.locator('[data-role=r2]')
    await codex.locator('summary').click()
    const detail = await codex.innerText()
    assert.match(detail, /子代理[^\n\d]*4/)
    assert.match(detail, /spawn_agent/)
    assert.match(detail, /已提交前端/)
    assert.equal(await codex.locator('.tp-thread').count(), 0, 'do not open a peer session on this device')
    assert.match(await page.locator('[data-role=r3]').textContent(), /Windows 端的回报/)
    assert.equal(await page.locator('.tp-msg').count(), 2)
    const mail = page.locator('[data-msg=message-1]')
    assert.equal(await mail.locator('.tp-msg-to').innerText(), '现场')
    assert.equal(await mail.locator('.tp-msg-text').innerText(), shared.messages[0].text)
    assert.equal(await page.locator('[data-msg=message-2] .tp-msg-to').innerText(), '总控')
    const live = { hosting: 'local', originNodeId: 'mac', logicalId: shared.id, round: 36,
      roles: [{ ...shared.roles[1], status: 'running', lastOutput: '最新进度' }],
      recentMessages: [{ ...localMail, id: 'message-3', text: '同步更新' }] }
    state.link.peers = [{ id: 'mac', online: true, name: 'Mac', remote: { activeTeam: live } }]
    await codex.filter({ hasText: '最新进度' }).waitFor()
    assert.equal(await page.locator('.tp-msg').count(), 3)
    assert.equal(await codex.locator('.tp-thread').count(), 0)
    live.logicalId = 'other-team'
    await codex.filter({ hasText: '已提交前端' }).waitFor()
    assert.equal(await page.locator('.tp-msg').count(), 2)
  })
})

test('sidebar and real HTTP plugin discover, launch, edit, and move an echo team', { skip }, async t => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const http = await import('node:http')
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tp-sidebar-')))
  const from = path.join(root, '开始 & work')
  const to = path.join(root, '切换目录')
  await Promise.all([from, to].map(dir => fs.mkdir(dir)))
  const env = { TEAM_PULSE_HOME: path.join(root, 'data'), TEAM_PULSE_WORKSPACE_ROOTS: root,
    TEAM_PULSE_DISABLE_LINK: '1', TEAM_PULSE_DISABLE_NATIVE: '1' }
  const prior = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
  Object.assign(process.env, env)
  const routes = new Map()
  const server = http.createServer((req, res) => {
    const route = routes.get(req.method + ' ' + new URL(req.url, 'http://localhost').pathname)
    if (route) return route(req, res)
    res.writeHead(404); res.end()
  })
  const browser = await chromium.launch({ executablePath, args: ['--no-proxy-server'] })
  t.after(async () => {
    await browser.close()
    await new Promise(resolve => server.close(resolve))
    for (const [k, v] of Object.entries(prior)) {
      if (v == null) delete process.env[k]
      else process.env[k] = v
    }
    await fs.rm(root, { recursive: true, force: true })
  })
  const { apply } = await import('../lib/index.js')
  apply({ inject: (_deps, cb) => cb({ webServer: { port: 0, register: r => routes.set(r.method + ' ' + r.path, r.handler) } }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const page = await browser.newPage({ viewport: { width: 350, height: 680 } })
  page.setDefaultTimeout(15000)
  const base = 'http://127.0.0.1:' + server.address().port + '/team-pulse/'
  await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.locator('#tp-goal').fill('启动前目标')
  const teamDir = page.locator('.tp-workspace').filter({ has: page.locator('#tp-workspace') })
  await teamDir.locator('[data-browse]').click()
  await teamDir.locator('[data-pick="' + from + '"]').click()
  for (let i = 0; i < 3; i++) {
    await page.locator('[data-f=title]').nth(i).fill('演练' + i)
    await page.locator('[data-f=engine]').nth(i).selectOption('echo')
  }
  await page.locator('#tp-launch').click()
  await page.locator('.tp-st-completed').waitFor()
  await page.locator('[data-action=edit-goal]').click()
  await page.locator('#tp-goal-edit').fill('完成后目标')
  await page.locator('[data-action=save-goal]').click()
  await page.locator('.tp-goal').filter({ hasText: '完成后目标' }).waitFor()
  await page.locator('.tp-team-top [data-action=edit-workspace]').click()
  await page.locator('#tp-work-editor [data-browse]').click()
  await page.locator('#tp-work-editor [data-dir="' + root + '"]').first().click()
  await page.locator('#tp-work-editor [data-pick="' + to + '"]').click()
  await page.locator('[data-action=save-workspace]').click()
  await page.locator('#tp-work-editor').waitFor({ state: 'hidden' })
  const { activeTeam } = await (await fetch(base + 'api/state')).json()
  assert.deepEqual([activeTeam.workspace, activeTeam.goal, activeTeam.status], [to, '完成后目标', 'completed'])
  assert.deepEqual([activeTeam.maxRounds, activeTeam.maxMinutes], [0, 0])
})

test('two real loopback nodes supply the receiver sidebar with current origin reports', { skip }, async t => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { TeamPulse } = await import('../lib/orchestrator.js')
  const { LinkNode } = await import('../lib/link.js')
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tp-sidebar-link-')))
  const nodes = []
  t.after(async () => {
    await Promise.all(nodes.map(n => n.stop()))
    await fs.rm(tmp, { recursive: true, force: true })
  })
  for (const name of ['mac', 'other']) {
    const home = path.join(tmp, name)
    const manager = new TeamPulse({ home })
    const node = new LinkNode({ manager, home, port: 0 })
    nodes.push(node)
    node.primary = () => '127.0.0.1'
    manager.setNodeId(node.cfg.nodeId)
    manager.setRemoteRunner((payload, options) => node.remoteWork(payload, options))
    await node.start()
  }
  const [a, b] = nodes
  await a.connect('127.0.0.1:' + b.port, b.credentials().key)
  const ws = path.join(tmp, 'shared')
  await fs.mkdir(ws)
  a.manager.createTeam({ goal: '真实链路侧栏核验', workspace: ws, roles: [
    { title: '发起人', engine: 'echo' },
    { title: '接收人', engine: 'echo', peerId: b.cfg.nodeId, remoteWorkspace: ws },
  ] })
  for (let i = 0; i < 300 && (a.manager.pendingRuns.size || a.manager.runs.size); i++) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal(a.manager.active().status, 'completed')
  await b.refreshPeers()
  const snapshot = b.manager.snapshot()
  const browser = await chromium.launch({ executablePath })
  t.after(() => browser.close())
  const { page, state } = await widget(t, browser, snapshot.activeTeam)
  state.link = b.publicSnapshot()
  const origin = page.locator('[data-role=r1]')
  await origin.filter({ hasText: '演练完成' }).waitFor()
  assert.equal(await page.locator('.tp-role-card').count(), 2)
  assert.match(await origin.innerText(), /远程/)
  assert.match(await page.locator('[data-role=r2]').innerText(), /本机/)
  assert.match(await page.locator('[data-role=r2]').textContent(), /演练完成/)
  assert.equal(await page.locator('.tp-goal').textContent(), '真实链路侧栏核验')
})
