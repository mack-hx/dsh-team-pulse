(function () {
  'use strict'
  if (window.__DSH_TEAM_PULSE_MOUNTED__) return
  window.__DSH_TEAM_PULSE_MOUNTED__ = true

  const PREFIX = '/team-pulse'
  const root = document.createElement('aside')
  root.id = 'team-pulse-root'
  root.setAttribute('aria-label', 'Team Pulse 多智能体协作台')
  let data = null
  let mode = 'auto'
  let renderSignature = ''
  let connectionLost = false
  let busy = false
  let linkBusy = false
  let linkInfo = null
  let linkRenderSig = ''
  let leaveToast = 0
  let toastTimer = 0
  const token = document.querySelector('meta[name="team-pulse-token"]')?.content || ''
  const colorList = ['#7fbaff', '#ffc16b', '#c5a3ff', '#78dfbd', '#ff9eb8', '#8fd7f1', '#e5b47c', '#b6ce75']
  function colorFor(id) { let h = 0; for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) % 9973; return colorList[h % colorList.length] }
  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
  }
  const EFFORT_LABEL = { minimal: '极低', low: '轻度', light: '轻度', medium: '中', high: '高', xhigh: '超高', max: 'max', ultra: 'ultra' }
  const EFFORT_HINT = { minimal: '极低 · 最快', low: '轻度 · 快，优先日常执行', light: '轻度 · 快，优先日常执行', medium: '中 · 日常协作', high: '高 · 更深入', xhigh: '超高 · 更难的任务', max: 'max · 更深推理', ultra: 'ultra · 当前引擎允许的最深档位' }
  // The host publishes each engine/model's real effort subset. Codex defaults
  // to low; other engines keep their own default and only offer valid levels.
  function engineDef(engine, peerId = '') {
    // A member running on another computer is governed by that computer's
    // providers and reasoning levels, never by the coordinator's model names.
    const engines = peerId ? ((data?.link?.peers || []).find(p => p.id === peerId)?.remote?.engines || []) : (data?.engines || [])
    return engines.find(e => e.id === engine) || null
  }
  function modelMeta(engine, model, peerId = '') {
    const models = engineDef(engine, peerId)?.models
    return Array.isArray(models) ? models.find(m => m.value === String(model || '')) || null : null
  }
  function effortsFor(engine, model, peerId = '') {
    if (engine === 'echo') return ['low']
    const meta = modelMeta(engine, model, peerId)
    const def = engineDef(engine, peerId)
    const read = value => Array.isArray(value) ? [...new Set(value.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))] : []
    for (const value of [meta?.efforts, meta?.allowedEfforts, meta?.reasoningEfforts, meta?.reasoning_efforts, def?.efforts, def?.reasoningEfforts]) {
      const choices = read(value)
      if (choices.length) return choices
    }
    // Older hosts did not publish a catalog. Never discard a level merely
    // because the UI does not know it; the changed backend validates against
    // the engine/model's real list.
    return engine === 'codex' ? ['low', 'medium', 'high', 'max', 'ultra'] : ['low', 'medium', 'high']
  }
  function defaultEffortFor(engine, model = '', peerId = '') {
    const allowed = effortsFor(engine, model, peerId)
    const wanted = modelMeta(engine, model, peerId)?.defaultEffort || modelMeta(engine, model, peerId)?.defaultReasoningEffort || engineDef(engine, peerId)?.defaultEffort || engineDef(engine, peerId)?.defaultReasoningEffort || (engine === 'codex' ? 'low' : 'medium')
    if (allowed.includes(wanted)) return wanted
    return allowed.includes('medium') ? 'medium' : (allowed[0] || 'low')
  }
  function effectiveEffort(role) {
    const allowed = effortsFor(role.engine, role.model, role.peerId || '')
    return allowed.includes(role.effort) ? role.effort : defaultEffortFor(role.engine, role.model, role.peerId || '')
  }
  function effortOptionsHtml(engine, model, selected, long = false, peerId = '') {
    const allowed = effortsFor(engine, model, peerId)
    const value = allowed.includes(selected) ? selected : defaultEffortFor(engine, model, peerId)
    return allowed.map(level => `<option value="${esc(level)}" ${level === value ? 'selected' : ''}>${esc((long ? EFFORT_HINT : EFFORT_LABEL)[level] || level)}</option>`).join('')
  }
  function blankRole(engine = 'dsh') { return { title: '', instructions: '', engine, model: '', effort: defaultEffortFor(engine, ''), command: '', peerId: '', workspace: '', remoteWorkspace: '' } }
  let draft = { goal: '', title: '', workspace: '', maxRounds: 0, maxMinutes: 0, roles: [blankRole(), blankRole(), blankRole()] }
  const teamStatusLabel = { running: '运行中', idle: '待命', queued: '排队', done: '已完成', completed: '已完成', partial: '部分完成', error: '出错', stopped: '已停止', stopping: '停止中', interrupted: '中断', waiting: '等待中', blocked: '真实受阻', max_rounds: '达到轮次上限', timeout: '达到时间上限', retrying: '自动恢复中' }
  const roleStatusLabel = { running: '工作中', idle: '待命', queued: '排队', done: '本轮完成', error: '出错', stopped: '已停止', stopping: '停止中', retrying: '等待重试' }
  const engineLabel = id => ({ dsh: 'DSH', codex: 'Codex', claude: 'Claude Code', custom: '自定义 CLI', echo: '演练模式' }[id] || id)
  const pad = n => String(n).padStart(2, '0')
  function timeText(ts) { if (!ts) return '--:--:--'; const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` }
  function retryInfo(value) {
    if (!value) return null
    const detail = typeof value.retrying === 'object' && value.retrying ? value.retrying : {}
    const active = !!value.retrying || !!detail.attempt || !!detail.nextAt || value.status === 'retrying' || value.autoRecovering === true
    if (!active && !detail.attempt && !detail.nextAt) return null
    const attempt = Number(value.retryAttempt ?? value.attempt ?? detail.attempt ?? value.attempts?.used ?? 0) || 0
    const maxAttempts = Number(value.maxAttempts ?? value.retryMaxAttempts ?? value.maxRetries ?? detail.maxAttempts ?? value.attempts?.max ?? 0) || 0
    const nextAt = value.nextRetryAt ?? value.retryAt ?? value.retryScheduledAt ?? detail.nextAt ?? 0
    const model = value.retryModel ?? value.currentModel ?? detail.model ?? value.model ?? ''
    const reason = value.originalError || value.retryReason || detail.reason || value.error || ''
    const phase = String(value.retryPhase || detail.phase || '')
    return { active: true, attempt, maxAttempts, nextAt, model, reason, phase, originalModel: value.retryPrimaryModel || value.model || '' }
  }
  function retrySummary(info) {
    if (!info) return ''
    const parts = []
    const count = info.maxAttempts ? `${Math.max(1, info.attempt)}/${info.maxAttempts}` : `${Math.max(1, info.attempt)}`
    if (info.phase === 'switching-model') {
      parts.push(`原模型已尝试 ${count} 次，自动切换 ${info.model ? '→ ' + info.model : '到接收电脑的下一个可用模型'}`)
    } else if (info.phase === 'fallback-model' && info.model) {
      parts.push(`备用模型 ${info.model} · 第 ${count} 次重试`)
    } else parts.push(`第 ${count} 次重试` + (info.model ? ' · ' + info.model : ''))
    const at = Number(info.nextAt)
    if (at > 0) parts.push(`${at > 1e12 ? timeText(at) : new Date(Date.now() + at).toTimeString().slice(0, 8)} 再试`)
    return parts.join(' · ')
  }
  function dateText(ts) { if (!ts) return '—'; const d = new Date(ts); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` }
  function duration(start, end) {
    if (!start) return '未启动'
    let s = Math.max(0, Math.floor(((end || Date.now()) - start) / 1000))
    if (s < 60) return s + ' 秒'
    const m = Math.floor(s / 60); s %= 60
    if (m < 60) return `${m} 分 ${s} 秒`
    return `${Math.floor(m / 60)} 时 ${m % 60} 分`
  }
  function safeJson(res) { return res.json().catch(() => ({ ok: false, error: '服务器返回了无法解析的内容' })) }
  async function api(path, body) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), body === undefined ? 8000 : 15000)
    let res
    try {
      const headers = body === undefined ? {} : { 'content-type': 'application/json', 'x-team-pulse-token': token }
      res = await fetch(PREFIX + path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', signal: controller.signal })
    } catch (e) {
      throw new Error(e && e.name === 'AbortError' ? '请求超时，本地服务没有及时响应' : '连接不到本地 Team Pulse 服务')
    } finally { clearTimeout(timer) }
    const j = await safeJson(res)
    if (!res.ok || j.ok === false) throw new Error(j.error || `请求失败（HTTP ${res.status}）`)
    return j
  }

  root.innerHTML = `
    <header class="tp-head">
      <div class="tp-brand"><span class="tp-logo" aria-hidden="true">◈</span><div class="tp-title-wrap"><h2 class="tp-title">Team Pulse</h2><div class="tp-subtitle">多智能体协作台</div></div></div>
      <div class="tp-head-actions"><button class="tp-btn tp-small" id="tp-new" type="button" title="给一个新目标，重新组建团队">＋ 新团队</button></div>
    </header>
    <section class="tp-link-wrap" aria-label="跨机连接">
      <details id="tp-link-details" class="tp-link-panel">
        <summary><span class="tp-link-title"><span class="tp-link-icon" aria-hidden="true">⇄</span>跨机连接</span><span id="tp-link-summary" class="tp-link-badge">本机未就绪</span></summary>
        <div class="tp-link-body">
          <p class="tp-link-help">两台电脑都启用 Team Pulse。把本机的地址和密钥发给对方，对方填入后即双向连接。连接和同步本身不调用模型；只有在新建团队时把某个职位指定到已联机的电脑，才会把该职位派过去工作。</p>
          <div id="tp-link-error" class="tp-error" hidden></div>
          <div class="tp-link-block">
            <div class="tp-link-label"><span>本机邀请</span><button id="tp-link-refresh" class="tp-link-textbtn" type="button">显示 / 刷新</button></div>
            <div id="tp-link-offer" hidden>
              <label class="tp-field"><span class="tp-field-label">本机 IP : 端口</span><select id="tp-link-endpoint" class="tp-select tp-mono"></select></label>
              <div class="tp-field"><span class="tp-field-label">连接密钥</span><div class="tp-inputrow"><input id="tp-link-key" class="tp-input tp-mono" type="password" readonly autocomplete="off" spellcheck="false" aria-label="本机连接密钥"><button id="tp-link-reveal" class="tp-btn tp-small" type="button">显示</button></div></div>
              <button id="tp-link-copy-invite" class="tp-btn tp-small" type="button">复制地址和密钥</button>
            </div>
          </div>
          <div class="tp-link-block">
            <div class="tp-link-label"><span>连接另一台电脑</span></div>
            <label class="tp-field"><span class="tp-field-label">对方的 IP : 端口</span><input id="tp-link-address" class="tp-input tp-mono" placeholder="192.168.1.23:18821" autocomplete="off" spellcheck="false"></label>
            <label class="tp-field"><span class="tp-field-label">对方的连接密钥</span><input id="tp-link-keyinput" class="tp-input tp-mono" type="password" placeholder="粘贴对方分享的密钥" autocomplete="off" spellcheck="false"></label>
            <button id="tp-link-connect" class="tp-btn tp-small tp-primary" type="button">连接并登录</button>
          </div>
          <div class="tp-link-block tp-link-peer-block"><div class="tp-link-label"><span>已连接电脑</span><small id="tp-link-count"></small></div><div id="tp-link-peers"></div></div>
          <p class="tp-link-warning">密钥相当于登录凭据，只通过你信任的方式分享，不要发到公开群。同一 Wi-Fi/局域网可直接用；跨公网需两边可达（例如 VPN 或端口转发）。本机密钥更换后，需通知对方重新连接。使用 http 时内容未加密，勿在不可信网络使用。</p>
        </div>
      </details>
    </section>
    <div id="tp-body" class="tp-body">
      <div id="tp-form" hidden>
        <div class="tp-form-intro"><h3>给一个目标，组建一支团队</h3><p>给每个成员一个职位和职责。他们能调用自己的子代理，也能通过共享邮箱直接对话、协作和交接。</p></div>
        <div id="tp-form-error" class="tp-error" hidden></div>
        <label class="tp-field"><span class="tp-field-label"><span>共同目标</span><small>越具体，分工越清楚</small></span><textarea id="tp-goal" maxlength="6000" class="tp-textarea" rows="4" placeholder="例如：为我的产品做一套可运行的原型，包含调研、设计、代码和验证。"></textarea></label>
        <label class="tp-field"><span class="tp-field-label">团队名称（可选）</span><input id="tp-team-title" class="tp-input" placeholder="留空自动生成"></label>
        ${workspaceField()}
        <div class="tp-eyebrow">成员与职位 <span class="tp-count" id="tp-role-count"></span></div>
        <div id="tp-roles-form" class="tp-roles-form"></div>
        <button id="tp-add-role" class="tp-add-role" type="button">＋ 增加一位成员</button>
        <div class="tp-note"><strong>轮次与时长不限，可随时停止。</strong> 支持委派的成员默认积极使用原生子代理，子代理可以继续委派。启动或继续会消耗相应引擎的额度，演练模式不调用模型。</div>
        <div class="tp-form-footer"><button id="tp-launch" class="tp-btn tp-primary" type="button">启动团队</button><button id="tp-cancel-form" class="tp-btn tp-quiet" type="button">返回当前团队</button></div>
      </div>
      <section id="tp-goal-editor" hidden>
        <label class="tp-field-label" for="tp-goal-edit">编辑共同目标</label>
        <textarea class="tp-textarea" rows="6" maxlength="6000" id="tp-goal-edit"></textarea>
        <p class="tp-goal-help">新目标从下一轮生效。保存不会自动启动团队。</p>
        <div id="tp-goal-error" role="alert" class="tp-error" hidden></div>
        <div class="tp-row">
          <button class="tp-btn tp-primary" data-action="save-goal" type="button">保存目标</button>
          <button class="tp-btn" data-action="cancel-goal" type="button">取消</button>
        </div>
      </section>
      <section id="tp-role-editor" hidden aria-label="成员运行设置">
        <h3 class="tp-eyebrow" id="tp-role-editor-title">成员运行设置</h3>
        <div class="tp-field"><span class="tp-field-label">模型</span><div id="tp-role-model" class="tp-row"></div></div>
        <label class="tp-field"><span class="tp-field-label">思考强度</span><select id="tp-role-effort" class="tp-select" aria-label="思考强度"></select></label>
        <p class="tp-goal-help">只修改这名成员。保存后影响下一轮及后续续聊；不会重复启动已完成的回合，也不要求重建团队。</p>
        <div id="tp-role-error" role="alert" class="tp-error" hidden></div>
        <div class="tp-row"><button class="tp-btn tp-primary" data-action="save-role" type="button">保存成员设置</button><button class="tp-btn" data-action="cancel-role" type="button">取消</button></div>
      </section>
      <section id="tp-roster-editor" hidden aria-label="添加团队成员">
        <h3 class="tp-eyebrow">添加成员到此团队</h3>
        <div id="tp-member-fields"></div>
        <p class="tp-goal-help">新成员会加入当前名单，不会重置其他成员。运行中的团队在下一轮安排新成员；待命或已结束的团队不会自动启动，点「继续」或单独给新成员发消息后才开始。新成员会调用所选引擎并可能产生费用。</p>
        <div id="tp-roster-error" role="alert" class="tp-error" hidden></div>
        <div class="tp-row"><button class="tp-btn tp-primary" data-action="save-add-member" type="button">确认添加成员</button><button class="tp-btn" data-action="cancel-add-member" type="button">取消</button></div>
      </section>
      <section id="tp-work-editor" hidden>
        <div id="tp-work-field"></div>
        <p class="tp-goal-help" id="tp-work-note"></p>
        <div id="tp-work-error" role="alert" class="tp-error" hidden></div>
        <div class="tp-row">
          <button class="tp-btn tp-primary" data-action="save-workspace" type="button">保存工作区</button>
          <button class="tp-btn" data-action="cancel-workspace" type="button">取消</button>
        </div>
      </section>
      <div id="tp-team" hidden></div>
    </div>
    <div id="tp-compose" class="tp-compose" hidden>
      <div class="tp-compose-box"><select id="tp-recipient" class="tp-select tp-small" aria-label="消息收件人" title="选择收件人；运行中优先直接转入对应成员会话，不能安全转入时排队到下一轮" style="flex:0 0 auto;max-width:108px;margin-bottom:3px"><option value="all">全体成员</option></select><textarea id="tp-message" rows="1" placeholder="向全体成员发消息…" aria-label="发送消息"></textarea><button id="tp-send" class="tp-send" type="button" title="发送" aria-label="发送">↑</button></div>
      <div class="tp-compose-foot"><span id="tp-compose-status">消息会直接进入成员上下文；唤醒待命团队可能产生费用</span><span><kbd>⌘ / Ctrl</kbd> + <kbd>Enter</kbd> 发送</span></div>
    </div>
    <div id="tp-toast" class="tp-toast" role="status"></div>`
  const page = document.getElementById('team-pulse-page') || document.body
  page.appendChild(root)
  const $ = id => root.querySelector('#' + id)
  const bodyEl = $('tp-body'), formEl = $('tp-form'), teamEl = $('tp-team'), composeEl = $('tp-compose')
  const msgEl = $('tp-message'), sendBtn = $('tp-send'), toastEl = $('tp-toast')
  const formErr = $('tp-form-error')

  function toast(text) {
    toastEl.textContent = text; toastEl.classList.add('tp-show'); clearTimeout(toastTimer)
    toastTimer = setTimeout(() => toastEl.classList.remove('tp-show'), 2200)
  }
  function formError(text) { formErr.textContent = text || ''; formErr.hidden = !text }
  function linkError(text) { const el = $('tp-link-error'); if (el) { el.textContent = text || ''; el.hidden = !text } }
  function collectForm() {
    if (!$('tp-goal')) return
    draft.goal = $('tp-goal').value; draft.title = $('tp-team-title').value; draft.workspace = $('tp-workspace').value
    draft.roles = [...root.querySelectorAll('#tp-roles-form .tp-role-edit')].map(el => ({
      title: el.querySelector('[data-f=title]').value, instructions: el.querySelector('[data-f=instructions]').value,
      engine: el.querySelector('[data-f=engine]').value, model: el.querySelector('[data-f=model]')?.value || '',
      effort: el.querySelector('[data-f=effort]').value, command: el.querySelector('[data-f=command]')?.value || '',
      peerId: el.querySelector('[data-f=peerId]')?.value || '', workspace: el.querySelector('[data-f=workspace]')?.value || '', remoteWorkspace: el.querySelector('[data-f=remoteWorkspace]')?.value || '',
    }))
  }
  function renderRolesEditor() {
    const box = $('tp-roles-form'); if (!box) return
    box.innerHTML = draft.roles.map((r, i) => `
      <div class="tp-role-edit" data-index="${i}">
        <div class="tp-role-edit-head"><span class="tp-role-num">${String(i + 1).padStart(2, '0')}</span><input class="tp-input tp-grow" data-f="title" value="${esc(r.title)}" placeholder="职位名，如：视觉设计 / 后端工程 / 事实核查" maxlength="50" aria-label="第 ${i + 1} 位职位名"><button type="button" class="tp-remove" data-remove="${i}" title="移除这个职位" ${draft.roles.length <= 1 ? 'disabled' : ''}>×</button></div>
        <textarea class="tp-textarea" data-f="instructions" rows="2" placeholder="这个职位负责什么、交付什么？（可选，但写清职责协作会更顺）" aria-label="职位职责">${esc(r.instructions)}</textarea>
        <div class="tp-row tp-meta-row"><select class="tp-select" data-f="engine" aria-label="使用的引擎" style="flex:0 0 118px">${(data?.engines || [{ id: 'dsh', label: 'DeepSeek Harness' }, { id: 'codex', label: 'Codex' }, { id: 'claude', label: 'Claude Code' }, { id: 'custom', label: '自定义 CLI' }, { id: 'echo', label: '演练 · 不调用模型' }]).map(e => `<option value="${esc(e.id)}" ${e.id === r.engine ? 'selected' : ''}>${esc(e.label)}</option>`).join('')}</select>${modelControl(r)}<select class="tp-select" data-f="effort" aria-label="推理强度" title="只显示当前引擎和模型支持的档位" style="flex:0 0 88px">${effortOptionsHtml(r.engine, r.model, r.effort, false, r.peerId || '')}</select></div>
        ${locationControl(r)}
        ${r.engine === 'custom' ? `<input class="tp-input tp-mono" data-f="command" value="${esc(r.command || '')}" placeholder="例如：my-agent --model fast {prompt_file}" aria-label="自定义 CLI 命令" style="margin-top:8px">` : ''}
      </div>`).join('')
    $('tp-role-count').textContent = `· ${draft.roles.length} 位`
  }
  let newMember = null, rosterBusy = false
  function collectMember() {
    if (!newMember) return
    for (const el of root.querySelectorAll('#tp-member-fields [data-f]')) {
      if (el.dataset.f !== 'effort') newMember[el.dataset.f] = el.value
    }
    const effort = $('tp-member-fields')?.querySelector('[data-f=effort]')?.value
    if (effort) newMember.effort = effort
  }
  function renderMemberEditor() {
    const box = $('tp-member-fields'); if (!box || !newMember) return
    const r = newMember
    box.innerHTML = `<div class="tp-role-edit tp-member-edit">
      <div class="tp-role-edit-head"><span class="tp-role-num">NEW</span><input class="tp-input tp-grow" data-f="title" value="${esc(r.title)}" placeholder="新成员职位名，如：安全审查 / 数据分析" maxlength="50" aria-label="新成员职位名"></div>
      <textarea class="tp-textarea" data-f="instructions" rows="2" placeholder="这位新成员负责什么、交付什么？（可选）" aria-label="新成员职责">${esc(r.instructions)}</textarea>
      <div class="tp-row tp-meta-row"><select class="tp-select" data-f="engine" aria-label="新成员使用的引擎" style="flex:0 0 118px">${(data?.engines || [{ id: 'dsh', label: 'DeepSeek Harness' }, { id: 'codex', label: 'Codex' }, { id: 'claude', label: 'Claude Code' }, { id: 'custom', label: '自定义 CLI' }, { id: 'echo', label: '演练 · 不调用模型' }]).map(e => `<option value="${esc(e.id)}" ${e.id === r.engine ? 'selected' : ''}>${esc(e.label)}</option>`).join('')}</select>${modelControl(r)}<select class="tp-select" data-f="effort" aria-label="新成员推理强度" style="flex:0 0 88px">${effortOptionsHtml(r.engine, r.model, r.effort, false, r.peerId || '')}</select></div>
      ${locationControl(r)}
      ${r.engine === 'custom' ? `<input class="tp-input tp-mono" data-f="command" value="${esc(r.command || '')}" placeholder="例如：my-agent --model fast {prompt_file}" aria-label="新成员自定义 CLI 命令" style="margin-top:8px">` : ''}
    </div>`
  }
  function modelControl(r) {
    const def = engineDef(r.engine, r.peerId || '')
    const models = Array.isArray(def?.models) ? def.models : []
    if (r.engine === 'custom' || !models.length) {
      const placeholder = r.engine === 'echo' ? '演练不需要模型' : r.engine === 'custom' ? '模型名（可选，写入 {model} 占位符）' : '模型（留空用 CLI 默认）'
      return `<input class="tp-input tp-grow" data-f="model" value="${esc(r.model || '')}" placeholder="${placeholder}" aria-label="模型" ${r.engine === 'echo' ? 'disabled' : ''}>`
    }
    const options = [...models]
    if (r.model && !options.some(m => m.value === r.model)) options.push({ value: r.model, label: r.model + '（原值）' })
    return `<select class="tp-select tp-grow" data-f="model" aria-label="模型">${options.map(m => `<option value="${esc(m.value)}" ${m.value === (r.model || '') ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select>`
  }
  function locationControl(r) {
    const peers = data?.link?.peers || []
    const known = peers.some(p => p.id === r.peerId) || !r.peerId
    return `<div class="tp-row tp-meta-row" style="margin-top:8px;align-items:flex-start">
      <select class="tp-select" data-f="peerId" aria-label="在哪台电脑上运行" style="flex:0 0 152px" title="选择成员在哪台电脑上运行">
        <option value="">本机 · ${esc(data?.link?.name || '这台电脑')}</option>
        ${peers.map(p => `<option value="${esc(p.id)}" ${p.id === r.peerId ? 'selected' : ''} ${p.online ? '' : 'disabled'}>${esc(p.name)} · ${p.online ? '在线' : '离线'}${p.platform ? ' · ' + esc(p.platform) : ''}</option>`).join('')}
        ${known ? '' : `<option value="${esc(r.peerId)}" selected>已移除的电脑</option>`}
      </select>
    </div>
    ${workspaceField(r)}`
  }
  function workspaceField(role, editing = false) {
    const remote = !!role?.peerId
    const label = remote ? '远程工作目录' : (role ? '该成员的本机工作目录' : '本机项目工作目录')
    const value = remote ? role?.remoteWorkspace : role?.workspace
    return `<div class="tp-field tp-workspace" data-peer="${esc(role?.peerId)}">
      <span class="tp-field-label">${label}</span>
      <div class="tp-inputrow">
        <input ${editing ? 'id="tp-work-edit"' : remote ? 'data-f="remoteWorkspace"' : (role ? 'data-f="workspace"' : 'id="tp-workspace"')} class="tp-input tp-mono" value="${esc(value)}" placeholder="${role ? '可单独指定；留空沿用团队目录' : '填写本机绝对路径或浏览选择'}" aria-label="${label}" spellcheck="false">
        <button type="button" class="tp-btn tp-small" data-browse aria-expanded="false">浏览</button>
      </div>
      <div class="tp-path-list" aria-live="polite" hidden></div>
    </div>`
  }

  async function browse(box, path) {
    const panel = box.querySelector('.tp-path-list')
    panel.hidden = false
    box.querySelector('[data-browse]').setAttribute('aria-expanded', 'true')
    const pending = document.createElement('span')
    pending.textContent = '正在读取目录…'
    panel.replaceChildren(pending)
    const peerId = box.dataset.peer
    const row = (dir, choose = true) => {
      const p = typeof dir === 'string' ? dir : dir.path
      if (!p || dir.exists === false) return ''
      const name = dir.name || dir.label || p
      return `<div class="tp-path-row"><button type="button" data-dir="${esc(p)}" title="${esc(p)}">${esc(name)}${name !== p ? `<small>${esc(p)}</small>` : ''}</button>
        ${choose ? `<button type="button" data-pick="${esc(p)}" class="tp-btn tp-small">选用</button>` : ''}</div>`
    }
    try {
      const home = path === undefined
      const result = home ? await api('/api/workspaces', { peerId }) : await api('/api/fs/list', { peerId, path })
      if (!panel.contains(pending)) return
      const heading = home ? '可用工作区' : '当前目录'
      const here = !home && result.path ? row({ path: result.path, name: heading }) : ''
      const dirs = home ? result.workspaces : result.dirs
      const controls = home ? '<button type="button" class="tp-link-textbtn" data-dir="">浏览磁盘</button>' :
        `<button type="button" class="tp-link-textbtn" data-home>工作区</button>
         ${result.parent ? `<button type="button" class="tp-link-textbtn" data-dir="${esc(result.parent)}">上一级</button>` : ''}`
      const list = (dirs || []).map(d => row(d)).join('')
      const paths = new Set((dirs || []).map(d => d.path || d))
      const roots = home || !result.path ? (result.roots || []).filter(d => !paths.has(d.path || d)).map(d => row(d, false)).join('') : ''
      panel.innerHTML = `<div class="tp-row">${esc(result.platform || heading)}${controls}</div>${here}${list || '<small>暂无目录，可手动输入路径</small>'}${roots}`
      panel.scrollTop = 0
    } catch (err) {
      if (panel.contains(pending)) pending.textContent = err.message + '。可手动填写路径。'
    }
  }

  function closeBrowser(box) {
    const panel = box.querySelector('.tp-path-list')
    panel.hidden = true
    panel.replaceChildren()
    box.querySelector('[data-browse]').setAttribute('aria-expanded', 'false')
  }
  function renderForm() {
    $('tp-goal-editor').hidden = true
    $('tp-work-editor').hidden = true
    $('tp-role-editor').hidden = true
    newMember = null; $('tp-roster-editor').hidden = true
    closeBrowser($('tp-workspace').closest('.tp-workspace'))
    formEl.hidden = false; teamEl.hidden = true; composeEl.hidden = true
    $('tp-goal').value = draft.goal; $('tp-team-title').value = draft.title; $('tp-workspace').value = draft.workspace
    renderRolesEditor(); $('tp-new').textContent = '＋ 新团队'; $('tp-new').classList.remove('tp-primary')
    $('tp-cancel-form').hidden = !data?.activeTeam
    formError('')
  }
  function renderTeam() {
    formEl.hidden = true; teamEl.hidden = false; composeEl.hidden = false
    $('tp-new').textContent = '＋ 新团队'; $('tp-new').classList.remove('tp-primary')
    if (busy) sendBtn.disabled = true
  }
  function updateRecipient(team) {
    const sel = $('tp-recipient'); if (!sel) return
    const previous = sel.value
    const roles = team?.roles || []
    sel.innerHTML = '<option value="all">全体成员</option>' + roles.map(r => `<option value="${esc(r.id)}">${esc(r.id + ' · ' + r.title)}</option>`).join('')
    sel.value = data?.supportsTargetedMessages !== false && roles.some(r => r.id === previous) ? previous : 'all'
    sel.title = data?.supportsTargetedMessages === false ? '当前后端只支持发给全体；定向消息需要更新插件后端后启用' : '选择收件人；运行中优先直接转入对应成员的会话，不能安全转入时排队到后续轮次'
    const target = sel.value === 'all' ? '全体' : (roles.find(r => r.id === sel.value)?.title || sel.value)
    msgEl.placeholder = `向${target}发消息…`; msgEl.setAttribute('aria-label', `向${target}发送消息`)
    sendBtn.title = `发送给${target}`
  }
  function setMode(next) {
    if (mode === next) return
    if (mode !== 'form' && next === 'form') collectForm()
    mode = next
    if (mode === 'form') renderForm(); else renderTeam()
  }

  async function copyText(text, okMessage) {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text)
      else {
        const area = document.createElement('textarea'); area.value = text; area.style.position = 'fixed'; area.style.opacity = '0'; root.appendChild(area); area.select()
        if (!document.execCommand('copy')) throw new Error('copy failed')
        area.remove()
      }
      toast(okMessage || '已复制')
    } catch { toast('浏览器没有允许复制，请选中文本后手动复制') }
  }
  function inviteText() {
    if (!linkInfo?.endpoints?.length || !linkInfo?.key) return ''
    return `Team Pulse 跨机连接\nIP:端口：${$('tp-link-endpoint').value || linkInfo.endpoints[0]}\n密钥：${linkInfo.key}`
  }
  async function loadLinkInfo(message) {
    linkError('')
    try {
      linkInfo = await api('/api/link/credentials', {})
      const select = $('tp-link-endpoint'); const previous = select.value
      select.innerHTML = (linkInfo.endpoints || []).map(x => `<option value="${esc(x)}">${esc(x)}</option>`).join('')
      if (linkInfo.endpoints?.includes(previous)) select.value = previous
      $('tp-link-key').value = linkInfo.key || ''
      $('tp-link-key').type = 'password'; $('tp-link-reveal').textContent = '显示'
      $('tp-link-offer').hidden = !linkInfo.running
      if (linkInfo.error) linkError('跨机监听未启动：' + linkInfo.error)
      else if (message) toast(message)
      linkRenderSig = ''; renderLink()
    } catch (err) { linkError(err.message) }
  }
  function renderLink() {
    const l = data?.link
    if (!l) return
    const online = l.peers.filter(p => p.online).length
    const sig = JSON.stringify(l)
    if (sig === linkRenderSig) return
    linkRenderSig = sig
    const badge = $('tp-link-summary')
    badge.textContent = l.running ? (l.peers.length ? `已连接 ${online}/${l.peers.length}` : '本机可见') : '本机未就绪'
    badge.classList.toggle('tp-link-online', l.running && online > 0)
    $('tp-link-count').textContent = l.peers.length ? `· ${l.peers.length} 台` : ''
    if (!l.running) linkError('跨机监听未启动：' + (l.error || '未知原因'))
    const box = $('tp-link-peers')
    if (!l.peers.length) { box.innerHTML = '<div class="tp-link-empty">还没有连接其他电脑。在本机上方获取邀请，或填入另一台电脑分享的地址和密钥。</div>'; return }
    box.innerHTML = l.peers.map(p => {
      const remote = p.remote
      const team = remote?.activeTeam
      const state = p.online ? '在线' : '离线'
      const roleBits = team?.roles?.map(r => `<span class="tp-link-role ${esc(r.status)}">${esc(r.id)} · ${esc(r.title)} · ${esc(r.engine)} · ${esc(roleStatusLabel[r.status] || r.status)} · 子代理 ${Number(r.subagentRuns) || 0}</span>`).join('') || ''
      const recent = team?.recentMessages?.slice(-3).map(m => `<div class="tp-peer-line">${esc(m.fromTitle || m.from)} → ${esc(m.to === 'all' ? '全体' : m.to)} · ${esc(m.text)}</div>`).join('') || ''
      const teamLine = team ? `<div class="tp-link-team"><b>${esc(team.title)}</b><span>${esc(teamStatusLabel[team.status] || team.status)} · 第 ${Number(team.round) || 0} 轮</span></div>
        <div class="tp-peer-line">${esc(team.goal)}</div><div class="tp-link-roles">${roleBits}</div>${recent}` : '<div class="tp-link-team tp-link-muted">暂未启动团队</div>'
      return `<article class="tp-link-peer" data-peer="${esc(p.id)}"><div class="tp-link-peer-head"><span class="tp-link-dot ${p.online ? 'on' : ''}"></span><b>${esc(remote?.name || p.name)}</b><span class="tp-link-state ${p.online ? 'on' : ''}">${state}</span><button type="button" class="tp-link-remove" data-unlink="${esc(p.id)}" title="移除这台电脑">移除</button></div><div class="tp-link-addr">${esc(p.address)}${remote?.platform ? ' · ' + esc(remote.platform) : ''}${p.lastSeen ? ' · ' + (p.online ? '刚刚同步' : dateText(p.lastSeen) + ' 最后在线') : ''}</div>${p.error && !p.online ? `<div class="tp-link-peererr">${esc(p.error)}</div>` : ''}${teamLine}</article>`
    }).join('')
  }

  // Opening a blank draft must never read the previous team back out of the
  // hidden form DOM. `draft` is the single source of truth.
  $('tp-new').addEventListener('click', () => { mode = 'form'; renderForm(); $('tp-goal')?.focus({ preventScroll: true }) })
  $('tp-cancel-form').addEventListener('click', () => { if (data?.activeTeam) { setMode('team'); renderSignature = '' } })
  $('tp-add-role').addEventListener('click', () => { collectForm(); if (draft.roles.length >= 12) return toast('最多 12 位直接成员，成员可以再开自己的子代理'); draft.roles.push(blankRole()); renderRolesEditor(); const list = root.querySelectorAll('.tp-role-edit'); list[list.length - 1]?.querySelector('[data-f=title]')?.focus() })
  root.addEventListener('input', e => {
    const t = e.target
    if (t === $('tp-goal')) draft.goal = t.value
    if (t === $('tp-team-title')) draft.title = t.value
    if (t === $('tp-workspace')) draft.workspace = t.value
    if (t.closest('#tp-form') && t.matches('[data-f]')) { const ed = t.closest('.tp-role-edit'); if (ed && t.dataset.f) draft.roles[Number(ed.dataset.index)][t.dataset.f] = t.value }
    if (t.closest('#tp-member-fields') && t.matches('[data-f]')) { collectMember(); if (t.dataset.f === 'title' || t.dataset.f === 'instructions' || t.dataset.f === 'command') newMember[t.dataset.f] = t.value }
    if (t === msgEl) { t.style.height = 'auto'; t.style.height = Math.min(98, t.scrollHeight) + 'px' }
  })
  root.addEventListener('change', async e => {
    const t = e.target
    if (!newMember && (t.matches('[data-f=engine]') || t.matches('[data-f=peerId]') || t.matches('.tp-role-edit [data-f=model]'))) {
      collectForm()
      const role = draft.roles[Number(t.closest('.tp-role-edit').dataset.index)]
      if (t.dataset.f === 'peerId') { role.remoteWorkspace = ''; role.effort = effectiveEffort(role) }
      if (t.dataset.f === 'engine') { role.model = ''; role.effort = defaultEffortFor(role.engine, role.model, role.peerId || '') }
      if (t.dataset.f === 'model') role.effort = effectiveEffort(role)
      renderRolesEditor()
    }
    if (newMember && (t.matches('[data-f=engine]') || t.matches('[data-f=peerId]') || t.matches('.tp-role-edit [data-f=model]') || t.matches('[data-f=effort]'))) {
      collectMember()
      if (t.dataset.f === 'peerId') { newMember.remoteWorkspace = ''; newMember.workspace = ''; newMember.effort = effectiveEffort(newMember) }
      if (t.dataset.f === 'engine') { newMember.model = ''; newMember.effort = defaultEffortFor(newMember.engine, newMember.model, newMember.peerId || '') }
      if (t.dataset.f === 'model') newMember.effort = effectiveEffort(newMember)
      renderMemberEditor()
    }
    if (t.matches('#tp-role-model [data-f=model]')) {
      const panel = $('tp-role-editor'); const model = t.value || ''
      const old = $('tp-role-effort').value
      const peerId = panel.dataset.peerId || ''
      const allowed = effortsFor(panel.dataset.engine, model, peerId)
      const chosen = allowed.includes(old) ? old : defaultEffortFor(panel.dataset.engine, model, peerId)
      $('tp-role-effort').innerHTML = effortOptionsHtml(panel.dataset.engine, model, chosen, true, peerId)
    }
    if (t.id === 'tp-history' && t.value && t.value !== data?.activeTeam?.id) {
      try { const r = await api('/api/active', { teamId: t.value }); revision++; data = { ...data, ...r }; renderSignature = ''; renderSnapshot() }
      catch (err) { toast(err.message) }
    }
    if (t.id === 'tp-recipient') updateRecipient(teamView(data.activeTeam))
  })
  root.addEventListener('click', async e => {
    const box = e.target.closest('.tp-workspace')
    if (box) {
      const dir = e.target.closest('[data-dir]')
      if (e.target.matches('[data-pick]')) {
        const input = box.querySelector('input')
        input.value = e.target.dataset.pick
        input.dispatchEvent(new Event('input', { bubbles: true }))
        closeBrowser(box)
        input.focus()
      } else if (dir) await browse(box, dir.dataset.dir)
      else if (e.target.matches('[data-home]')) await browse(box)
      else if (e.target.matches('[data-browse]')) {
        if (box.querySelector('.tp-path-list').hidden) await browse(box)
        else closeBrowser(box)
      }
      return
    }
    if (e.target.id === 'tp-link-refresh') { await loadLinkInfo('已刷新本机连接信息'); return }
    if (e.target.id === 'tp-link-reveal') { const k = $('tp-link-key'); k.type = k.type === 'password' ? 'text' : 'password'; e.target.textContent = k.type === 'password' ? '显示' : '隐藏'; return }
    if (e.target.id === 'tp-link-copy-key') { await copyText(linkInfo?.key || '', '本机密钥已复制'); return }
    if (e.target.id === 'tp-link-copy-invite') { const text = inviteText(); if (text) await copyText(text, '地址和密钥已复制，发给对方即可'); return }
    if (e.target.id === 'tp-link-connect') {
      if (linkBusy) return
      const address = $('tp-link-address').value.trim(), key = $('tp-link-keyinput').value.trim()
      if (!address || !key) { linkError('请填写对方的 IP:端口 和连接密钥'); return }
      linkBusy = true; e.target.disabled = true; const old = e.target.textContent; e.target.textContent = '正在握手…'; linkError('')
      try {
        await api('/api/link/connect', { address, key })
        $('tp-link-keyinput').value = ''
        const latest = await api('/api/state'); data = latest; linkRenderSig = ''
        if (linkInfo) await loadLinkInfo('已连接，对方也已记下本机')
        else renderLink()
        if (mode === 'team') renderSnapshot()
        else if (mode === 'form') { collectForm(); renderRolesEditor() }
      } catch (err) { linkError(err.message) }
      finally { linkBusy = false; e.target.disabled = false; e.target.textContent = old }
      return
    }
    const unlink = e.target.closest('[data-unlink]')
    if (unlink) {
      const peer = data?.link?.peers?.find(p => p.id === unlink.dataset.unlink); if (!peer) return
      if (!window.confirm(`移除已连接的电脑「${peer.remote?.name || peer.name}」？\n这只是从本机移除；对方电脑不会收到通知，如需断开也请在对方那里移除。`)) return
      try { await api('/api/link/remove', { id: peer.id }); const latest = await api('/api/state'); data = latest; linkRenderSig = ''; renderLink(); toast('已移除') } catch (err) { linkError(err.message) }
      return
    }
    const rem = e.target.closest('[data-remove]')
    if (rem) { collectForm(); if (draft.roles.length > 1) { draft.roles.splice(Number(rem.dataset.remove), 1); renderRolesEditor() } return }
    const more = e.target.closest('.tp-msg-more')
    if (more) { const card = more.closest('.tp-msg'); card.classList.toggle('tp-expanded'); more.textContent = card.classList.contains('tp-expanded') ? '收起' : '展开全文'; return }
    const action = e.target.closest('[data-action]')?.dataset.action
    if (!action || !data?.activeTeam) return
    if (action === 'edit-workspace') {
      const team = data.activeTeam
      const roleId = e.target.closest('[data-role]')?.dataset.role || ''
      const role = team.roles.find(r => r.id === roleId)
      if (roleId && !role) return
      const panel = $('tp-work-editor')
      panel.dataset.team = team.id
      panel.dataset.role = roleId
      $('tp-work-field').innerHTML = workspaceField(role, true)
      $('tp-work-edit').value = role ? (role.peerId ? role.remoteWorkspace : role.workspace || team.workspace) : team.workspace || ''
      $('tp-work-note').textContent = (role ? role.title + (role.peerId ? ' · 对方设备' : ' · 本机') : '本机所有成员') + '将在下一轮使用新目录。'
      $('tp-work-error').hidden = true
      panel.hidden = false
      bodyEl.scrollTop = 0
      $('tp-work-edit').focus()
      return
    }
    if (action === 'cancel-workspace') { $('tp-work-editor').hidden = true; return }
    if (action === 'save-workspace') {
      const panel = $('tp-work-editor')
      const { team: teamId, role: roleId } = panel.dataset
      if (panel.hidden || teamId !== data.activeTeam.id) return
      const workspace = $('tp-work-edit').value.trim()
      const controls = panel.querySelectorAll('button,input')
      controls.forEach(el => { el.disabled = true })
      try {
        if (!workspace) throw new Error('请先选择或填写工作目录')
        const next = await api('/api/workspace', { teamId, roleId, workspace })
        revision++
        if (data.activeTeam.id === teamId && next.activeTeam?.id === teamId) {
          data = { ...data, ...next }
          renderSnapshot()
        }
        panel.hidden = true
        toast('已保存工作区')
        pollNow()
      } catch (err) {
        $('tp-work-error').textContent = err.message
        $('tp-work-error').hidden = false
      } finally { controls.forEach(el => { el.disabled = false }) }
      return
    }
    if (action === 'edit-goal') {
      const editor = $('tp-goal-editor')
      if (editor.hidden) {
        editor.dataset.team = data.activeTeam.id
        editor.dataset.original = data.activeTeam.goal
        $('tp-goal-edit').value = data.activeTeam.goal
        $('tp-goal-error').hidden = true
        editor.hidden = false
      }
      bodyEl.scrollTop = 0
      $('tp-goal-edit').focus()
      return
    }
    if (action === 'cancel-goal') { $('tp-goal-editor').hidden = true; return }
    if (action === 'save-goal') { await saveGoal(); return }
    if (action === 'edit-role') {
      const roleId = e.target.closest('[data-role]')?.dataset.role
      const role = data.activeTeam.roles?.find(r => r.id === roleId)
      if (!role) return
      const panel = $('tp-role-editor')
      const shownEffort = effectiveEffort(role)
      panel.dataset.team = data.activeTeam.id; panel.dataset.role = role.id; panel.dataset.engine = role.engine; panel.dataset.peerId = role.peerId || ''
      panel.dataset.original = JSON.stringify({ model: role.model || '', effort: shownEffort })
      $('tp-role-editor-title').textContent = `成员运行设置 · ${role.title} (${role.id})`
      $('tp-role-model').innerHTML = modelControl({ ...role, engine: role.engine })
      $('tp-role-effort').innerHTML = effortOptionsHtml(role.engine, role.model || '', shownEffort, true, role.peerId || '')
      $('tp-role-effort').value = shownEffort
      $('tp-role-model').querySelector('[data-f=model]')?.toggleAttribute('disabled', role.engine === 'echo')
      $('tp-role-effort').disabled = role.engine === 'echo'
      $('tp-role-error').hidden = true; panel.hidden = false; bodyEl.scrollTop = 0
      $('tp-role-model').querySelector('[data-f=model]')?.focus()
      return
    }
    if (action === 'cancel-role') { $('tp-role-editor').hidden = true; return }
    if (action === 'save-role') { await saveRole(); return }
    if (action === 'add-member') {
      if (data.activeTeam.logical || data?.supportsRosterEdit !== true) return
      newMember = blankRole('dsh')
      const panel = $('tp-roster-editor'); panel.dataset.team = data.activeTeam.id
      $('tp-role-editor').hidden = true; $('tp-roster-error').hidden = true
      renderMemberEditor(); panel.hidden = false; bodyEl.scrollTop = 0
      $('tp-member-fields').querySelector('[data-f=title]')?.focus()
      return
    }
    if (action === 'cancel-add-member') { newMember = null; $('tp-roster-editor').hidden = true; return }
    if (action === 'save-add-member') { await saveAddMember(); return }
    if (action === 'remove-role') {
      const panel = $('tp-roster-editor')
      if (rosterBusy) return
      const roleId = e.target.closest('[data-role]')?.dataset.role
      const role = data.activeTeam.roles?.find(r => r.id === roleId)
      const team = data.activeTeam
      if (!role || team.logical || data?.supportsRosterEdit !== true) return
      if (team.roles.filter(r => !r.removing).length <= 1) { toast('团队至少保留一名成员；要结束这次协作请解散团队'); return }
      if (!window.confirm(`从「${team.title}」移除成员「${role.title}」（${role.id}）？\n若它正在工作，将中止它的当前执行及等待中的重试；其他成员不受影响。\n已产生的协作消息、文件和接收端的历史副本不会删除。`)) return
      rosterBusy = true; renderSignature = ''; renderSnapshot()
      try {
        const r = await api('/api/roles/remove', { teamId: team.id, roleId })
        revision++
        if (data.activeTeam?.id === team.id && r.activeTeam?.id === team.id) data = { ...data, ...r }
        toast('成员已移除；其他成员的执行与历史保持不变')
      } catch (err) { toast(err.message) } finally { rosterBusy = false; renderSignature = ''; renderSnapshot() }
      return
    }
    try {
      if (action === 'stop') { await api('/api/stop', { teamId: data.activeTeam.id }); toast('已请求停止，正在收尾…') }
      if (action === 'dismiss') {
        const doomed = teamView(data.activeTeam)
        if (!window.confirm(`解散旧团队「${doomed.title}」？\n会从团队列表移除这次协作；共同工作目录和成员写的文件不会删除。`)) return
        const r = await api('/api/teams/delete', { teamId: data.activeTeam.id })
        revision++; data = r; renderSignature = ''; linkRenderSig = ''
        if (!data.activeTeam) { mode = 'form'; renderForm() } else renderSnapshot()
        toast('旧团队已解散，工作文件保留')
        return
      }
      if (action === 'resume') {
        if (!window.confirm('继续会再次调用团队成员的引擎，可能产生新的模型费用。确定继续吗？')) return
        await api('/api/resume', { teamId: data.activeTeam.id }); toast('团队已继续'); if (mode === 'form') { mode = 'team'; renderTeam() }
      }
      pollNow()
    } catch (err) { toast(err.message) }
  })
  root.addEventListener('keydown', e => {
    if (e.target.closest('.tp-role-edit') && e.key === 'Enter' && e.metaKey) { e.preventDefault(); $('tp-launch').click() }
    if (e.target === msgEl && e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing) { e.preventDefault(); sendMessage() }
  })
  $('tp-link-details').addEventListener('toggle', e => { if (e.target.open && !linkInfo) loadLinkInfo() })
  let revision = 0
  async function saveGoal() {
    const editor = $('tp-goal-editor')
    const teamId = editor.dataset.team
    const goal = $('tp-goal-edit').value.trim()
    const error = $('tp-goal-error')
    if (editor.hidden || data?.activeTeam?.id !== teamId || $('tp-goal-edit').disabled) return
    if (!goal) { error.textContent = '目标不能为空'; error.hidden = false; return }
    if (editor.dataset.original !== data.activeTeam.goal && !window.confirm('目标已在另一处更新，仍要用当前草稿覆盖吗？')) return
    const controls = editor.querySelectorAll('button,textarea')
    controls.forEach(el => { el.disabled = true })
    try {
      const snapshot = await api('/api/goal', { teamId, goal })
      revision++
      if (data.activeTeam?.id === teamId && snapshot.activeTeam?.id === teamId) {
        data = { ...data, ...snapshot }
        renderSnapshot()
      }
      editor.hidden = true
      toast('目标已保存，下一轮生效')
      pollNow()
    } catch (err) { error.textContent = err.message; error.hidden = false }
    finally { controls.forEach(el => { el.disabled = false }) }
  }
  async function saveRole() {
    const panel = $('tp-role-editor'), error = $('tp-role-error'), teamId = panel.dataset.team, roleId = panel.dataset.role
    if (panel.hidden || data?.activeTeam?.id !== teamId || $('tp-role-effort').disabled) return
    const role = data.activeTeam.roles?.find(r => r.id === roleId); if (!role) return
    const model = $('tp-role-model').querySelector('[data-f=model]')?.value || ''
    const effort = $('tp-role-effort').value || defaultEffortFor(role.engine, model, role.peerId || '')
    const current = JSON.stringify({ model: role.model || '', effort: effectiveEffort(role) })
    if (current !== panel.dataset.original && !window.confirm('成员设置已在另一处更新，仍要用当前选择覆盖吗？')) return
    const controls = panel.querySelectorAll('button,select,input')
    controls.forEach(el => { el.disabled = true }); error.hidden = true
    try {
      const snapshot = await api('/api/role', { teamId, roleId, model, effort })
      revision++
      if (data.activeTeam?.id === teamId && snapshot.activeTeam?.id === teamId) { data = { ...data, ...snapshot }; renderSnapshot() }
      panel.hidden = true; toast('成员模型与思考强度已保存，下一轮生效'); pollNow()
    } catch (err) { error.textContent = err.message; error.hidden = false }
    finally { controls.forEach(el => { el.disabled = false }) }
  }
  async function saveAddMember() {
    const panel = $('tp-roster-editor'), error = $('tp-roster-error'), team = data?.activeTeam
    if (rosterBusy || !newMember || panel.hidden || panel.dataset.team !== team?.id || !team || team.logical) return
    collectMember(); error.hidden = true
    const role = { ...newMember, title: String(newMember.title || '').trim(), instructions: String(newMember.instructions || '').trim(), command: String(newMember.command || '').trim() }
    const fail = text => { error.textContent = text; error.hidden = false }
    if (!role.title) return fail('给新成员填一个职位名。')
    if (role.peerId && !role.remoteWorkspace.trim()) return fail('这位成员被安排到另一台电脑，请填写那台电脑上的绝对工作目录。')
    if (role.engine === 'custom' && !role.command) return fail('自定义 CLI 需要填写启动命令。')
    const controls = panel.querySelectorAll('button,select,input,textarea')
    rosterBusy = true; controls.forEach(el => { el.disabled = true })
    try {
      const snapshot = await api('/api/roles/add', { teamId: team.id, role })
      revision++
      if (data.activeTeam?.id === team.id && snapshot.activeTeam?.id === team.id) data = { ...data, ...snapshot }
      newMember = null; panel.hidden = true
      toast(`已添加成员「${role.title}」；运行中的团队会在下一轮安排它`)
      pollNow()
    } catch (err) { fail(err.message) }
    finally { rosterBusy = false; controls.forEach(el => { el.disabled = false }); renderSignature = ''; renderSnapshot() }
  }
  async function launch() {
    if (busy) return
    collectForm(); formError('')
    if (!draft.goal.trim()) { formError('先写一个共同目标，团队才知道要一起完成什么。'); $('tp-goal').focus(); return }
    if (!draft.workspace.trim()) { formError('请填写一个明确的项目工作目录，成员只在这个文件夹里动手。'); $('tp-workspace').focus(); return }
    if (draft.roles.some(r => !r.title.trim())) { formError('每位成员都需要一个职位名。请填写或移除空白职位。'); return }
    if (draft.roles.some(r => r.engine === 'custom' && !r.command.trim())) { formError('选了「自定义 CLI」的成员需要填写启动命令。'); return }
    if (draft.roles.some(r => r.peerId && !r.remoteWorkspace.trim())) { formError('有成员被指派到另一台电脑，请填写那台电脑上的绝对工作目录。'); return }
    const requestId = crypto.randomUUID()
    busy = true; const btn = $('tp-launch'); const old = btn.textContent; btn.disabled = true; btn.textContent = '正在组建…'
    try {
      const r = await api('/api/teams', { ...draft, requestId, roles: draft.roles.map(x => ({ ...x })) })
      revision++; data = { ...data, ...r }; busy = false; btn.disabled = false; btn.textContent = old
      draft = { goal: '', title: '', workspace: '', maxRounds: 0, maxMinutes: 0, roles: [blankRole(), blankRole(), blankRole()] }
      renderSignature = ''; mode = 'team'; renderTeam(); renderSnapshot(); toast('团队已启动，成员开始并行工作')
    } catch (err) {
      // The POST may have reached the host even if its response was lost. Reconcile
      // by idempotency key before showing an error or letting the user click again.
      let adopted = null
      try {
        const latest = await api('/api/state')
        if (latest.activeTeam?.requestId === requestId) adopted = latest
      } catch {}
      busy = false; btn.disabled = false; btn.textContent = old
      if (adopted) {
        data = adopted; draft = { goal: '', title: '', workspace: '', maxRounds: 0, maxMinutes: 0, roles: [blankRole(), blankRole(), blankRole()] }
        renderSignature = ''; mode = 'team'; renderTeam(); renderSnapshot(); toast('团队已在后台启动，已重新接管')
      } else formError(err.message)
    }
  }
  $('tp-launch').addEventListener('click', launch)
  async function sendMessage() {
    const text = msgEl.value.trim(); if (!text || busy) return
    if (!data?.activeTeam) return
    const willWake = !['running', 'stopping'].includes(data.activeTeam.status)
    if (willWake && !window.confirm('团队当前没有运行。发送这条消息会唤醒成员并可能产生新的模型费用。确定发送吗？')) return
    busy = true; sendBtn.disabled = true; const statusEl = $('tp-compose-status'); const old = statusEl.textContent; statusEl.textContent = '发送中…'
    const to = $('tp-recipient')?.value || 'all'
    const target = to === 'all' ? '全体成员' : (teamView(data.activeTeam)?.roles.find(r => r.id === to)?.title || to)
    if (to !== 'all' && data?.supportsTargetedMessages === false) { toast('当前后端不支持定向投递，消息未发送；请更新并重载插件'); return }
    try {
      const sent = await api('/api/messages', { teamId: data.activeTeam.id, to, text })
      const delivered = Array.isArray(sent.delivered) ? sent.delivered : []
      const accepted = sent.steered === true || delivered.includes(to)
      msgEl.value = ''; msgEl.style.height = 'auto'
      statusEl.textContent = to === 'all' && delivered.length
        ? `已直接转入 ${delivered.length} 位正在工作的成员；其余成员后续读取，等待中的会按需唤醒。`
        : accepted ? `已直接转入${target}的当前会话。`
          : `已排入${target}的收件箱；若在运行中，下一轮读取，等待时会被唤醒。`
      setTimeout(() => { if (statusEl.textContent.startsWith('已')) statusEl.textContent = old }, 4800)
      pollNow(); toast(`消息已提交给${target}`)
    } catch (err) { statusEl.textContent = old; toast(err.message) }
    finally { busy = false; sendBtn.disabled = false }
  }
  sendBtn.addEventListener('click', sendMessage)

  function roleCard(team, r) {
    const col = colorFor(r.id); const ri = retryInfo(r)
    const st = ri ? '等待重试' : (roleStatusLabel[r.status] || r.status)
    const statusClass = ri ? 'retrying' : r.status
    const engine = engineLabel(r.engine)
    const here = r.local ?? !r.peerId
    const workspace = here ? (r.workspace || team.workspace) : r.remoteWorkspace || r.workspace
    const count = Number(r.subagentRuns) || 0
    const chosenModel = r.model || (r.engine === 'dsh' ? '本机默认模型' : '')
    const actualModel = r.currentModel && r.currentModel !== r.model ? `${r.currentModel}（上轮实际${r.lastStatus === 'ERROR' ? '失败' : '完成'}；配置首选 ${chosenModel}）` : chosenModel
    const detailBits = [engine, r.nativeExecution ? '原生会话' : '', actualModel,
      here ? '本机' : '其他设备', r.remoteStatus ? '对端 · ' + (roleStatusLabel[r.remoteStatus] || r.remoteStatus) : '',
      r.effort && r.engine !== 'echo' ? (EFFORT_LABEL[r.effort] || r.effort) : '',
      r.turns ? `已执行 ${r.turns} 次` : '', `子代理调用 ${count}`].filter(Boolean)
    const thread = r.engine === 'codex' && here && /^[0-9a-f-]{36}$/i.test(r.nativeSessionId || '')
      ? `<a class="tp-thread" href="codex://threads/${r.nativeSessionId}">在 Codex 打开会话 ↗</a>` : ''
    const evidence = [workspace, r.nativeSessionId ? '会话 ' + r.nativeSessionId : '', r.nativeWarning, r.subagentEvidence]
      .filter(Boolean).map(line => `<div class="tp-role-desc">${esc(line)}</div>`).join('')
    const output = ri ? `<div class="tp-retry-banner">↻ 自动恢复中 · ${esc(retrySummary(ri))}。手动停止可取消重试；成功后清除旧错误。</div><pre class="tp-output tp-output-retry">${esc(ri.reason || '上一次尝试失败，等待重新启动成员。')}</pre>` : r.error ? `<pre class="tp-output tp-output-error">${esc(r.error)}</pre>` : r.lastOutput ? `<pre class="tp-output">${esc(r.lastOutput)}</pre>` : `<div class="tp-no-output">${r.status === 'running' ? '工作中…输出会随进度显示。' : '还没有汇报。'}</div>`
    const rosterEditable = !team.logical && data?.supportsRosterEdit === true
    const canRemove = rosterEditable && !r.removing && !rosterBusy && team.roles.filter(x => !x.removing).length > 1
    return `<details class="tp-role-card" data-role="${esc(r.id)}"><summary class="tp-role-sum"><span class="tp-avatar" style="--tp-av:${col}">${esc(r.title.slice(0, 1).toUpperCase())}</span><span class="tp-role-main"><span class="tp-role-name"><strong>${esc(r.title)}</strong><code>${esc(r.id)}</code></span><span class="tp-role-sub">${esc(engine)} · ${here ? '本机' : '远程'} · 子代理 ${count}${r.round ? ' · 第 ' + Number(r.round) + ' 轮' : ''}</span></span><span class="tp-role-state ${esc(statusClass)}"><i></i>${esc(st)}</span><span class="tp-chev">›</span></summary><div class="tp-role-detail"><div class="tp-role-meta">${detailBits.map(x => `<span class="tp-tag">${esc(x)}</span>`).join('')}</div>${thread}${evidence}${!team.logical && data?.supportsRoleConfig !== false ? '<button type="button" class="tp-btn tp-small" data-action="edit-role">更改模型与思考强度</button>' : ''}${!team.logical ? `<button type="button" class="tp-btn tp-small" data-action="edit-workspace">${r.peerId ? '更改远程工作区' : '更改本机工作区'}</button>` : ''}${rosterEditable ? `<button type="button" class="tp-btn tp-small tp-quiet-danger" data-action="remove-role" ${canRemove ? '' : 'disabled'}>${r.removing ? '正在移除…' : '移除成员'}</button>` : ''}${r.instructions ? `<div class="tp-role-desc">${esc(r.instructions)}</div>` : ''}${r.status === 'error' && !ri && r.lastOutput ? `<pre class="tp-output">${esc(r.lastOutput)}</pre>` : ''}${output}</div></details>`
  }
  function messageCard(m, team) {
    const col = m.from === 'user' ? '#ffc16b' : colorFor(m.from)
    const toName = m.to === 'all' ? '全体' : (team.roles.find(r => r.id === m.to)?.title || m.to)
    const long = (m.text || '').length > 150 || (m.text || '').split('\n').length > 3
    return `<article class="tp-msg ${m.from === 'user' ? 'tp-msg-user' : ''}" data-msg="${esc(m.id)}" style="--tp-av:${col}"><div class="tp-msg-head"><span class="tp-msg-from">${esc(m.fromTitle || m.from)}</span><span class="tp-msg-arrow">→</span><span class="tp-msg-to">${esc(toName)}</span><span class="tp-msg-time">${timeText(m.ts)}</span></div><div class="tp-msg-text">${esc(m.text)}</div>${long ? '<button type="button" class="tp-msg-more">展开全文</button>' : ''}</article>`
  }
  function teamView(team) {
    const shared = team?.logical
    if (!shared?.roles?.length) {
      const own = (team.messages || []).map((m, i) => ({ m, i })).sort((a, b) => (Number(b.m.ts) || 0) - (Number(a.m.ts) || 0) || b.i - a.i).map(x => x.m)
      return { ...team, messages: own }
    }
    // The dispatch snapshot can be a full round behind. Only overlay the
    // paired origin of this exact team. Local controls retain the receiver ID.
    const origin = data.link?.peers?.find(p => p.online && p.id === shared.originNodeId)?.remote?.activeTeam
    const live = origin?.hosting === 'local' && origin.originNodeId === shared.originNodeId &&
      (origin.logicalId || origin.id) === shared.id ? origin : null
    const roles = shared.roles.map(r => {
      const local = team.roles.find(x => x.id === r.id)
      const latest = live?.roles?.find(x => x.id === r.id)
      return local ? { ...r, ...local, local: true } : { ...r, ...latest, local: false }
    })
    const messages = new Map()
    for (const m of [...(shared.messages || []), ...(live?.recentMessages || []), ...(team.messages || [])]) {
      messages.set(m.id || JSON.stringify([m.ts, m.from, m.to, m.text]), m)
    }
    return { ...team, title: shared.title || team.title, round: live?.round || team.round, roles,
      messages: [...messages.values()].map((m, i) => ({ m, i })).sort((a, b) => (Number(b.m.ts) || 0) - (Number(a.m.ts) || 0) || b.i - a.i).map(x => x.m) }
  }

  function renderSnapshot() {
    const team = teamView(data?.activeTeam)
    if ($('tp-work-editor').dataset.team !== team?.id) $('tp-work-editor').hidden = true
    if ($('tp-goal-editor').dataset.team !== team?.id) $('tp-goal-editor').hidden = true
    if ($('tp-role-editor').dataset.team !== team?.id || ($('tp-role-editor').dataset.role && !team?.roles?.some(r => r.id === $('tp-role-editor').dataset.role))) $('tp-role-editor').hidden = true
    if ($('tp-roster-editor').dataset.team !== team?.id || !team || team.logical || data?.supportsRosterEdit !== true) { newMember = null; $('tp-roster-editor').hidden = true }
    if (!team) { if (mode !== 'form') { mode = 'form'; renderForm() } return }
    if (mode === 'auto') mode = 'team'
    if (mode !== 'team') return
    const sig = JSON.stringify(team) + '|' + JSON.stringify((data.teams || []).map(t => [t.id, t.title, t.status])) + '|' + connectionLost
    if (sig === renderSignature) return
    renderSignature = sig
    updateRecipient(team)
    const openRoles = [...teamEl.querySelectorAll('.tp-role-card[open]')].map(x => x.dataset.role)
    const expandedMsgs = [...teamEl.querySelectorAll('.tp-msg.tp-expanded')].map(x => x.dataset.msg)
    const oldTop = bodyEl.scrollTop
    const newestId = team.messages?.[0]?.id || ''
    const hasNewMessage = !!newestId && !!teamEl.dataset.newestMsg && newestId !== teamEl.dataset.newestMsg
    const labels = data.teams || []
    const recovering = team.roles.map(r => retryInfo(r)).filter(Boolean)
    const teamRetry = retryInfo(team)
    const isRetrying = recovering.length > 0 || !!teamRetry
    const shownStatus = isRetrying ? 'retrying' : team.status
    const running = team.status === 'running' || team.status === 'stopping' || isRetrying
    const roleDone = team.roles.filter(r => r.status === 'done').length
    const roleRunning = team.roles.filter(r => r.status === 'running').length
    const retryText = retrySummary(teamRetry || recovering[0])
    const err = isRetrying ? `<div class="tp-retry-banner tp-team-retrying">↻ 自动恢复中，不是最终失败 · ${esc(retryText)}。点「停止」可取消重试；成员成功后旧错误会清除。${team.error ? `<br>保留的原错误：${esc(team.error)}` : ''}</div>` : team.error ? `<div class="tp-error tp-team-error">${esc(team.error)}</div>` : ''
    const conn = connectionLost ? `<div class="tp-error tp-team-error tp-reconnect">与本地 Team Pulse 服务的连接中断；以下是上次快照，正在重试。成员是否仍在工作需等服务恢复后确认。</div>` : ''
    teamEl.innerHTML = `<section class="tp-team-top"><div class="tp-team-status-row"><div style="min-width:0"><div class="tp-row" style="gap:7px;margin-bottom:4px;flex-wrap:wrap"><span class="tp-pill tp-st-${esc(shownStatus)}">${esc(isRetrying ? '自动恢复中' : (teamStatusLabel[team.status] || team.status))}</span>${labels.length > 1 ? `<select id="tp-history" class="tp-select tp-small" aria-label="切换团队" style="width:auto;max-width:165px;padding:2px 22px 2px 6px;font-size:10.5px;border-radius:7px">${labels.map(t => `<option value="${esc(t.id)}" ${t.id === team.id ? 'selected' : ''}>${esc(t.title)}</option>`).join('')}</select>` : ''}</div><h3 class="tp-team-title">${esc(team.title)}</h3></div><div class="tp-team-actions">${running ? `<button type="button" class="tp-btn tp-small tp-danger" data-action="stop" ${team.status === 'stopping' ? 'disabled' : ''}>${team.status === 'stopping' ? '停止中…' : '停止'}</button>` : `<button type="button" class="tp-btn tp-small" data-action="resume">继续</button>${!team.logical ? '<button type="button" class="tp-btn tp-small tp-quiet-danger" data-action="dismiss" title="移除旧团队，不删除工作文件">解散</button>' : ''}`}</div></div><div class="tp-section-head">
          <span class="tp-eyebrow">共同目标${team.logical ? ' · 跨机协作' : ''}</span>
          <button type="button" class="tp-btn tp-small" data-action="edit-goal">编辑目标</button>
        </div>
        <div class="tp-goal">${esc(team.goal)}</div>
        <div class="tp-section-head">
          <span class="tp-path-summary" title="${esc(team.workspace)}">${esc(team.workspace)}</span>
          <button type="button" class="tp-btn tp-small" data-action="edit-workspace">本机工作区</button>
        </div>
        <div class="tp-facts">
          <span><b>第 ${Number(team.round) || 0} 轮</b> · ${roleRunning ? `${roleRunning} 位工作中` : `${roleDone} / ${team.roles.length} 位本轮完成`}</span>
          <span>${duration(team.startedAt, team.endedAt)} · 轮次与时长不限</span>
        </div>${err}${conn}</section>
      <section class="tp-section"><div class="tp-section-head"><div class="tp-eyebrow">成员与职位 <span class="tp-count">· ${team.roles.length} 位</span></div><div class="tp-row">${!team.logical && data?.supportsRosterEdit === true ? '<button type="button" class="tp-btn tp-small" data-action="add-member" ' + (rosterBusy ? 'disabled' : '') + '>＋ 添加成员</button>' : ''}<span class="tp-section-hint">点开看职责与最近汇报</span></div></div><div class="tp-roles">${team.roles.map(r => roleCard(team, r)).join('')}</div></section>
      <section class="tp-section"><div class="tp-section-head"><div class="tp-eyebrow">协作消息 <span class="tp-count">· ${team.messages?.length || 0}</span></div><span class="tp-section-hint">新消息在上 · 长的已折叠</span></div><div class="tp-mail">${(team.messages?.length ? team.messages.map(m => messageCard(m, team)).join('') : `<div class="tp-mail-empty"><b>成员可以直接互发消息</b>发现、分工、交接、求助都会出现在这里；用户消息优先于一切。</div>`)}</div></section>`
    for (const d of teamEl.querySelectorAll('.tp-role-card')) if (openRoles.includes(d.dataset.role)) d.open = true
    for (const a of teamEl.querySelectorAll('.tp-msg')) if (expandedMsgs.includes(a.dataset.msg)) { a.classList.add('tp-expanded'); const b = a.querySelector('.tp-msg-more'); if (b) b.textContent = '收起' }
    bodyEl.scrollTop = teamEl.dataset.team === team.id ? oldTop : 0
    if (hasNewMessage && teamEl.dataset.team === team.id && oldTop < 120 && $('tp-work-editor').hidden && $('tp-goal-editor').hidden && $('tp-role-editor').hidden && $('tp-roster-editor').hidden) {
      requestAnimationFrame(() => {
        if (mode !== 'team' || !$('tp-work-editor').hidden || !$('tp-goal-editor').hidden || !$('tp-role-editor').hidden || !$('tp-roster-editor').hidden) return
        const mail = teamEl.querySelector('.tp-mail')
        if (mail) bodyEl.scrollTop += mail.getBoundingClientRect().top - bodyEl.getBoundingClientRect().top
      })
    }
    teamEl.dataset.team = team.id
    teamEl.dataset.newestMsg = newestId
    if (busy) sendBtn.disabled = true
  }

  let polling = false
  async function pollNow() {
    if (polling) return; polling = true
    try {
      const version = revision
      const j = await api('/api/state')
      if (version !== revision) return
      data = j; connectionLost = false
      if (!mode || mode === 'auto') mode = data.activeTeam ? 'team' : 'form'
      if (mode === 'form' && formEl.hidden) renderForm()
      if (mode === 'team' && (teamEl.hidden || composeEl.hidden)) renderTeam()
      renderLink()
      renderSnapshot()
    } catch (err) {
      connectionLost = true
      if (mode === 'form') formError('连接不到本地 Team Pulse 服务：' + err.message)
      else renderSnapshot()
    } finally { polling = false }
  }

  const pollTimer = setInterval(pollNow, 1450)
  window.addEventListener('beforeunload', () => { clearInterval(pollTimer); clearTimeout(toastTimer) })
  pollNow()
})()
