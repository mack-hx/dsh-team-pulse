// Persistent interactive sessions. "codex exec" threads are excluded from
// the desktop's default thread/list, even when the CLI saves their history.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync, realpathSync } from 'node:fs'
import { writeFile, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { canonicalPath } from './workspace-path.js'

const bundled = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
const binary = () => process.env.TEAM_PULSE_CODEX_BIN || (existsSync(bundled) ? bundled : 'codex')
const titleFor = (team, role) => [role.id, role.title, team.goal.replace(/\s+/g, ' ').slice(0, 62), team.title.slice(0, 24)].join(' · ')
const live = new Map()
const aborted = () => Object.assign(new Error('已停止 Codex 成员'), { name: 'AbortError' })

// One stdio connection per participant and round. Only request acknowledgements
// have deadlines. turn/completed can arrive arbitrarily long after turn/start.
async function session({ cmd = binary(), env = process.env, cwd, signal }, work) {
  if (signal?.aborted) throw aborted()
  // Windows CreateProcess cannot execute a .js/.mjs file through its shebang.
  // This also covers packaged JS protocol fixtures selected via TEAM_PULSE_CODEX_BIN.
  // Native binaries (including the normal Codex CLI) keep the original path.
  const jsEntry = process.platform === 'win32' && /\.(?:m?js|cjs)$/i.test(cmd)
  const executable = jsEntry ? (env.TEAM_PULSE_NODE_BIN || process.execPath) : cmd
  const spawnArgs = [...(jsEntry ? [cmd] : []), 'app-server', '--stdio', '--enable', 'multi_agent_v2']
  const spawnEnv = jsEntry && process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env
  const child = spawn(executable, spawnArgs, {
    cwd, env: spawnEnv, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  })
  let next = 0
  const pending = new Map()
  const send = msg => child.stdin.write(JSON.stringify(msg) + '\n')
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('Codex 未确认 ' + method))
    }, 30000)
    pending.set(id, msg => {
      clearTimeout(timer)
      if (msg.error) reject(new Error('Codex ' + method + ' · ' + msg.error.message))
      else resolve(msg.result)
    })
    send({ id, method, params })
  })
  const client = { rpc, pid: child.pid }
  let fail
  const failure = new Promise((_, reject) => { fail = reject })
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.on('close', code => fail(new Error('Codex app-server 已断开，退出码 ' + code)))
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    try {
      const msg = JSON.parse(line)
      if (msg.method && msg.id != null) {
        send({ id: msg.id, error: { code: -32601, message: '此请求需要在 Codex 中交互处理' } })
      } else if (msg.id != null) {
        pending.get(msg.id)?.(msg)
        pending.delete(msg.id)
      } else client.notify?.(msg.method, msg.params)
    } catch (err) { fail(err) }
  })
  const stop = () => {
    if (client.turn) send({ id: ++next, method: 'turn/interrupt', params: client.turn })
    fail(aborted())
  }
  signal?.addEventListener('abort', stop, { once: true })
  try {
    await Promise.race([failure, rpc('initialize', {
      clientInfo: { name: 'team_pulse', version: '0.6.2' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })])
    send({ method: 'initialized' })
    return await Promise.race([failure, work(client)])
  } finally {
    signal?.removeEventListener('abort', stop)
    for (const finish of pending.values()) finish({ error: { message: '连接已关闭' } })
    pending.clear()
    lines.close()
    child.stdin.end()
    const kill = setTimeout(() => child.kill('SIGKILL'), 2000)
    kill.unref()
    child.once('close', () => clearTimeout(kill))
  }
}

async function matchingProjects(rpc, cwd) {
  const key = p => canonicalPath(p)
  const root = key(cwd)
  const found = []
  let cursor
  do {
    const page = await rpc('project/list', { cursor, limit: 100 })
    found.push(...(page.data || []).filter(p => p.roots.some(r => key(r.path) === root)))
    cursor = page.nextCursor
  } while (cursor)
  return found
}

// Register the directory as a local project in the running Codex desktop app.
// Merely calling project/create creates an app-server row which the desktop UI
// does not necessarily show. `open -g -a Codex <dir>` uses the same local
// registration path as opening a folder, without bringing the app forward.
async function openDesktopProject(cwd) {
  await new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/open', ['-g', '-a', 'Codex', cwd], { stdio: 'ignore' })
    let settled = false
    const finish = err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      err ? reject(err) : resolve()
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(new Error('Codex 桌面项目注册命令超时'))
    }, 5000)
    child.once('error', finish)
    child.once('exit', (code, signal) => finish(code === 0 ? null : new Error(`Codex 桌面项目注册失败（${signal || code}）`)))
  })
}

// The desktop's local project list is a separate, persisted view. Resolve its
// canonical app-server project and wait for asynchronous registration. Never
// mistake the legacy app-server-only project for a desktop-visible one.
export async function resolveDesktopProject(rpc, cwd, {
  knownLegacyId = '', verified = false, seen = [], register = openDesktopProject,
  pollMs = 250, timeoutMs = 15000,
} = {}) {
  if (verified && knownLegacyId && seen.some(p => p.id === knownLegacyId)) return knownLegacyId
  // LaunchServices may return after the desktop registration, or may itself
  // stall while the desktop finishes registering the directory. Neither the
  // acknowledgement nor the exit of `open` is evidence that project/list has
  // updated. Start registration once, but discover the canonical project
  // independently so a launcher error cannot discard a registration that
  // arrives a moment later.
  let registerError = null
  Promise.resolve().then(() => register(cwd)).catch(err => { registerError = err })
  const started = Date.now()
  let matches = seen
  for (;;) {
    const candidates = matches.filter(p => p.id !== knownLegacyId)
    // Prefer the newest matching desktop registration. Once a verified project
    // is reused above we don't open on every round. For migrated old roles a
    // newer canonical project appears in addition to their known legacy row.
    if (candidates.length) return [...candidates].sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))[0].id
    if (Date.now() - started >= timeoutMs) break
    await new Promise(resolve => setTimeout(resolve, pollMs))
    matches = await matchingProjects(rpc, cwd)
  }
  const detail = registerError ? '（注册命令报错：' + String(registerError.message).slice(0, 180) + '）' : ''
  throw new Error('Codex 桌面项目注册未完成：项目列表里没有出现该目录的桌面项目（不会把旧的 app-server 自建项目当成已绑定）' + detail)
}

async function projectFor(rpc, cwd, { desktop = false, knownLegacyId = '', verified = false, register = openDesktopProject, pollMs = 250, timeoutMs = 15000 } = {}) {
  const matches = await matchingProjects(rpc, cwd)
  if (desktop) return resolveDesktopProject(rpc, cwd, { knownLegacyId, verified, seen: matches, register, pollMs, timeoutMs })
  if (matches.length) return matches[0].id
  const root = canonicalPath(cwd)
  const idempotencyKey = createHash('sha256').update('team-pulse:' + root).digest('hex')
  const result = await rpc('project/create', { name: path.basename(cwd), roots: [{ path: cwd }], idempotencyKey })
  return result.project.id
}

export async function renameCodexThread(team, role) {
  if (role.engine !== 'codex' || role.peerId || !role.nativeSessionId) return
  const threadId = role.nativeSessionId
  const rename = ({ rpc }) => rpc('thread/name/set', { threadId, name: titleFor(team, role) })
  if (live.has(threadId)) return rename(live.get(threadId))
  return session({ cwd: role.workspace || team.workspace }, rename)
}

// Inject a targeted user message into the member's live turn. Returns true only
// when the app-server acknowledged `turn/steer`; an idle/unknown thread keeps
// the message queued in Team Pulse for the next round instead of spawning work.
export async function steerCodexThread(team, role, text, messageId) {
  if (!role || role.engine !== 'codex' || !role.nativeSessionId || !text || !String(text).trim()) return false
  const client = live.get(role.nativeSessionId)
  if (!client?.turn) return false
  const expectedTurnId = client.turn.turnId
  if (!expectedTurnId) return false
  try {
    const result = await client.rpc('turn/steer', {
      threadId: role.nativeSessionId,
      expectedTurnId,
      input: [{ type: 'text', text: String(text) }],
    })
    return result !== undefined && result !== null && result !== false
  } catch {
    return false
  }
}

async function descendants(rpc, ancestorThreadId) {
  const ids = new Set()
  let cursor
  do {
    const page = await rpc('thread/list', {
      ancestorThreadId, cursor, limit: 100, modelProviders: [],
      sourceKinds: ['subAgent', 'subAgentThreadSpawn'], useStateDbOnly: true,
    })
    for (const thread of page.data) if (thread.parentThreadId) ids.add(thread.id)
    cursor = page.nextCursor
  } while (cursor)
  return ids
}

// Keep the round capability out of desktop history and support Windows shells.
// The short-lived launcher contains only the mailbox environment, never login credentials.
async function mailboxPrompt(prompt, env, file) {
  if (!env.DSH_TEAM_MAILBOX || !env.DSH_TEAM_MAILBOX_KEY) return prompt
  const values = Object.fromEntries(['TEAM_PULSE_HOME', 'DSH_TEAM_ID', 'DSH_TEAM_AGENT', 'DSH_TEAM_ROLE',
    'DSH_TEAM_MAILBOX_KEY', 'DSH_TEAM_ROUND', 'DSH_TEAM_ROSTER'].map(k => [k, env[k]]))
  const source = 'Object.assign(process.env,' + JSON.stringify(values) + ')\nawait import(' +
    JSON.stringify(pathToFileURL(env.DSH_TEAM_MAILBOX).href) + ')\n'
  await writeFile(file, source, { mode: 0o600, flag: 'wx' })
  const q = s => "'" + String(s).replace(/'/g, "'\\''") + "'"
  const prefix = ['TEAM_PULSE_HOME', 'DSH_TEAM_ID', 'DSH_TEAM_AGENT', 'DSH_TEAM_MAILBOX_KEY', 'DSH_TEAM_ROUND']
    .map(k => k + '=' + q(env[k])).join(' ')
  const command = `node "${env.DSH_TEAM_MAILBOX}"`
  const safe = prompt.replaceAll(prefix + ' ' + command, command).replaceAll(command, `node "${file}"`)
  if (safe.includes(env.DSH_TEAM_MAILBOX_KEY)) throw new Error('无法从 Codex 会话中移除临时邮箱密钥')
  return safe
}

export async function runNativeCodex({
  cmd, env = process.env, team, role, round, prompt, model, signal,
  onText = () => {}, onChange = () => {}, desktopProjects = process.platform === 'darwin' && cmd === bundled,
  registerProject = openDesktopProject, projectPollMs = 250, projectRegisterTimeoutMs = 15000,
}) {
  const cwd = role.workspace || team.workspace
  const launcher = env.DSH_TEAM_PROMPT_FILE && env.DSH_TEAM_MAILBOX_KEY && env.DSH_TEAM_MAILBOX
    ? path.join(path.dirname(env.DSH_TEAM_PROMPT_FILE), 'mail-' + randomUUID() + '.mjs') : null
  // A role moved to another directory starts a new visible thread in that
  // directory's project instead of silently resuming the old cwd.
  const moved = !!role.nativeWorkspace && !(canonicalPath(role.nativeWorkspace) === canonicalPath(cwd))
  let threadId = role.nativeSessionId
  if (moved) {
    role.nativeSessionId = ''; threadId = ''
    role.nativeProjectId = null; role.nativeProjectVerified = false; role.nativeProjectMode = 'unbound'
  }
  const priorVerified = role.nativeProjectVerified === true
  // Remember a CLI-only row across a failed registration. Otherwise a retry
  // cannot tell that old row apart from a desktop-visible project.
  const legacyHint = role.nativeLegacyProjectId || (!priorVerified && role.nativeProjectId ? role.nativeProjectId : '')
  try {
    if (launcher) prompt = await mailboxPrompt(prompt, env, launcher)
    return await session({ cmd, cwd, env, signal }, async client => {
      const { rpc } = client
      role.pid = client.pid
      role.nativeWarning = ''
      const warn = err => { role.nativeWarning = String(err.message).slice(0, 300) }
      const projectWarning = err => {
        const message = String(err.message).slice(0, 300)
        role.nativeWarning = message
        role.nativeProjectWarning = message
        role.nativeProjectId = null
        role.nativeProjectVerified = false
        role.nativeProjectMode = 'unbound'
        role.updatedAt = Date.now()
        onChange()
      }
      const params = { cwd, model: model || undefined, approvalPolicy: 'never', sandbox: 'danger-full-access' }
      let projectId = await projectFor(rpc, cwd, {
        desktop: desktopProjects, knownLegacyId: priorVerified ? (role.nativeProjectId || '') : legacyHint, verified: priorVerified,
        register: registerProject, pollMs: projectPollMs, timeoutMs: projectRegisterTimeoutMs,
      }).catch(err => { projectWarning(err); return undefined })
      if (desktopProjects && legacyHint && !priorVerified) role.nativeLegacyProjectId = legacyHint
      if (signal?.aborted) throw aborted()
      const isNewThread = !threadId
      const { thread } = threadId
        ? await rpc('thread/resume', { ...params, threadId, excludeTurns: true })
        : await rpc('thread/start', { ...params, ephemeral: false, threadSource: 'user', projectId })
      if (!thread.id || (threadId && thread.id !== threadId)) throw new Error('Codex 会话身份不匹配')
      threadId = role.nativeSessionId = thread.id
      role.nativeWorkspace = canonicalPath(cwd)
      live.set(threadId, client)
      role.nativeExecution = true
      role.nativeSource = thread.source
      role.nativeProjectId = null
      role.nativeProjectVerified = false
      role.nativeProjectMode = 'unbound'
      role.updatedAt = Date.now()
      onChange()
      let projectBound = false
      const bindProject = async allowPending => {
        if (projectBound) return true
        try {
          // Registration can finish after the initial lookup timed out. A new
          // thread may not yet have a rollout, so don't delay its first turn
          // here; the post-turn bind retries discovery. A resumed thread can be
          // repaired immediately.
          if (!projectId && !desktopProjects) return false
          if (!projectId && allowPending && isNewThread) return false
          if (!projectId) {
            projectId = await projectFor(rpc, cwd, {
              desktop: desktopProjects, knownLegacyId: legacyHint, verified: false,
              register: registerProject, pollMs: projectPollMs, timeoutMs: projectRegisterTimeoutMs,
            })
            if (desktopProjects && legacyHint) role.nativeLegacyProjectId = legacyHint
          }
          let associated = !desktopProjects && thread.projectId === projectId
          let checked = null
          if (desktopProjects) {
            // thread/start may echo projectId without persisting it. Only the
            // authoritative read counts. A new thread can lack a rollout until
            // its first turn starts; defer that expected transient failure.
            checked = await rpc('thread/read', { threadId, includeTurns: false })
            associated = checked?.thread?.projectId === projectId
          }
          if (!associated) {
            try {
              await rpc('thread/metadata/update', { threadId, projectId })
            } catch (err) {
              if (allowPending && /no rollout found/i.test(err.message)) return false
              throw err
            }
            checked = await rpc('thread/read', { threadId, includeTurns: false })
            if (!checked?.thread || checked.thread.projectId !== projectId) throw new Error('回读的线程归属与目标项目不一致')
          }
          projectBound = true
          role.nativeProjectId = projectId
          role.nativeProjectVerified = desktopProjects
          role.nativeProjectMode = desktopProjects ? 'desktop-local-project' : 'app-server-project'
          if (role.nativeProjectWarning && role.nativeWarning === role.nativeProjectWarning) role.nativeWarning = ''
          role.nativeProjectWarning = ''
          delete role.nativeLegacyProjectId
          role.updatedAt = Date.now()
          onChange()
          return true
        } catch (err) {
          projectBound = false
          const message = String(err.message).slice(0, 300)
          role.nativeProjectId = null
          role.nativeProjectVerified = false
          role.nativeProjectMode = 'unbound'
          role.nativeProjectWarning = message
          role.nativeWarning = message
          onChange()
          return false
        }
      }
      await bindProject(true)
      await renameCodexThread(team, role).catch(warn)
      if (signal?.aborted) throw aborted()
      const previous = await descendants(rpc, threadId).catch(warn)
      const spawned = new Set()
      const record = id => {
        if (!id || spawned.has(id) || previous?.has(id)) return
        spawned.add(id)
        role.subagentRuns = (Number(role.subagentRuns) || 0) + 1
        role.subagentEvidence = `Codex · 第 ${round} 轮 · 原生子代理 ${spawned.size} 个 · ${[...spawned].slice(-6).join(', ')}`
        onChange()
      }
      let finalText = ''
      let complete
      const done = new Promise(resolve => { complete = resolve })
      client.notify = (method, event) => {
        if (event?.threadId !== threadId) return
        if (method === 'turn/started') client.turn = { threadId, turnId: event.turn.id }
        if (method === 'turn/completed' && (!client.turn || event.turn.id === client.turn.turnId)) complete(event.turn)
        if (method !== 'item/completed' || (client.turn && event.turnId !== client.turn.turnId)) return
        role.lastActivity = Date.now()
        const item = event.item
        if (item.type === 'agentMessage' && item.text) { finalText = item.text; onText(item.text) }
        if (item.type === 'subAgentActivity' && item.kind === 'started') record(item.agentThreadId)
        if (item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent' && item.status === 'completed') {
          for (const id of item.receiverThreadIds || []) record(id)
        }
      }
      const start = await rpc('turn/start', { threadId, input: [{ type: 'text', text: prompt, text_elements: [] }], effort: role.effort || undefined })
      client.turn = { threadId, turnId: start.turn.id }
      // The rollout is created with the first turn. Recheck after that boundary
      // so a newly created Team Pulse thread is actually attached, not just
      // acknowledged by thread/start.
      await bindProject(false)
      const turn = await done
      client.turn = null
      await bindProject(false)
      // Descendants include grandchildren, whose tool events the parent doesn't see.
      if (previous) {
        const current = await descendants(rpc, threadId).catch(warn)
        for (const id of current || []) record(id)
      }
      if (turn.status !== 'completed') throw new Error(turn.error?.message || 'Codex 轮次未完成 · ' + turn.status)
      if (!finalText.trim()) throw new Error('Codex 会话未返回汇报文本')
      await renameCodexThread(team, role).catch(warn)
      const meta = { native: true, threadId, turnId: turn.id, subagentRuns: spawned.size, subagentEvidence: spawned.size ? role.subagentEvidence : '' }
      return { text: finalText.trim(), meta }
    })
  } finally {
    live.delete(threadId)
    role.pid = null
    if (launcher) await unlink(launcher).catch(() => {})
  }
}
