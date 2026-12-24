// Real Codex model / reasoning-effort catalog from the CLI's own cache.
// The static table in orchestrator.js is only a historical fallback; every
// effort label here is forwarded unchanged (low..max, ultra, persistent, and
// any future label the CLI declares).
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function codexCachePath(env = process.env) {
  const home = env.CODEX_HOME || path.join(os.homedir(), '.codex')
  return path.join(home, 'models_cache.json')
}

const clean = (value, max = 80) => {
  const s = String(value ?? '').trim()
  return s && s.length <= max && !/[\x00-\x1f\x7f]/.test(s) ? s : ''
}

/** Read and normalize the Codex CLI's own `models_cache.json`. */
export function readCodexCatalog(options = {}) {
  const env = options.env || process.env
  const file = options.file || codexCachePath(env)
  let data
  try { data = JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
  const raw = Array.isArray(data?.models) ? data.models : []
  const models = []
  const hidden = []
  const seen = new Set()
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const slug = clean(entry.slug || entry.id || entry.model, 120)
    if (!slug || seen.has(slug)) continue
    seen.add(slug)
    const levels = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels
      : (Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts
        : (Array.isArray(entry.efforts) ? entry.efforts : []))
    const efforts = []
    for (const level of levels) {
      const label = clean(typeof level === 'string' ? level : (level?.effort || level?.reasoningEffort || level?.id), 80)
      if (label && !efforts.includes(label)) efforts.push(label)
    }
    if (!efforts.length) continue
    const defaultEffort = clean(entry.default_reasoning_level || entry.defaultReasoningLevel || entry.defaultEffort, 80)
    const model = {
      value: slug,
      label: clean(entry.display_name || entry.displayName || entry.name, 120) || slug,
      efforts,
      allowedEfforts: [...efforts],
      ...(efforts.includes(defaultEffort) ? { defaultEffort } : {}),
    }
    const isHidden = String(entry.visibility || '').toLowerCase() === 'hide' || entry.hidden === true
    if (isHidden) hidden.push(model); else models.push(model)
  }
  if (!models.length) return null
  const fetchedAt = clean(data.fetched_at || data.fetchedAt, 80)
  return { source: 'codex-models-cache', file, fetchedAt, models, hidden }
}

/** Replace Codex's static model table in an already-built engine catalog. */
export function applyCodexCatalog(engines, options = {}) {
  if (!Array.isArray(engines)) return engines
  const catalog = readCodexCatalog(options)
  const engine = engines.find(e => e?.id === 'codex')
  if (!catalog || !engine) return engines
  const first = catalog.models[0]
  const defaultLabel = options.defaultModel ? String(options.defaultModel) : ''
  const defaults = catalog.models.find(m => m.value === defaultLabel) || first
  const blank = {
    value: '', label: defaultLabel ? `CLI 默认（${defaultLabel}）` : 'CLI 默认',
    efforts: [...defaults.efforts], allowedEfforts: [...defaults.efforts],
    ...(defaults.defaultEffort ? { defaultEffort: defaults.defaultEffort } : {}),
    ...(defaultLabel ? { defaultModel: defaultLabel } : {}),
  }
  engine.models = [blank, ...catalog.models.map(m => ({ ...m, allowedEfforts: [...m.efforts] }))]
  engine.defaultEffort = defaults.defaultEffort || defaults.efforts[0] || engine.defaultEffort
  engine.catalogSource = catalog.source
  engine.catalogFetchedAt = catalog.fetchedAt
  return engines
}
