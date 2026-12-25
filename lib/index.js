import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { TeamPulse, goalSummary } from './orchestrator.js'
import { LinkNode } from './link.js'
import { NativeDsh, nativeTitle } from './native-dsh.js'
import * as nativeCodex from './native-codex.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const VERSION = '0.6.8'
const PUBLIC = path.join(HERE, '..', 'public')

export const name = 'dsh-team-pulse'

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readJson(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > limit) { reject(new Error('请求太大')); req.destroy() } else chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) }
      catch { reject(new Error('JSON 格式无效')) }
    })
    req.on('error', reject)
  })
}

function page(token) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="team-pulse-token" content="${token}"><title>Team Pulse · 团队</title><link rel="stylesheet" href="/team-pulse/widget.css?v=${VERSION}"></head><body><div id="team-pulse-page"></div><script defer src="/team-pulse/widget.js?v=${VERSION}"></script></body></html>`
}

/**
 * Host half of the native right-sidebar plugin.
 * Keep the default export shape identical to dsh-whale-widget: a named `inject`
 * export makes the desktop defer apply until after its one-time index collection.
 * Routes and the iframe page are served here; the native client tab is in client.js.
 */
export function apply(root) {
  let manager = null
  try { manager = new TeamPulse() }
  catch (e) { console.error('[team-pulse] orchestrator failed to start:', e) }
  // Integration tests exercise LinkNode directly on ephemeral ports. They can
  // suppress the profile listener so a failed assertion never leaves a server
  // holding the test process open; production defaults to enabled.
  const link = manager && process.env.TEAM_PULSE_DISABLE_LINK !== '1'
    ? new LinkNode({ manager, home: manager.home, version: VERSION })
    : null
  if (manager && link) manager.setRemoteRunner((payload, opts) => link.remoteWork({
    ...payload, peerId: String(payload.peerId || ''),
  }, opts))
  // Stable node identity for logical teams: every team created on this device
  // records this node as origin/host, and paired nodes use it to avoid echo loops.
  if (manager && link) manager.setNodeId(link.cfg.nodeId)
  if (manager && link) manager.setRemoteCatalog(peerId => link.cfg.peers.find(p => p.id === peerId)?.remote?.engines || [])
  if (manager && link) {
    manager.setProgressNotifier((team, payload) => {
      link.pushEventToAll(team, { kind: 'progress', ...payload }).catch(() => {})
    })
    manager.setMessageNotifier((team, msg) => {
      link.pushMessageToAll(team, msg).catch(() => {})
    })
    manager.setRemoteSteerer(async ({ team, role, text, messageId, from, fromTitle, kind, logicalTeamId }) => {
      const r = await link.steer(role.peerId, {
        logicalTeamId: logicalTeamId || team.logical?.id || team.logicalId || team.id,
        roleId: role.id, text, messageId, from, fromTitle, kind,
      })
      return !!r?.accepted
    })
  }
  if (manager) {
    manager.setSteerer(async ({ team, role, text, messageId }) => {
      if (role.engine === 'dsh') {
        if (!native?.port || !role.nativeSessionId) return false
        return await native.steer(role.nativeSessionId, text, messageId)
      }
      if (role.engine === 'codex') {
        if (typeof nativeCodex.steerCodexThread !== 'function') return false
        return !!(await nativeCodex.steerCodexThread(team || null, role, text, messageId))
      }
      return false
    })
  }
  let native = null
  let nativeError = ''
  let nativeInfo = null
  if (manager) {
    // A changed shared goal is mirrored to every paired computer and renamed
    // into this device's visible native DSH sessions.
    manager.setGoalNotifier((team, goal, skipPeerId) => {
      if (link) link.pushGoalToAll(team, goal, skipPeerId).catch(() => {})
    })
    manager.setGoalRenamer((team, goal) => {
      for (const role of team.roles || []) {
        if (role.peerId || !role.nativeSessionId) continue
        if (role.engine === 'codex') { nativeCodex.renameCodexThread(team, role).catch(() => {}); continue }
        if (role.engine !== 'dsh') continue
        if (!native) continue
        native.renameSession(role.nativeSessionId, nativeTitle({ roleTitle: role.title, goalSummary: goalSummary(goal) })).catch(() => {})
      }
    })
  }

  // Only this host process can mint or accept mutation tokens. Cross-origin pages
  // cannot read the token embedded in the same-origin iframe, and a custom header
  // is intentionally not a CORS-safelisted request header.
  const token = randomBytes(24).toString('hex')

  root.inject(['webServer'], ctx => {
    const server = ctx.webServer
    if (!server || typeof server.register !== 'function') {
      console.error('[team-pulse] webServer service is unavailable; routes were not registered')
      return
    }
    if (manager && process.env.TEAM_PULSE_DISABLE_NATIVE !== '1' && Number(server.port) > 0) {
      try {
        native = new NativeDsh({ port: Number(server.port), token: process.env.DSH_NEXT_NATIVE_TOKEN || '', pid: process.pid })
        const enable = ok => {
          if (ok && !manager.nativeRunner) {
            manager.setNativeRunner((payload, options) => native.run(payload, options))
            console.info(`[team-pulse] native DSH adapter ready on 127.0.0.1:${native.port}`)
          }
        }
        if (!native.tokenError) enable(true)
        else {
          nativeError = native.tokenError
          // Try the session list anyway: some builds accept the same-origin
          // desktop cookie without the renderer header. Only a successful
          // authenticated probe enables the native adapter.
          native.probe().then(info => { nativeInfo = info; enable(true) })
            .catch(e => console.error('[team-pulse] native DSH probe failed:', e.message || String(e)))
        }
      } catch (e) {
        nativeError = e.message || String(e)
        native = null
        console.error('[team-pulse] native DSH session adapter unavailable:', nativeError)
      }
    }
    link?.start().catch(e => console.error('[team-pulse] link start failed:', e))
    const disposers = []
    const route = (method, routePath, handler) => {
      try {
        const dispose = server.register({ kind: 'exact', method, path: routePath, auth: 'anonymous', handler })
        if (typeof dispose === 'function') disposers.push(dispose)
        console.info(`[team-pulse] route ${method} ${routePath}`)
      } catch (e) { console.error(`[team-pulse] failed to register ${method} ${routePath}:`, e) }
    }

    route('GET', '/team-pulse/', async (_req, res) => {
      const body = page(token)
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body), 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'",
      })
      res.end(body)
    })
    route('GET', '/team-pulse/widget.js', async (_req, res) => {
      try {
        const body = await fs.promises.readFile(path.join(PUBLIC, 'widget.js'))
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', 'content-length': body.length, 'x-content-type-options': 'nosniff' })
        res.end(body)
      } catch { res.writeHead(404); res.end('// Team Pulse widget missing') }
    })
    route('GET', '/team-pulse/widget.css', async (_req, res) => {
      try {
        const body = await fs.promises.readFile(path.join(PUBLIC, 'widget.css'))
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store', 'content-length': body.length, 'x-content-type-options': 'nosniff' })
        res.end(body)
      } catch { res.writeHead(404); res.end('/* missing */') }
    })
    route('GET', '/team-pulse/ping.json', async (_req, res) => sendJson(res, 200, { ok: true, plugin: 'dsh-team-pulse', version: VERSION, time: Date.now() }))
    // Diagnostics for native visibility: never exposes the token itself.
    route('GET', '/team-pulse/api/native', async (_req, res) => {
      try {
        const info = nativeInfo || (native ? await native.probe() : null)
        sendJson(res, 200, { ok: !!info, native: !!manager?.nativeRunner, port: native?.port || 0, tokenPresent: !!native?.token, info: info || null, error: nativeError || (native ? '' : '未初始化') })
      } catch (e) { sendJson(res, 200, { ok: false, native: false, port: native?.port || 0, tokenPresent: !!native?.token, error: e.message || String(e) }) }
    })
    // Workspace discovery for this device or a paired computer.
    route('GET', '/team-pulse/api/workspaces', async (req, res) => {
      try {
        if (!manager) throw new Error('团队后台没有启动')
        let peer = ''
        try { peer = new URL(String(req.url || '/'), 'http://127.0.0.1').searchParams.get('peer') || '' } catch {}
        const value = peer
          ? (link ? await link.workspaces(peer) : { ok: false, error: '跨机连接尚未初始化' })
          : { ok: true, ...manager.discoverWorkspaces() }
        sendJson(res, value.ok === false ? 400 : 200, value)
      } catch (e) { sendJson(res, 400, { ok: false, error: e.message || String(e) }) }
    })
    route('GET', '/team-pulse/api/state', async (_req, res) => {
      if (!manager) return sendJson(res, 503, { ok: false, error: '团队后台没有启动' })
      sendJson(res, 200, { ...manager.snapshot(), link: link?.publicSnapshot() || null })
    })

    const mutate = async (req, res, fn) => {
      try {
        if (!manager) throw Object.assign(new Error('团队后台没有启动'), { status: 503 })
        if (req.headers['x-team-pulse-token'] !== token) throw Object.assign(new Error('未授权：请从 Team Pulse 侧栏页面发出操作'), { status: 403 })
        const mime = String(req.headers['content-type'] || '').toLowerCase()
        if (!mime.startsWith('application/json')) throw Object.assign(new Error('请求必须使用 application/json'), { status: 415 })
        const host = req.headers.host
        if (req.headers.origin && req.headers.origin !== `http://${host}` && req.headers.origin !== `https://${host}`) throw Object.assign(new Error('Origin 不被允许'), { status: 403 })
        const body = await readJson(req)
        const value = await fn(body && typeof body === 'object' && !Array.isArray(body) ? body : {})
        sendJson(res, 200, { ok: true, ...value })
      } catch (e) {
        sendJson(res, Number(e.status) || 400, { ok: false, error: e.message || String(e) })
      }
    }
    route('POST', '/team-pulse/api/teams', async (req, res) => mutate(req, res, body => manager.createTeam(body)))
    route('POST', '/team-pulse/api/active', async (req, res) => mutate(req, res, body => manager.selectTeam(String(body.teamId || ''))))
    route('POST', '/team-pulse/api/goal', async (req, res) => mutate(req, res, body => manager.updateGoal(String(body.teamId || ''), body.goal)))
    const updateRoleRoute = async (req, res) => mutate(req, res, body => {
      let patch
      if (body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)) patch = body.patch
      else {
        patch = {}
        if (Object.prototype.hasOwnProperty.call(body, 'model')) patch.model = body.model
        if (Object.prototype.hasOwnProperty.call(body, 'effort')) patch.effort = body.effort
      }
      return manager.updateRole(String(body.teamId || ''), String(body.roleId || body.memberId || ''), patch)
    })
    route('POST', '/team-pulse/api/role', updateRoleRoute)
    route('POST', '/team-pulse/api/roles/add', async (req, res) => mutate(req, res, body => manager.addRole(String(body.teamId || ''), body.role)))
    route('POST', '/team-pulse/api/roles/remove', async (req, res) => mutate(req, res, body => manager.removeRole(String(body.teamId || ''), String(body.roleId || body.memberId || ''))))
    route('POST', '/team-pulse/api/workspace', async (req, res) => mutate(req, res, body => manager.updateWorkspace(String(body.teamId || ''), body.workspace, String(body.roleId || ''))))
    // Alias forms used by the sidebar and the HTTP acceptance tests.
    route('POST', '/team-pulse/api/workspaces', async (req, res) => mutate(req, res, async body => {
      const peerId = String(body.peerId || body.peer || '')
      if (!peerId) return manager.discoverWorkspaces()
      if (!link) throw new Error('跨机连接尚未初始化')
      return await link.workspaces(peerId)
    }))
    route('POST', '/team-pulse/api/fs/list', async (req, res) => mutate(req, res, async body => {
      const peerId = String(body.peerId || body.peer || '')
      const target = String(body.path || '')
      if (!peerId) return manager.browseDirs(target)
      if (!link) throw new Error('跨机连接尚未初始化')
      return await link.browse(peerId, target)
    }))
    route('POST', '/team-pulse/api/workspaces/browse', async (req, res) => mutate(req, res, async body => {
      const peerId = String(body.peerId || '')
      const target = String(body.path || '')
      if (peerId) {
        if (!link) throw new Error('跨机连接尚未初始化')
        return await link.browse(peerId, target)
      }
      return manager.browseDirs(target)
    }))
    route('POST', '/team-pulse/api/teams/delete', async (req, res) => mutate(req, res, body => manager.deleteTeam(String(body.teamId || ''))))
    route('POST', '/team-pulse/api/stop', async (req, res) => mutate(req, res, body => manager.stop(String(body.teamId || ''))))
    route('POST', '/team-pulse/api/resume', async (req, res) => mutate(req, res, body => manager.resume(String(body.teamId || ''))))
    route('POST', '/team-pulse/api/messages', async (req, res) => mutate(req, res, body => manager.sendUserMessage(String(body.teamId || ''), body.text, body.to === undefined || body.to === null ? '' : body.to)))
    route('POST', '/team-pulse/api/link/credentials', async (req, res) => mutate(req, res, () => {
      if (!link) throw new Error('跨机连接尚未初始化')
      return link.credentials()
    }))
    route('POST', '/team-pulse/api/link/connect', async (req, res) => mutate(req, res, body => {
      if (!link) throw new Error('跨机连接尚未初始化')
      return link.connect(body.address, body.key)
    }))
    route('POST', '/team-pulse/api/link/remove', async (req, res) => mutate(req, res, body => {
      if (!link) throw new Error('跨机连接尚未初始化')
      return link.remove(String(body.id || ''))
    }))
    route('POST', '/team-pulse/api/link/rotate', async (req, res) => mutate(req, res, () => {
      if (!link) throw new Error('跨机连接尚未初始化')
      return link.rotateKey()
    }))

    ctx.effect?.(() => () => {
      for (const dispose of disposers) { try { dispose() } catch {} }
      if (link) link.stop().catch(() => {})
    })
  })
}

export default { name, apply }
