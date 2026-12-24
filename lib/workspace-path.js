import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

/**
 * The canonical UNC target used by older Team Pulse builds. Kept as a fallback
 * so an existing Windows profile keeps working when the drive letter is not
 * mapped in a GUI, WMI, or headless logon session.
 */
export const LEGACY_SHARED_UNC = String.raw`\\192.168.3.3\work`

function stripTrailingWin(value) {
  if (!value) return value
  // Keep a drive root as C:\ (fs APIs accept it); UNC share roots lose their
  // trailing slash so Z:\ and \\server\share compare and persist identically.
  if (/^[a-zA-Z]:[\\/]+$/.test(value)) return value.slice(0, 2) + '\\'
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]*$/.test(value)) return value.replace(/[\\/]+$/, '')
  return value.replace(/[\\/]+$/, '') || value
}

function stripTrailingPosix(value) {
  if (!value) return value
  return value.replace(/\/+$/, '') || '/'
}

/** Read the persistent HKCU\Network mapping for one Windows drive letter. */
export function readDriveRemoteRoot(drive, options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return ''
  const letter = String(drive || '').replace(/[:\\/].*$/, '').toUpperCase()
  if (!/^[A-Z]$/.test(letter)) return ''
  const env = options.env || process.env
  const overrides = String(env.TEAM_PULSE_DRIVE_REMOTES || '').split(';').map(s => s.trim()).filter(Boolean)
  for (const item of overrides) {
    const m = item.match(/^([A-Za-z])=(.*)$/)
    if (m && m[1].toUpperCase() === letter && m[2].trim()) return m[2].trim().replace(/[\\/]+$/, '')
  }
  try {
    const runner = options.spawnSyncImpl || spawnSync
    const q = runner('reg', ['query', `HKCU\\Network\\${letter}`, '/v', 'RemotePath'], { encoding: 'utf8', windowsHide: true }).stdout || ''
    const hit = q.match(/RemotePath\s+REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/i)
    return hit ? hit[1].trim().replace(/[\\/]+$/, '') : ''
  } catch { return '' }
}

/**
 * Build a path resolver whose platform and filesystem are injectable, so the
 * Windows alias rules can be tested without a real Z: mapping.
 */
export function createWorkspaceResolver(options = {}) {
  const platform = options.platform ?? process.platform
  const win = platform === 'win32'
  const P = win ? path.win32 : path.posix
  const env = options.env || process.env
  const home = options.home ?? os.homedir()
  const existsSync = options.existsSync || (p => { try { return fs.existsSync(p) } catch { return false } })
  const statSync = options.statSync || (p => fs.statSync(p))
  const realpathNative = options.realpathNative || (p => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p)))
  const realpath = options.realpath || (p => fs.realpathSync(p))
  const driveRemote = options.driveRemote || (drive => readDriveRemoteRoot(drive, { platform, env, spawnSyncImpl: options.spawnSyncImpl }))

  function expandHome(value) {
    let raw = String(value ?? '').trim()
    if (!raw) return ''
    if (raw === '~') return home
    if (/^~[\\/]/.test(raw)) return P.join(home, raw.slice(2))
    return raw
  }

  function mapDrive(value) {
    if (!win) return ''
    const m = String(value || '').match(/^([a-zA-Z]):(.*)$/)
    if (!m) return ''
    const root = driveRemote(m[1])
    if (!root) return ''
    const tail = String(m[2] || '').replace(/^[\\/]+/, '').replace(/[\\/]+/g, '\\')
    const base = root.replace(/[\\/]+$/, '')
    // A drive root mapping must keep its slash: "D:" alone is drive-relative.
    if (!tail && /^[A-Za-z]:$/.test(base)) return base + '\\'
    return base + (tail ? '\\' + tail : '')
  }

  /** Canonical absolute path; on Windows a mapped drive resolves to its UNC. */
  function canonical(value) {
    let raw = expandHome(value)
    if (!raw) return ''
    if (win) {
      const unc = mapDrive(raw)
      if (unc && existsSync(unc)) raw = unc
    }
    let out = raw
    try { out = realpathNative(raw) || raw } catch {
      try { out = realpath(raw) || raw } catch { /* keep the candidate for error text */ }
    }
    if (win) {
      out = String(out).replace(/^\\\\\?\\UNC\\/i, '\\\\')
      return stripTrailingWin(out)
    }
    return stripTrailingPosix(out)
  }

  function key(value) {
    const c = canonical(value)
    return win ? c.toLowerCase() : c
  }

  function same(a, b) {
    const ka = key(a)
    return !!ka && ka === key(b)
  }

  function isShareRoot(value) {
    if (!win) return false
    const c = canonical(value)
    if (/^\\\\[^\\/]+\\[^\\/]+$/.test(c)) return true
    const m = c.match(/^([a-zA-Z]):\\?$/)
    return !!(m && driveRemote(m[1]))
  }

  function isForbidden(value) {
    const c = canonical(value)
    if (!c) return true
    if (same(c, home)) return true
    const root = P.parse(c).root
    if (same(c, root) && !isShareRoot(c)) return true
    return false
  }

  function sharedRoots() {
    if (!win) return []
    const out = []
    const add = (value, label, source = 'shared') => {
      const raw = expandHome(value)
      if (!raw) return
      const c = canonical(raw)
      if (!c) return
      const k = key(c)
      if (out.some(r => key(r.path) === k)) return
      let exists = false
      try { exists = statSync(c).isDirectory() } catch {}
      out.push({ path: c, label: label || c, source, exists })
    }
    const explicit = env.TEAM_PULSE_DEFAULT_WORKSPACE || env.TEAM_PULSE_SHARED_WORKSPACE || env.TEAM_PULSE_SHARE_UNC
    if (explicit) add(explicit, '共享盘工作区（默认）', 'shared')
    const zRoot = driveRemote('Z')
    if (zRoot) add(zRoot, 'Moving 共享盘 work（Z: 映射）', 'shared')
    add(LEGACY_SHARED_UNC, 'Moving 共享盘 work', 'shared')
    // Some deployments mount the share one level up; accept Z:\work when it
    // really exists, but never invent it or silently create a new folder.
    add('Z:\\work', 'Z:\\work（共享盘子目录）', 'shared')
    return out
  }

  function defaultShared() {
    if (!win) return ''
    return sharedRoots().find(r => r.exists)?.path || ''
  }

  function resolve(value) {
    let raw = expandHome(value)
    if (!raw) {
      if (!win) throw new Error('请填写一个明确的项目工作目录')
      const d = defaultShared()
      if (!d) throw new Error('未找到可用的默认共享工作区：请确认 Z: 映射或 ' + LEGACY_SHARED_UNC + ' 在当前会话可访问')
      return d
    }
    if (!win) {
      try { return stripTrailingPosix(realpathNative(raw) || raw) } catch { return raw }
    }
    const unc = mapDrive(raw)
    if (unc && existsSync(unc)) raw = unc
    return canonical(raw)
  }

  function validate(value) {
    const ws = resolve(value)
    if (!ws) throw new Error('请填写一个明确的项目工作目录')
    if (!P.isAbsolute(ws)) throw new Error('工作目录需要是绝对路径')
    let st
    try { st = statSync(ws) } catch { throw new Error('工作目录不存在：' + ws) }
    if (!st.isDirectory()) throw new Error('工作目录不是文件夹')
    if (isForbidden(ws)) throw new Error('不要直接在主目录或磁盘根目录启动，请填写一个明确的项目文件夹')
    return canonical(ws)
  }

  return { platform, win, home, expandHome, mapDrive, canonical, key, same, isShareRoot, isForbidden, sharedRoots, defaultShared, resolve, validate }
}

const DEFAULT_RESOLVER = createWorkspaceResolver()

/** Cross-module helpers used by native-dsh/native-codex for alias comparisons. */
export function canonicalPath(value) {
  return DEFAULT_RESOLVER.canonical(value)
}

export function sameLocalPath(a, b) {
  return DEFAULT_RESOLVER.same(a, b)
}
