import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { canonicalPath as canonicalWorkspacePath, sameLocalPath as sameWorkspacePath } from './workspace-path.js'

const IS_WIN = process.platform === 'win32'
const b64url = value => Buffer.from(value).toString('base64url')
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  const abort = () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true })
})

function yamlParser() {
  for (const candidate of [
    '/Users/m/.dsh/profiles/desktop/package.json',
    path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'package.json'),
    path.join(path.dirname(process.execPath), '..', 'package.json'),
  ]) {
    try { return createRequire(candidate)('yaml') } catch {}
  }
  throw new Error('无法加载本机 DSH 的 YAML 配置解析器')
}

/** Canonical local path for comparisons; Windows paths compare case-insensitively.
 * Z: and its HKCU Network UNC target resolve to one identity even when one of
 * the two aliases is unavailable in this logon session. */
export function canonicalPath(value) {
  return canonicalWorkspacePath(value)
}

/** Whether two paths name the same local directory (handles Z: vs UNC aliases on Windows). */
export function sameLocalPath(a, b) {
  return sameWorkspacePath(a, b)
}

const isSubagentTool = name => {
  const s = String(name ?? '').trim().toLowerCase()
  if (!s) return false
  if (s.includes('subagent')) return true
  return /(?:^|[./_:-])(task|spawn_agent)(?:$|[./_:-])/i.test(s)
}

/**
 * Count real subagent tool invocations in native DSH session records on/after a
 * cursor. Understands both `tool/call` events (DSH 0.3.x desktop streams) and
 * `tool_use` content blocks (portable fixtures / older transcripts). Duplicate
 * representations of the same call id are counted once.
 */
export function collectSubagentCalls(records, afterSeq = -1) {
  const calls = []
  const seen = new Set()
  const add = (name, id, seq, eventType) => {
    const key = String(id || '').trim()
    if (key) {
      if (seen.has(key)) return
      seen.add(key)
    }
    calls.push({ id: key, name: String(name || ''), seq: Number(seq) || 0, eventType })
  }
  for (const record of records || []) {
    const event = record?.type === 'event' ? record.event : (record?.event || record)
    if (!event || !(Number(event.seq) > afterSeq)) continue
    const data = event.data || {}
    if (event.type === 'assistant/message') {
      const blocks = Array.isArray(data.message?.content) ? data.message.content : []
      for (const block of blocks) {
        if (!block) continue
        const typ = String(block.type || '')
        if (!['tool_use', 'tool-call', 'toolCall', 'tool'].includes(typ)) continue
        if (!isSubagentTool(block.name)) continue
        add(block.name, block.id || block.callId || block.toolCallId || '', event.seq, event.type)
      }
    } else if (event.type === 'tool/call' || event.type === 'tool_call') {
      const name = data.name || data.tool || data.toolName || data.message?.name
      if (isSubagentTool(name)) add(name, data.callId || data.id || data.toolCallId || '', event.seq, event.type)
    }
  }
  return calls
}

/** Pure count helper kept for acceptance tests and diagnostics. */
export function countSubagentCalls(records, afterSeq = -1) {
  return collectSubagentCalls(records, afterSeq).length
}

function subagentEvidence(calls) {
  const list = [...calls]
  if (!list.length) return ''
  const names = [...new Set(list.map(c => c.name).filter(Boolean))]
  return `DSH 原生会话事件记录 subagent×${list.length}${names.length ? `（${names.slice(0, 6).join(', ')}）` : ''}`
}

/** The final non-empty assistant text block at/after a turn cursor. */
export function extractNativeReport(records, afterSeq = -1) {
  let text = ''
  for (const record of records || []) {
    const event = record?.type === 'event' ? record.event : record
    if (!event || event.type !== 'assistant/message' || !(event.seq > afterSeq)) continue
    const blocks = event.data?.message?.content || []
    const answer = blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
    if (answer) text = answer
  }
  return text
}

/** Whether a passive native state still has accepted work to drain. */
export function nativeIdle(state) {
  return state && state.running === false && !(state.queue?.length) && !(state.pendingInput?.length)
}

/**
 * Authenticated loopback adapter to the running DSH desktop host. It creates
 * ordinary native sessions in the same Workspace registry as the GUI, then
 * submits prompts through the same RPC that the composer uses. No model SDK,
 * hidden transcript, or detached CLI is involved.
 *
 * Windows notes (DSH 0.3.0-rc.4 desktop): there is no `lsof`/`ps`, and the
 * desktop renderer token is not present; local RPC authenticates with the
 * browser-session cookie derived from ~/.dsh/.credentials.yaml. The token
 * header is kept optional for hosts that provide DSH_NEXT_NATIVE_TOKEN.
 */
/** Role-scoped native session title; the current shared goal is always visible. */
export function nativeTitle(input = {}) {
  const goal = String(input.goalSummary || '').replace(/\s+/g, ' ').trim()
  const tail = goal || String(input.teamTitle || '协作').replace(/\s+/g, ' ').trim() || '协作'
  return `Team Pulse · ${input.roleTitle || '成员'} · ${tail}`.slice(0, 80)
}

export class NativeDsh {
  constructor(options = {}) {
    this.home = options.home || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    this.pid = options.pid || process.pid
    this.token = options.token || process.env.DSH_NEXT_NATIVE_TOKEN || ''
    this.yamllo = yamlParser()
    const explicit = Number(options.port || (() => { try { return new URL(process.env.DSH_WEB_URL).port } catch { return 0 } })())
    this.candidatePorts = explicit ? [explicit] : this.discoverPortCandidates()
    this.port = this.candidatePorts[0]
    if (!this.port) throw new Error('找不到正在运行的 DSH 原生界面端口；不会改为启动后台 CLI')
    if (!this.token) this.token = this.discoverToken()
    this.authority = `127.0.0.1:${this.port}`
    this.credentialsSecret = this.loadBrowserSessionSecret()
    // Fail early with a clear error when no local credential can authenticate.
    this.makeHeaders()
  }

  discoverPortCandidates() {
    if (process.env.DSH_WEB_URL) {
      try {
        const port = Number(new URL(process.env.DSH_WEB_URL).port)
        if (port) return [port]
      } catch {}
    }
    const ports = []
    const add = value => { const p = Number(value); if (p > 0 && p !== 18821 && !ports.includes(p)) ports.push(p) }
    if (IS_WIN) {
      try {
        const out = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true }).stdout || ''
        for (const line of out.split(/\r?\n/)) {
          const cols = line.trim().split(/\s+/)
          if (cols.length < 5 || !/^TCP$/i.test(cols[0]) || !/^LISTENING$/i.test(cols[3])) continue
          if (Number(cols[4]) !== Number(this.pid)) continue
          const at = cols[1].lastIndexOf(':')
          if (at < 0) continue
          const host = cols[1].slice(0, at)
          const port = cols[1].slice(at + 1)
          if (/^(127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]|::)$/i.test(host)) add(port)
        }
      } catch {}
    } else {
      try {
        const out = spawnSync('lsof', ['-nP', '-a', '-p', String(this.pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' }).stdout || ''
        for (const line of out.split(/\r?\n/)) if (line.startsWith('n127.0.0.1:') || line.startsWith('n[::1]:')) {
          add(line.slice(line.lastIndexOf(':') + 1))
        }
      } catch {}
    }
    return ports
  }

  /** Optional desktop renderer token; absent on Windows DSH 0.3.0-rc.4. */
  discoverToken() {
    if (IS_WIN) return ''
    try {
      const env = spawnSync('ps', ['eww', '-p', String(this.pid), '-o', 'command='], { encoding: 'utf8' }).stdout || ''
      const match = env.match(/(?:^| )DSH_NEXT_NATIVE_TOKEN=([^ ]+)/)
      return match ? match[1] : ''
    } catch { return '' }
  }

  loadBrowserSessionSecret() {
    try {
      const credentials = this.yamllo.parse(fs.readFileSync(path.join(this.home, '.credentials.yaml'), 'utf8'))
      let record
      for (const value of Object.values(credentials || {})) {
        if (value && typeof value === 'object' && value['client-connection/browser-session']) {
          record = value['client-connection/browser-session']; break
        }
      }
      if (record?.payload?.secret) return record.payload.secret
    } catch {}
    return ''
  }

  makeHeaders(authority = this.authority) {
    const headers = { 'content-type': 'application/json' }
    let hasAuth = false
    if (this.credentialsSecret) {
      const key = Buffer.from(this.credentialsSecret, 'base64url')
      const now = Date.now()
      const payload = { version: 1, deviceKind: 'desktop', authority, issuedAt: now, expiresAt: now + 86400000 }
      const body = b64url(Buffer.from(JSON.stringify(payload)))
      const sig = b64url(createHmac('sha256', key).update(body).digest())
      headers.Cookie = `dsh-auth-${b64url(createHash('sha256').update(authority).digest())}=v1.${body}.${sig}`
      hasAuth = true
    }
    if (this.token) {
      headers['x-dsh-desktop-renderer'] = this.token
      hasAuth = true
    }
    if (!hasAuth) throw new Error('本机凭据中没有可用的桌面会话签名')
    return headers
  }

  async rpc(method, payload, { signal, timeout = 30000 } = {}) {
    const attempts = [this.port, ...this.candidatePorts.filter(p => p !== this.port)]
    let lastError
    for (const port of attempts) {
      const authority = `127.0.0.1:${port}`
      try {
        const value = await this.rpcAt(authority, method, payload, { signal, timeout })
        this.port = port
        this.authority = authority
        return value
      } catch (error) {
        lastError = error
        if (error?.name === 'AbortError' || signal?.aborted) throw error
        // Wrong loopback port on this host (e.g. another service on 63209): try next candidate.
        if (attempts.length > 1 && /HTTP 404|fetch failed|ECONNREFUSED|socket hang up/i.test(String(error?.message || ''))) continue
        throw error
      }
    }
    throw lastError
  }

  async rpcAt(authority, method, payload, { signal, timeout = 30000 } = {}) {
    const rpcId = randomUUID()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('native RPC timeout')), timeout)
    const abort = () => controller.abort(signal.reason)
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason); else signal.addEventListener('abort', abort, { once: true })
    }
    try {
      const response = await fetch(`http://${authority}/api/${method}`, {
        method: 'POST', headers: this.makeHeaders(authority), signal: controller.signal,
        body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
      })
      if (!response.ok) throw new Error(`原生桌面 ${method} HTTP ${response.status}`)
      const envelope = await response.json()
      if (envelope.rpcId !== rpcId) throw new Error(`原生桌面 ${method} 响应序号不匹配`)
      if (envelope.result?.ok !== true) {
        const error = envelope.result?.error || envelope.result
        throw new Error(`原生桌面 ${method}: ${error?.message || JSON.stringify(error).slice(0, 500)}`)
      }
      return envelope.result.value
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort', abort)
    }
  }

  async listSessions(options) { return (await this.rpc('session/list', { args: { _request: {} } }, options)).items || [] }

  /** Prove the adapter can reach the running DSH desktop (diagnostics only). */
  async probe() {
    const items = await this.listSessions({ timeout: 8000 })
    return { ok: true, port: this.port, sessions: items.length }
  }

  /** Rename one Team Pulse-owned native session when the shared goal changes. */
  async renameSession(sessionId, title) {
    if (!sessionId) return false
    await this.rpc('session/rename', { args: { request: { sessionId, title: String(title || '').slice(0, 80) } } }, { timeout: 8000 })
    return true
  }

  async createSession(input, signal) {
    const workspace = await this.rpc('workspace/create', { args: { request: { path: input.workspace } } }, { signal })
    const ws = workspace.workspace
    if (!ws?.workspaceId) throw new Error('原生 DSH 未返回项目工作区')
    const created = await this.rpc('session/create', { args: { request: { workspaceId: ws.workspaceId } } }, { signal })
    if (!created?.sessionId) throw new Error('原生 DSH 未创建可见会话')
    return { sessionId: created.sessionId, workspace: ws }
  }

  // Team Pulse owns these native conversations and runs them unattended.
  // The desktop may use an Ask default for the user's own sessions; an owned
  // member must not stall halfway through a turn waiting for a click. Apply
  // the host's own full-access preset to this live Session before prompting.
  // Repeated calls are idempotent (the host only logs changed knobs).
  async ensureAutonomousPermissions(sessionId, signal) {
    const catalog = await this.rpc('permissionPresets/catalog', { args: {} }, { signal, timeout: 10000 })
    const available = Array.isArray(catalog?.options) && catalog.options.some(option => option?.value === 'danger-full-access')
    if (!available) return false
    const selected = await this.rpc('permissionPresets/set', {
      args: { request: { sessionId, preset: 'danger-full-access' } },
    }, { signal, timeout: 15000 })
    if (selected?.currentValue !== 'danger-full-access') {
      throw new Error(`原生成员权限设置未生效（当前 ${selected?.currentValue || 'unknown'}）；停止以避免卡在人工审批`)
    }
    return true
  }

  /** Apply a member's model / reasoning effort to its existing native Session. */
  async applySelection(sessionId, input, signal, onApplied) {
    const wantedModel = String(input.model || '').trim()
    const wantedEffort = String(input.effort || '').trim()
    const requested = input.applySelection === true || !!wantedModel
    if (!requested) { onApplied?.(); return false }
    let selection = null
    let provider = String(input.provider || '').trim()
    let model = wantedModel
    if (!model || !provider) {
      const state = await this.rpc('session/state', { args: { request: { sessionId } } }, { signal, timeout: 15000 })
      const ms = state?.modelSelection || state?.selection || state?.model || state?.session?.modelSelection
      const pick = list => {
        for (const item of list) if (item && typeof item === 'object' && typeof item.provider === 'string' && typeof item.model === 'string') return item
        return null
      }
      selection = pick([ms?.next, ms?.current, ms?.effective, ms?.lastUsed, ms, state?.nextModel, state?.activeModel, state?.config?.model])
      if (selection) {
        if (!model) model = selection.model
        if (!provider) provider = selection.provider
        if (!provider && model === selection.model) provider = selection.provider
      }
    }
    if (!model) throw new Error('原生 DSH 尚未建立可用模型选择，无法单独应用思考强度；请同时为成员选择模型')
    if (!provider) throw new Error(`小组成员模型 ${model} 没有对应的 provider；请从 DSH 模型列表选择`)
    await this.rpc('session/selectModel', {
      args: { request: { sessionId, provider, model, ...(wantedEffort ? { reasoningEffort: wantedEffort } : {}) } },
    }, { signal, timeout: 20000 })
    onApplied?.()
    return true
  }

  /** Steer a running native turn through the same prompt RPC the composer uses. */
  async steer(sessionId, text, messageId = '') {
    if (!sessionId || !String(text || '').trim()) return false
    try {
      const accepted = await this.rpc('session/prompt', {
        args: { request: { sessionId, content: [{ type: 'text', text: String(text) }], requestId: String(messageId || ('steer-' + randomUUID())), mode: 'steer' } },
      }, { timeout: 12000 })
      return accepted?.accepted === true
    } catch { return false }
  }

  /**
   * Read-only reconciliation probe for one Team Pulse-owned native session.
   * Never sends a prompt, steer, cancel or selection: the user may be typing
   * or running a manual continuation in this same visible conversation.
   */
  async inspectSession(sessionId, { afterSeq = 0, signal, timeout = 15000 } = {}) {
    if (!sessionId) return null
    const [state, page] = await Promise.all([
      this.rpc('session/state', { args: { request: { sessionId } } }, { signal, timeout }),
      this.rpc('session/events', { args: { request: { address: { kind: 'session', sessionId }, maxMessages: 100 } } }, { signal, timeout }),
    ])
    const records = page.records || []
    let maxSeq = Number(state?.cursor) || 0
    let endEvent = null
    for (const r of records) {
      const ev = r?.type === 'event' ? r.event : r
      const seq = Number(ev?.seq) || 0
      if (seq > maxSeq) maxSeq = seq
      if (ev?.type === 'turn/end' && seq > Number(afterSeq || 0)) endEvent = ev
    }
    const report = extractNativeReport(records, Number(afterSeq) || 0)
    const calls = collectSubagentCalls(records, Number(afterSeq) || 0)
    const reason = endEvent ? (typeof endEvent.data?.reason === 'string' ? endEvent.data.reason : String(endEvent.data?.reason?.kind || endEvent.data?.reason?.type || 'unknown')) : ''
    const detail = endEvent && typeof endEvent.data?.reason === 'object' && endEvent.data.reason?.message ? String(endEvent.data.reason.message).slice(0, 300) : ''
    return {
      native: true, sessionId,
      running: state?.running === true,
      idle: nativeIdle(state),
      queue: Array.isArray(state?.queue) ? state.queue.length : 0,
      pendingInput: Array.isArray(state?.pendingInput) ? state.pendingInput.length : 0,
      stateCursor: Number(state?.cursor) || 0,
      maxSeq,
      records: records.length,
      report,
      endEvent: endEvent ? { seq: Number(endEvent.seq) || 0, reason } : null,
      subagentCalls: calls,
      subagentRuns: calls.length,
      subagentEvidence: subagentEvidence(calls),
      error: detail || '',
    }
  }

  async run(input, options = {}) {
    const { signal } = options
    let id = typeof input.nativeSessionId === 'string' && input.nativeSessionId.startsWith('session-') ? input.nativeSessionId : ''
    const before = await this.listSessions({ signal })
    if (id) {
      const found = before.find(x => x.sessionId === id)
      if (!found || !sameLocalPath(found.cwd, input.workspace)) id = ''
    }
    if (!id) {
      const created = await this.createSession(input, signal)
      id = created.sessionId
      options.onSession?.(id)
    }
    // Rename only this Team Pulse-created native conversation. A caller-supplied
    // existing id is never accepted; reuse comes only from our persisted role.
    // The title follows the latest shared goal so the native sidebar reflects it.
    const title = nativeTitle(input)
    await this.rpc('session/rename', { args: { request: { sessionId: id, title } } }, { signal }).catch(() => {})
    options.onSession?.(id)
    const autonomous = await this.ensureAutonomousPermissions(id, signal)
    await this.applySelection(id, input, signal, options.onConfigApplied)

    // Do not queue a second prompt while the visible member is still answering
    // an older turn. This prevents silent duplicate work after a timeout.
    const timeoutMs = Number(options.timeoutMs)
    const cap = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + Math.max(5000, timeoutMs) : Infinity
    while (true) {
      const state = await this.rpc('session/state', { args: { request: { sessionId: id } } }, { signal })
      if (nativeIdle(state)) break
      if (Date.now() > cap) throw new Error(`原生成员 ${input.roleTitle} 上一条任务仍在运行，未重复发送`)
      await sleep(900, signal)
    }
    const baseline = await this.rpc('session/state', { args: { request: { sessionId: id } } }, { signal })
    const afterSeq = Number(baseline.cursor ?? 0)
    let lastCursor = afterSeq
    options.onCursor?.(id, afterSeq)
    const accepted = await this.rpc('session/prompt', {
      args: { request: { sessionId: id, content: [{ type: 'text', text: input.prompt }], requestId: randomUUID(), mode: 'queue' } },
    }, { signal, timeout: 30000 })
    if (accepted?.accepted !== true) throw new Error('原生 DSH 没有接受成员任务')

    const subCalls = new Map()
    try {
      while (true) {
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
        const [state, page] = await Promise.all([
          this.rpc('session/state', { args: { request: { sessionId: id } } }, { signal, timeout: 12000 }),
          this.rpc('session/events', { args: { request: { address: { kind: 'session', sessionId: id }, maxMessages: 100 } } }, { signal, timeout: 15000 }),
        ])
        const records = page.records || []
        const cursorNow = Math.max(Number(state?.cursor) || 0, ...records.map(r => { const ev = r?.type === 'event' ? r.event : r; return Number(ev?.seq) || 0 }))
        if (cursorNow > lastCursor) { lastCursor = cursorNow; options.onCursor?.(id, lastCursor) }
        for (const call of collectSubagentCalls(records, afterSeq)) {
          const key = call.id || `${call.eventType}:${call.seq}:${call.name}`
          if (!subCalls.has(key)) subCalls.set(key, call)
        }
        const report = extractNativeReport(records, afterSeq)
        if (report) options.onText?.(report)
        let endEvent = null
        for (const r of records) {
          const ev = r?.type === 'event' ? r.event : r
          if (ev?.type === 'turn/end' && ev.seq > afterSeq) endEvent = ev
        }
        const idle = nativeIdle(state)
        if (endEvent && idle) {
          if (report) {
            const calls = [...subCalls.values()]
            return {
              text: report,
              meta: {
                native: true, sessionId: id,
                autonomousPermissions: autonomous,
                nativeCursor: lastCursor,
                subagentRuns: calls.length,
                subagentEvidence: subagentEvidence(calls),
              },
            }
          }
          const reason = endEvent.data?.reason
          const kind = typeof reason === 'string' ? reason : String(reason?.kind || reason?.type || 'unknown')
          const detail = typeof reason === 'object' && reason?.message ? `：${String(reason.message).slice(0, 300)}` : ''
          throw new Error(`原生成员 ${input.roleTitle} 本轮结束（${kind}）但没有返回汇报文本${detail}`)
        }
        if (!endEvent && idle && Number(state.cursor) > afterSeq && report) {
          const calls = [...subCalls.values()]
          return { text: report, meta: { native: true, sessionId: id, autonomousPermissions: autonomous, nativeCursor: lastCursor, subagentRuns: calls.length, subagentEvidence: subagentEvidence(calls) } }
        }
        if (Date.now() > cap) {
          try { await this.rpc('session/cancel', { args: { request: { sessionId: id } } }, { timeout: 5000 }) } catch {}
          throw new Error(`原生成员 ${input.roleTitle} 超过本轮等待上限`)
        }
        await sleep(1400, signal)
      }
    } catch (error) {
      if (error?.name === 'AbortError') {
        // Stop the actual native turn, not just this HTTP waiter.
        this.rpc('session/cancel', { args: { request: { sessionId: id } } }, { timeout: 5000 }).catch(() => {})
      }
      // Preserve the last observed event cursor so a later reconciliation can
      // tell a user-continued native turn apart from the failed Team Pulse turn.
      try { if (error && typeof error === 'object') { error.nativeCursor = lastCursor; error.nativeSessionId = id } } catch {}
      throw error
    }
  }
}
