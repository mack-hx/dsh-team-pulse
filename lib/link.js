/**
 * Team Pulse Link — LAN pairing between two installations of this plugin.
 *
 * The DSH GUI itself is loopback-only. This module owns a small, separate HTTP
 * endpoint for authenticated peer presence. It never starts an agent, forwards
 * prompts, or spends quota. Pairing is explicit: one computer shares its address
 * and key, the other submits them, and both sides remember the peer.
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

const MAX_BODY = 512 * 1024
const TIMEOUT_MS = 4500
const now = () => Date.now()
const clip = (s, n) => String(s ?? '').slice(0, n)

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8')
  const right = Buffer.from(String(b ?? ''), 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

/** Accept `IP:port`, `[v6]:port`, or an http(s) origin. Never allow credentials or paths. */
export function normalizeAddress(value) {
  let raw = String(value ?? '').trim()
  if (!raw) throw new Error('请填写另一台电脑的连接地址')
  if (raw.length > 500) throw new Error('连接地址太长')
  if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw
  let u
  try { u = new URL(raw) } catch { throw new Error('连接地址格式不对，应为 IP:端口 或 http://IP:端口') }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('只支持 http 或 https 连接')
  if (u.username || u.password) throw new Error('不要在连接地址里写账号或密码，请使用单独的密钥栏')
  if (!u.hostname) throw new Error('连接地址缺少主机 IP 或域名')
  if (u.pathname !== '/' || u.search || u.hash) throw new Error('这里只填地址和端口，例如 192.168.1.23:18821')
  return u.origin
}

function validKey(value) {
  const key = String(value ?? '').trim()
  if (key.length < 16 || key.length > 512 || /[\r\n\0]/.test(key)) throw new Error('连接密钥格式不对；请粘贴完整的密钥')
  return key
}

function privateRank(ip) {
  if (/^192\.168\./.test(ip)) return 0
  if (/^10\./.test(ip)) return 1
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2
  if (/^169\.254\./.test(ip)) return 9
  return 5
}

export class LinkNode {
  constructor({ manager, home, version = '0.6.2', port } = {}) {
    this.manager = manager
    this.version = version
    this.home = home || path.join(os.homedir(), '.dsh', 'team-pulse')
    this.file = path.join(this.home, 'link.json')
    this.prefPort = port ?? (Number(process.env.TEAM_PULSE_LINK_PORT) || 18821)
    this.port = this.prefPort
    this.server = null
    this.error = ''
    this.refreshing = false
    this.timer = null
    this.stopping = false
    this.cfg = this.load()
  }

  load() {
    let cfg = null
    try { cfg = JSON.parse(fs.readFileSync(this.file, 'utf8')) } catch {}
    if (!cfg || cfg.version !== 1) {
      cfg = { version: 1, nodeId: randomUUID(), name: os.hostname().slice(0, 60) || 'Team Pulse', key: randomBytes(24).toString('base64url'), peers: [] }
    }
    if (!/^[a-zA-Z0-9_-]{8,100}$/.test(String(cfg.nodeId || ''))) cfg.nodeId = randomUUID()
    if (typeof cfg.key !== 'string' || cfg.key.length < 24) cfg.key = randomBytes(24).toString('base64url')
    cfg.peers = Array.isArray(cfg.peers) ? cfg.peers.filter(p => p && p.id && p.url && p.key).map(p => ({ id: p.id, url: p.url, key: p.key, name: clip(p.name || '远程电脑', 60), addedAt: p.addedAt || now(), online: false, error: '', lastSeen: 0, remote: null })) : []
    this.saveCfg(cfg)
    return cfg
  }

  saveCfg(cfg = this.cfg) {
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 })
    const clean = { version: 1, nodeId: cfg.nodeId, name: cfg.name, key: cfg.key, peers: cfg.peers.map(p => ({ id: p.id, url: p.url, key: p.key, name: p.name, addedAt: p.addedAt })) }
    const tmp = this.file + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, this.file)
  }

  addresses() {
    const out = []
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address)
    }
    return [...new Set(out)].sort((a, b) => privateRank(a) - privateRank(b))
  }

  primary() {
    return this.addresses()[0] || ''
  }

  baseFor(host) { return host ? `http://${host.includes(':') ? `[${host}]` : host}:${this.port}` : '' }

  localHello() {
    return { id: this.cfg.nodeId, name: this.cfg.name, url: this.baseFor(this.primary()) || this.baseFor('127.0.0.1'), key: this.cfg.key, version: this.version, platform: process.platform }
  }

  wireSnapshot() {
    const active = this.manager?.active?.()
    // The logical view carries the FULL roster (local and remote-hosted
    // members), the current shared goal, and recent messages, so the other
    // computer's sidebar can show one consistent team instead of inventing
    // an isolated single-member team.
    const logical = active && typeof this.manager?.logicalWireTeam === 'function' ? this.manager.logicalWireTeam(active) : null
    return {
      ok: true, time: now(), node: { id: this.cfg.nodeId, name: this.cfg.name, platform: process.platform, version: this.version },
      teamCount: this.manager?.state?.teams?.length || 0,
      // Only public model metadata crosses the LAN. The origin uses this
      // receiver-side catalog to retry a failed remote job on a different
      // model that the receiving computer can actually run.
      engines: (this.manager?.engines || []).map(e => ({
        id: clip(e.id || '', 30), label: clip(e.label || '', 60),
        models: (Array.isArray(e.models) ? e.models : []).slice(0, 80).map(m => ({
          value: clip(m.value || '', 120), label: clip(m.label || m.value || '', 160),
          provider: clip(m.provider || '', 80), efforts: Array.isArray(m.efforts) ? m.efforts.map(x => clip(x, 40)).slice(0, 30) : [],
        })),
      })).filter(e => e.id),
      activeTeam: logical || (active ? {
        id: active.id, title: active.title, status: active.status, round: active.round, maxRounds: 0, maxMinutes: 0,
        roles: active.roles.map(r => ({ id: r.id, title: r.title, engine: r.engine, status: r.status })),
      } : null),
    }
  }

  async start() {
    if (this.server) return
    const tryListen = port => new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => { this.handle(req, res).catch(e => this.send(res, 500, { ok: false, error: e.message || '服务错误' })) })
      // /link/v1/work deliberately keeps one HTTP response open for the whole
      // real agent turn. Node's server defaults would cut that response at
      // five minutes even though a long-running team has no time limit.
      s.requestTimeout = 0
      s.headersTimeout = 0
      s.timeout = 0
      const onError = e => { s.removeListener('listening', onListening); reject(e) }
      const onListening = () => { s.removeListener('error', onError); resolve(s) }
      s.once('error', onError)
      s.once('listening', onListening)
      s.listen(port, '0.0.0.0')
    })
    try {
      try { this.server = await tryListen(this.prefPort) }
      catch (e) {
        if (e.code !== 'EADDRINUSE' || this.prefPort === 0) throw e
        this.server = await tryListen(0)
      }
      this.port = this.server.address().port
      this.error = ''
      this.timer = setInterval(() => { this.refreshPeers().catch(() => {}) }, 5000)
      this.timer.unref?.()
      this.refreshPeers().catch(() => {})
    } catch (e) { this.error = e.message || String(e); this.server = null; console.error('[team-pulse] link listener failed:', e) }
  }

  async stop() {
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.server) await new Promise(resolve => this.server.close(resolve))
    this.server = null
  }

  send(res, status, value) {
    const body = JSON.stringify(value)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body), 'x-content-type-options': 'nosniff' })
    res.end(body)
  }

  readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = []
      req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('请求太大'), { status: 413 })); req.destroy() } else chunks.push(c) })
      req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch { reject(Object.assign(new Error('JSON 格式无效'), { status: 400 })) } })
      req.on('error', reject)
    })
  }

  async handle(req, res) {
    const u = new URL(req.url, 'http://team-pulse.invalid')
    if (u.pathname === '/link/v1/ping' && req.method === 'GET') return this.send(res, 200, { ok: true, plugin: 'dsh-team-pulse', version: this.version, pairing: 'key', nodeId: this.cfg.nodeId })
    if (u.pathname === '/link/v1/snapshot' && req.method === 'GET') {
      if (!safeEqual(req.headers['x-team-pulse-link-key'], this.cfg.key)) return this.send(res, 401, { ok: false, error: '密钥不正确' })
      return this.send(res, 200, { ...this.wireSnapshot(), peers: this.cfg.peers.length })
    }
    if (u.pathname === '/link/v1/handshake' && req.method === 'POST') {
      if (!safeEqual(req.headers['x-team-pulse-link-key'], this.cfg.key)) return this.send(res, 401, { ok: false, error: '密钥不正确' })
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return this.send(res, 415, { ok: false, error: '需要 application/json' })
      const body = await this.readBody(req)
      if (body.plugin !== 'dsh-team-pulse' || body.node?.id === this.cfg.nodeId) return this.send(res, 400, { ok: false, error: '不是另一台 Team Pulse 节点' })
      let reciprocal = false
      if (body.node?.id && body.node?.url && body.node?.key) {
        try { this.upsertPeer({ id: body.node.id, name: body.node.name, url: normalizeAddress(body.node.url), key: validKey(body.node.key) }); reciprocal = true } catch {}
      }
      const snap = this.wireSnapshot()
      return this.send(res, 200, { ...snap, accepted: true, reciprocal })
    }
    if (u.pathname === '/link/v1/work' && req.method === 'POST') {
      if (!safeEqual(req.headers['x-team-pulse-link-key'], this.cfg.key)) return this.send(res, 401, { ok: false, error: '密钥不正确' })
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return this.send(res, 415, { ok: false, error: '需要 application/json' })
      const body = await this.readBody(req)
      if (body.plugin !== 'dsh-team-pulse') return this.send(res, 400, { ok: false, error: '不是 Team Pulse 的协作任务' })
      if (!this.manager || typeof this.manager.executeRemoteJob !== 'function') return this.send(res, 503, { ok: false, error: '本机团队后台没有启动' })
      // Closing the coordinator's request cancels the real child process on
      // this computer. A completed response sets writableEnded and is kept.
      res.on('close', () => {
        if (res.writableEnded) return
        const active = this.manager.state.teams.find(t => t.requestId === body.requestId && (this.manager.runs.has(t.id) || this.manager.pendingRuns.has(t.id)))
        if (active) { try { this.manager.stop(active.id) } catch {} }
      })
      try {
        const result = await this.manager.executeRemoteJob({
          title: body.title, goal: body.goal, workspace: body.workspace,
          prompt: body.prompt,
          role: { ...(body.role || {}), peerId: '', remoteWorkspace: '' },
          maxMinutes: 0, requestId: body.requestId,
          logicalTeamId: body.logicalTeamId, originNodeId: body.originNodeId,
          logicalRoleId: body.logicalRoleId, logicalTeam: body.logicalTeam,
        })
        return this.send(res, 200, { ok: true, ...result })
      } catch (e) {
        return this.send(res, Number(e.status) || 422, { ok: false, error: clip(e.message || String(e), 1900), retryExhausted: e.retryExhausted === true, final: e.final === true, ...(e.retryable === false ? { retryable: false } : {}), ...(e.model ? { model: clip(e.model, 120) } : {}) })
      }
    }
    if (u.pathname === '/link/v1/goal' && req.method === 'POST') {
      if (!safeEqual(req.headers['x-team-pulse-link-key'], this.cfg.key)) return this.send(res, 401, { ok: false, error: '密钥不正确' })
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return this.send(res, 415, { ok: false, error: '需要 application/json' })
      const body = await this.readBody(req)
      if (body.plugin !== 'dsh-team-pulse') return this.send(res, 400, { ok: false, error: '不是 Team Pulse 的协作数据' })
      if (!this.manager || typeof this.manager.applyRemoteGoal !== 'function') return this.send(res, 503, { ok: false, error: '本机团队后台没有启动' })
      try {
        const r = this.manager.applyRemoteGoal(body.teamId || body.logicalTeamId || body.originTeamId, body.goal, String(body.fromNodeId || ''))
        return this.send(res, 200, { ok: true, ...r })
      } catch (e) { return this.send(res, 400, { ok: false, error: clip(e.message || String(e), 500) }) }
    }
    if (u.pathname === '/link/v1/event' && req.method === 'POST') {
      if (!safeEqual(req.headers['x-team-pulse-link-key'], this.cfg.key)) return this.send(res, 401, { ok: false, error: '密钥不正确' })
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return this.send(res, 415, { ok: false, error: '需要 application/json' })
      const body = await this.readBody(req)
      if (body.plugin !== 'dsh-team-pulse') return this.send(res, 400, { ok: false, error: '不是 Team Pulse 的协作数据' })
      if (!this.manager) return this.send(res, 503, { ok: false, error: '本机团队后台没有启动' })
      try {
        let applied = false
        if (body.kind === 'progress' && typeof this.manager.applyRemoteProgress === 'function') {
          applied = this.manager.applyRemoteProgress({ ...body, nodeId: body.nodeId || body.fromNodeId })
        } else if (body.kind === 'message' && typeof this.manager.applyRemoteMessage === 'function') {
          applied = this.manager.applyRemoteMessage({ ...body, fromNodeId: body.fromNodeId || body.nodeId })
        }
        return this.send(res, 200, { ok: true, applied })
      } catch (e) { return this.send(res, 400, { ok: false, error: clip(e.message || String(e), 500) }) }
    }
    if (u.pathname === '/link/v1/steer' && req.method === 'POST') {
      if (!safeEqual(req.headers['x-team-pulse-link-key'], this.cfg.key)) return this.send(res, 401, { ok: false, error: '密钥不正确' })
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return this.send(res, 415, { ok: false, error: '需要 application/json' })
      const body = await this.readBody(req)
      if (body.plugin !== 'dsh-team-pulse') return this.send(res, 400, { ok: false, error: '不是 Team Pulse 的协作数据' })
      if (!this.manager || typeof this.manager.deliverLocalSteer !== 'function') return this.send(res, 503, { ok: false, error: '本机团队后台没有启动' })
      try {
        const r = await this.manager.deliverLocalSteer(body)
        return this.send(res, r.ok === false ? 409 : 200, { ok: r.ok !== false, ...r })
      } catch (e) { return this.send(res, 400, { ok: false, error: clip(e.message || String(e), 500) }) }
    }
    if (u.pathname === '/link/v1/workspaces' && req.method === 'POST') {
      if (!safeEqual(req.headers['x-team-pulse-link-key'], this.cfg.key)) return this.send(res, 401, { ok: false, error: '密钥不正确' })
      if (!this.manager || typeof this.manager.discoverWorkspaces !== 'function') return this.send(res, 503, { ok: false, error: '本机团队后台没有启动' })
      try { return this.send(res, 200, { ok: true, ...this.manager.discoverWorkspaces() }) }
      catch (e) { return this.send(res, 400, { ok: false, error: clip(e.message || String(e), 500) }) }
    }
    if (u.pathname === '/link/v1/browse' && req.method === 'POST') {
      if (!safeEqual(req.headers['x-team-pulse-link-key'], this.cfg.key)) return this.send(res, 401, { ok: false, error: '密钥不正确' })
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return this.send(res, 415, { ok: false, error: '需要 application/json' })
      const body = await this.readBody(req)
      if (!this.manager || typeof this.manager.browseDirs !== 'function') return this.send(res, 503, { ok: false, error: '本机团队后台没有启动' })
      try { return this.send(res, 200, { ok: true, ...this.manager.browseDirs(body.path) }) }
      catch (e) { return this.send(res, 400, { ok: false, error: clip(e.message || String(e), 500) }) }
    }
    this.send(res, 404, { ok: false, error: '没有这个接口' })
  }

  upsertPeer({ id, name, url, key }) {
    if (!/^[a-zA-Z0-9_-]{8,100}$/.test(String(id || ''))) throw new Error('对方节点标识无效')
    if (id === this.cfg.nodeId) throw new Error('这是本机自己的连接信息，不需要连接自己')
    const peer = { id, name: clip(name || '远程电脑', 60), url: normalizeAddress(url), key: validKey(key), addedAt: now(), online: false, lastSeen: 0, error: '', remote: null }
    const old = this.cfg.peers.find(p => p.id === id || p.url === peer.url)
    if (old) Object.assign(old, { id: peer.id, name: peer.name, url: peer.url, key: peer.key }, old.id === id ? { addedAt: old.addedAt } : { addedAt: now() })
    else this.cfg.peers.push(peer)
    this.saveCfg()
    return this.cfg.peers.find(p => p.id === id)
  }

  async fetchJson(url, options, { timeoutMs = TIMEOUT_MS, maxBytes = 1024 * 1024 } = {}) {
    // A zero timeout means a real agent turn with no deadline. Node's fetch
    // (undici) still has its own 300-second headers timeout, which used to
    // terminate healthy Windows work as "fetch failed". Use a plain HTTP
    // socket with both inactivity and total timeouts disabled for this case.
    if (!(Number(timeoutMs) > 0)) return await this.fetchJsonUnlimited(url, options, { maxBytes })
    const ctrl = new AbortController(); const timer = timeoutMs > 0 ? setTimeout(() => ctrl.abort(), timeoutMs) : null
    options = { ...options, signal: options?.signal ? AbortSignal.any([ctrl.signal, options.signal]) : ctrl.signal }
    try {
      const res = await fetch(url, { ...options, redirect: 'error' })
      const text = await res.text(); if (text.length > maxBytes) throw new Error('响应太大')
      let json; try { json = JSON.parse(text) } catch { throw new Error(`返回的不是 Team Pulse 数据（HTTP ${res.status}）`) }
      if (!res.ok || json.ok === false) {
        const error = new Error(json.error || `对方拒绝连接（HTTP ${res.status}）`)
        // The receiver owns retries for the member it executes. Carry its
        // terminal result so the origin does not multiply retry cycles or
        // mistake an exhausted 503 message for a fresh transient failure.
        Object.assign(error, { status: res.status, remote: true, retryExhausted: json.retryExhausted === true, final: json.final === true, retryable: json.retryable, ...(json.model ? { model: clip(json.model, 120) } : {}) })
        throw error
      }
      if (json.plugin && json.plugin !== 'dsh-team-pulse') throw new Error('对方不是 Team Pulse 服务')
      return json
    } catch (e) {
      if (e.name === 'AbortError') {
        if (options?.signal?.aborted) throw e
        throw new Error('连接超时，请检查 IP、端口和防火墙')
      }
      throw e
    } finally { if (timer) clearTimeout(timer) }
  }

  fetchJsonUnlimited(url, options, { maxBytes = 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      let target
      try { target = new URL(url) } catch { return reject(new Error('对方地址无效')) }
      if (target.protocol !== 'http:') return reject(new Error('Team Pulse Link 仅支持局域网 HTTP'))
      let settled = false
      const finish = (error, value) => {
        if (settled) return
        settled = true
        options?.signal?.removeEventListener('abort', onAbort)
        if (error) reject(error); else resolve(value)
      }
      const fail = error => {
        finish(error)
        req.destroy()
      }
      const req = http.request(target, { method: options?.method || 'GET', headers: options?.headers || {} }, res => {
        const chunks = []
        let size = 0
        res.on('data', chunk => {
          size += chunk.length
          if (size > maxBytes) { fail(new Error('响应太大')); return }
          chunks.push(chunk)
        })
        res.on('error', fail)
        res.on('end', () => {
          try {
            const text = Buffer.concat(chunks).toString('utf8')
            let json; try { json = JSON.parse(text) } catch { throw new Error(`返回的不是 Team Pulse 数据（HTTP ${res.statusCode}）`) }
            if (!(res.statusCode >= 200 && res.statusCode < 300) || json.ok === false) {
              const error = new Error(json.error || `对方拒绝连接（HTTP ${res.statusCode}）`)
              Object.assign(error, { status: res.statusCode, remote: true, retryExhausted: json.retryExhausted === true, final: json.final === true, retryable: json.retryable, ...(json.model ? { model: clip(json.model, 120) } : {}) })
              throw error
            }
            if (json.plugin && json.plugin !== 'dsh-team-pulse') throw new Error('对方不是 Team Pulse 服务')
            finish(null, json)
          } catch (e) { finish(e) }
        })
      })
      req.setTimeout(0)
      req.on('socket', socket => socket.setTimeout(0))
      req.on('error', error => finish(error))
      const onAbort = () => {
        finish(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        req.destroy()
      }
      if (options?.signal) {
        if (options.signal.aborted) return onAbort()
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
      if (options?.body != null) req.end(options.body)
      else req.end()
    })
  }

  async connect(address, rawKey) {
    const url = normalizeAddress(address); const key = validKey(rawKey)
    if (!this.server) throw new Error('本机跨机监听尚未就绪' + (this.error ? '：' + this.error : ''))
    const hello = await this.fetchJson(url + '/link/v1/handshake', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-team-pulse-link-key': key },
      body: JSON.stringify({ plugin: 'dsh-team-pulse', version: this.version, node: this.localHello() }),
    })
    if (!hello.node?.id) throw new Error('对方没有返回有效的节点身份')
    if (hello.node.id === this.cfg.nodeId) throw new Error('同一个节点不能连接自己')
    const peer = this.upsertPeer({ id: hello.node.id, name: hello.node.name, url, key })
    peer.lastSeen = now(); peer.online = true; peer.error = ''; peer.remote = this.summarizeRemote(hello)
    this.saveCfg()
    await this.refreshOne(peer)
    return this.publicSnapshot()
  }

  remove(id) {
    const i = this.cfg.peers.findIndex(p => p.id === id); if (i < 0) throw new Error('找不到这个已连接节点')
    const removed = this.cfg.peers.splice(i, 1)[0]; this.saveCfg()
    return { removed: removed.name, note: '已从本机移除；对方仍需在其电脑上移除本机' }
  }

  rotateKey() {
    this.cfg.key = randomBytes(24).toString('base64url'); this.saveCfg()
    for (const p of this.cfg.peers) { p.online = false; p.error = '本机密钥已更换，请让对方重新连接'; p.remote = null }
    return { rotated: true }
  }

  summarizeRemote(j) {
    const at = j.activeTeam
    return {
      name: clip(j.node?.name || '远程电脑', 60), platform: clip(j.node?.platform || '', 30), version: clip(j.node?.version || '', 30),
      teamCount: Number(j.teamCount) || 0,
      engines: (Array.isArray(j.engines) ? j.engines : []).slice(0, 20).map(e => ({
        id: clip(e.id || '', 30), label: clip(e.label || '', 60),
        models: (Array.isArray(e.models) ? e.models : []).slice(0, 80).map(m => ({
          value: clip(m.value || '', 120), label: clip(m.label || m.value || '', 160),
          provider: clip(m.provider || '', 80), efforts: Array.isArray(m.efforts) ? m.efforts.map(x => clip(x, 40)).slice(0, 30) : [],
        })),
      })).filter(e => e.id),
      activeTeam: at ? {
        id: clip(at.id || '', 100), logicalId: clip(at.logicalId || at.id || '', 100),
        originNodeId: clip(at.originNodeId || '', 100), hostNodeId: clip(at.hostNodeId || j.node?.id || '', 100),
        hosting: clip(at.hosting || 'local', 10),
        title: clip(at.title || '', 100), goal: clip(at.goal || '', 6000), status: clip(at.status || '', 30),
        round: Number(at.round) || 0, maxRounds: 0, maxMinutes: 0,
        roles: (Array.isArray(at.roles) ? at.roles : []).slice(0, 20).map(r => ({
          id: clip(r.id || '', 20), title: clip(r.title || '', 60), engine: clip(r.engine || '', 20),
          status: clip(r.status || '', 30), lastStatus: clip(r.lastStatus || '', 20),
          peerId: clip(r.peerId || '', 100), remoteStatus: clip(r.remoteStatus || '', 30),
          local: r.local === true, workspace: clip(r.workspace || '', 500),
          subagentRuns: Number(r.subagentRuns) || 0,
          round: Number(r.round) || 0,
          ...(r.error ? { error: clip(r.error, 300) } : {}),
          lastOutput: clip(r.lastOutput || '', 1200),
          subagentEvidence: clip(r.subagentEvidence || '', 300),
        })),
        recentMessages: (Array.isArray(at.recentMessages) ? at.recentMessages : []).slice(-30).map(m => ({
          id: clip(m.id || '', 80), from: clip(m.from || '', 20), fromTitle: clip(m.fromTitle || '', 60),
          to: clip(m.to || 'all', 20), text: clip(m.text || '', 2000), ts: Number(m.ts) || 0, kind: clip(m.kind || 'chat', 20),
        })),
      } : null,
    }
  }

  async refreshOne(peer) {
    try {
      const j = await this.fetchJson(peer.url + '/link/v1/snapshot', { headers: { 'x-team-pulse-link-key': peer.key } })
      if (!j.node?.id || j.node.id !== peer.id) throw new Error('对方节点身份已变化，请移除后重新连接')
      peer.online = true; peer.error = ''; peer.lastSeen = now(); peer.name = clip(j.node.name || peer.name, 60); peer.remote = this.summarizeRemote(j)
    } catch (e) {
      // Do not keep showing a previously fetched "running" team beside an
      // offline computer: it is no longer known to be the current truth.
      peer.online = false; peer.remote = null; peer.error = clip(e.message || '连接失败', 180)
    }
  }

  async refreshPeers() { if (this.refreshing) return; this.refreshing = true; try { await Promise.all(this.cfg.peers.map(p => this.refreshOne(p))) } finally { this.refreshing = false } }

  /** Send a role to a paired computer. Unlike presence, this can spend quota. */
  async remoteWork(payload, { signal, timeoutMs } = {}) {
    const peer = this.cfg.peers.find(p => p.id === payload.peerId)
    if (!peer) throw new Error('运行这个职位的电脑已断开连接，请重新连接或修改成员设置')
    if (!peer.online) throw new Error(`电脑「${peer.name}」当前离线，不能派发工作`)
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    const run = this.fetchJson(peer.url + '/link/v1/work', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-team-pulse-link-key': peer.key },
      body: JSON.stringify({ plugin: 'dsh-team-pulse', version: this.version, ...payload }),
      signal,
    }, {
      // 0 = unlimited task time; a positive value only sets a single RPC's socket timeout.
      timeoutMs: Number(timeoutMs) > 0 ? Math.max(TIMEOUT_MS, Number(timeoutMs)) : 0,
      maxBytes: 2 * 1024 * 1024,
    })
    // fetchJson aborts on its own timer. An explicit team stop should also
    // close the request immediately; the receiver cancels on socket close.
    return await run
  }

  /** Mirror a changed shared goal to every paired computer; best-effort. */
  async pushGoalToAll(team, goal, skipPeerId = '') {
    const teamId = team.logical?.id || team.logicalId || team.id
    const payload = {
      plugin: 'dsh-team-pulse', fromNodeId: this.cfg.nodeId, teamId,
      logicalTeamId: teamId, originTeamId: team.logical?.id || team.id, goal, title: team.title,
    }
    const body = JSON.stringify(payload)
    await Promise.all(this.cfg.peers.filter(p => p.id !== skipPeerId).map(async p => {
      // A goal can be edited immediately after Start, before the receiver has
      // finished creating its hosted logical team. Retry an `applied:false`
      // answer briefly so the remote sidebar and its next prompt converge.
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          const r = await this.fetchJson(p.url + '/link/v1/goal', {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-team-pulse-link-key': p.key }, body,
          }, { timeoutMs: 6000 })
          if (r?.applied !== false) return r
        } catch { return null }
        await new Promise(resolve => setTimeout(resolve, 350))
      }
      return null
    }))
  }

  /** Best-effort live progress event to every paired computer. */
  async pushEventToAll(team, payload, skipPeerId = '') {
    const logicalTeamId = team?.logical?.id || team?.logicalId || team?.id || payload.logicalTeamId
    const body = JSON.stringify({
      plugin: 'dsh-team-pulse', version: this.version, fromNodeId: this.cfg.nodeId,
      nodeId: this.cfg.nodeId, logicalTeamId, ...payload,
    })
    await Promise.all(this.cfg.peers.filter(p => p.id !== skipPeerId).map(async p => {
      try {
        await this.fetchJson(p.url + '/link/v1/event', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-team-pulse-link-key': p.key }, body,
        }, { timeoutMs: 4000 })
      } catch {}
    }))
  }

  /** Push one shared message so both sidebars show it without waiting a round. */
  async pushMessageToAll(team, msg, skipPeerId = '') {
    if (!msg || !msg.id) return
    const clean = {
      id: msg.id, from: msg.from, fromTitle: msg.fromTitle || msg.from, to: msg.to || 'all',
      text: msg.text, ts: msg.ts, round: msg.round, kind: msg.kind || 'chat',
    }
    return await this.pushEventToAll(team, { kind: 'message', message: clean }, skipPeerId)
  }

  /** Deliver a targeted message to the peer's currently running native member. */
  async steer(peerId, payload) {
    return await this.peerPost(peerId, '/link/v1/steer', {
      plugin: 'dsh-team-pulse', fromNodeId: this.cfg.nodeId, ...payload,
    }, { timeoutMs: 15000 })
  }

  async peerPost(peerId, pathname, body = {}, { timeoutMs = 15000 } = {}) {
    const peer = this.cfg.peers.find(p => p.id === peerId)
    if (!peer) throw new Error('找不到这台已连接的电脑，请重新连接')
    if (!peer.online) throw new Error(`电脑「${peer.name}」当前离线`)
    return await this.fetchJson(peer.url + pathname, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-team-pulse-link-key': peer.key }, body: JSON.stringify(body),
    }, { timeoutMs })
  }

  /** Real workspace discovery on a paired computer (or this one without peerId). */
  async workspaces(peerId) {
    if (!peerId) return { ok: true, ...this.manager.discoverWorkspaces() }
    return await this.peerPost(peerId, '/link/v1/workspaces', {})
  }

  async browse(peerId, targetPath = '') {
    if (!peerId) return { ok: true, ...this.manager.browseDirs(targetPath) }
    return await this.peerPost(peerId, '/link/v1/browse', { path: targetPath })
  }

  publicSnapshot() {
    return {
      running: !!this.server, error: clip(this.error, 200), version: this.version, nodeId: this.cfg.nodeId, name: this.cfg.name,
      platform: process.platform, port: this.server ? this.port : 0, addresses: this.addresses(), primary: this.primary(),
      peers: this.cfg.peers.map(p => ({ id: p.id, name: p.name, address: p.url.replace(/^https?:\/\//, ''), online: !!p.online, lastSeen: p.lastSeen || 0, error: p.error || '', remote: p.remote || null })),
    }
  }

  credentials() {
    const hosts = [...new Set([this.primary(), ...this.addresses(), '127.0.0.1'].filter(Boolean))]
    return { ...this.publicSnapshot(), key: this.cfg.key, endpoints: hosts.map(h => `${h}:${this.port}`) }
  }
}

export default LinkNode
