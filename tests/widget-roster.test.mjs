// Real widget in Chromium against an isolated API fixture. Covers the user-visible roster workflow.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright-core')) } catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err }
const executablePath = process.env.TEAM_PULSE_BROWSER || chromium?.executablePath()
const skip = !process.env.TEAM_PULSE_BROWSER && (!chromium || !existsSync(executablePath)) ? 'Set NODE_PATH and TEAM_PULSE_BROWSER' : false

test('member roster can be expanded and pruned from the sidebar', { skip }, async t => {
  const browser = await chromium.launch({ executablePath }); t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 560, height: 900 } }); t.after(() => page.close())
  page.setDefaultTimeout(5000)
  const errors = [], posts = [], dialogs = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('dialog', async d => { dialogs.push(d.message()); await d.accept() })
  const state = { ok: true, supportsRosterEdit: true, engines: [
    { id: 'dsh', label: 'DeepSeek Harness', defaultEffort: 'medium', models: [{ value: '', label: '默认', efforts: ['low', 'medium', 'high'] }] },
    { id: 'echo', label: '演练 · 不调用模型' },
  ], link: { running: false, peers: [] }, activeTeam: { id: 'team-roster', title: '成员增删验收', goal: '完成后继续增删', status: 'completed', round: 1, workspace: '/tmp/project', supportsRosterEdit: true,
    roles: [{ id: 'r1', title: '总控', engine: 'echo', status: 'done', lastStatus: 'DONE' }], messages: [] } }
  let seq = 1
  await page.route('**/*', async route => {
    const r = route.request(), path = new URL(r.url()).pathname.slice('/team-pulse/'.length)
    if (!path) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><meta name="team-pulse-token" content="fixture"><link href="widget.css" rel="stylesheet"><div id="team-pulse-page"></div><script src="widget.js"></script>' })
    if (['widget.js', 'widget.css'].includes(path)) return route.fulfill({ path: fileURLToPath(new URL('../public/' + path, import.meta.url)) })
    if (path === 'api/state') return route.fulfill({ json: state })
    assert.equal(r.method(), 'POST'); assert.equal(r.headers()['x-team-pulse-token'], 'fixture')
    const b = r.postDataJSON(); posts.push({ path, body: b })
    if (path === 'api/roles/add') {
      if (state.activeTeam.roles.some(x => x.title.toLowerCase() === b.role.title.trim().toLowerCase())) return route.fulfill({ status: 400, json: { ok: false, error: '职位名不能重复：' + b.role.title } })
      const m = { ...b.role, id: 'r' + (++seq), status: 'idle', turns: 0, round: 0, subagentRuns: 0 }; state.activeTeam.roles.push(m)
      return route.fulfill({ json: { ...state, activeTeamId: state.activeTeam.id, activeTeam: state.activeTeam, member: m, roleAdded: true } })
    }
    if (path === 'api/roles/remove') {
      const i = state.activeTeam.roles.findIndex(x => x.id === b.roleId); assert.ok(i >= 0)
      state.activeTeam.roles.splice(i, 1)
      return route.fulfill({ json: { ...state, activeTeamId: state.activeTeam.id, activeTeam: state.activeTeam, removedMemberId: b.roleId, roleRemoved: true } })
    }
    errors.push('Unexpected ' + path); return route.abort()
  })
  await page.goto('http://localhost/team-pulse/')
  await page.locator('#tp-team [data-action=add-member]').waitFor()
  await page.locator('#tp-team [data-action=add-member]').click()
  await page.locator('#tp-roster-editor').waitFor()
  // Live text inputs are serialized into the new member editor, not the draft.
  await page.locator('#tp-member-fields [data-f=title]').fill('总控')
  await page.locator('#tp-member-fields [data-f=engine]').selectOption('echo')
  await page.locator('#tp-member-fields [data-f=title]').fill('总控')
  await page.locator('#tp-member-fields [data-f=instructions]').fill('核对接口与结果')
  await page.locator('[data-action=save-add-member]').click()
  await page.locator('#tp-roster-error:not([hidden])').waitFor()
  assert.match(await page.locator('#tp-roster-error').innerText(), /不能重复/)
  assert.equal(await page.locator('#tp-team .tp-role-card').count(), 1)
  const bad = posts.at(-1); assert.equal(bad.body.role.title, '总控'); assert.equal(bad.body.role.engine, 'echo'); assert.equal(bad.body.role.instructions, '核对接口与结果')
  await page.locator('#tp-member-fields [data-f=title]').fill('验收新增')
  await page.locator('[data-action=save-add-member]').click()
  await page.locator('#tp-team .tp-role-card').nth(1).waitFor()
  assert.equal(await page.locator('#tp-team .tp-role-card').count(), 2)
  assert.equal(await page.locator('#tp-roster-editor').isVisible(), false)
  const added = posts.at(-1); assert.equal(added.path, 'api/roles/add'); assert.equal(added.body.teamId, 'team-roster'); assert.equal(added.body.role.title, '验收新增')
  assert.equal(await page.locator('#tp-form #tp-roles-form .tp-role-edit').count(), 0, 'member editor must not pollute new-team draft')
  // Expand and remove the new member. Confirmation names it; settled state is never auto-started.
  await page.locator('#tp-team .tp-role-card[data-role=r2] summary').click()
  await page.locator('#tp-team .tp-role-card[data-role=r2] [data-action=remove-role]').click()
  await page.waitForFunction(() => document.querySelectorAll('#tp-team .tp-role-card').length === 1)
  assert.equal(posts.at(-1).path, 'api/roles/remove'); assert.equal(posts.at(-1).body.roleId, 'r2')
  assert.match(dialogs.at(-1), /中止它的当前执行及等待中的重试/)
  assert.equal(await page.locator('#tp-team .tp-role-card[data-role=r1] [data-action=remove-role]').isDisabled(), true, 'last member cannot be removed')
  assert.deepEqual(errors, [])
})
