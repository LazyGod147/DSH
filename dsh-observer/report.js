/**
 * End-of-session report: durable `recommendations.json` registry plus one
 * cumulative `REPORT.md`.
 *
 * The report is built deterministically from the journal — no model is called.
 * Its whole point is deduplication: a recommendation is announced in full once,
 * on the session that first sees the problem, and never again as "new". The
 * text itself is persisted per item (`recommendation`) and re-rendered forever
 * in the durable reference section, so it can never be lost by a rewrite. A
 * problem that stops appearing for RESOLVE_AFTER_SESSIONS completed sessions is
 * marked `resolved` and listed as "похоже исправлено".
 */

import { loadIssues } from './store.js'
import { RECOMMENDATIONS, oneLine } from './classifier.js'

const fs = () => builtin('fs')
const path = () => builtin('path')

function builtin(id) {
  const proc = globalThis.process
  if (proc && typeof proc.getBuiltinModule === 'function') return proc.getBuiltinModule(id)
  throw new Error(`cannot load node builtin '${id}' (process.getBuiltinModule unavailable)`)
}

const RECOMMENDATIONS_FILE = 'recommendations.json'
const RECOMMENDATIONS_TMP = 'recommendations.json.tmp'
const REPORT_FILE = 'REPORT.md'
/** Sessions without a trace of an open problem before it counts as resolved. */
export const RESOLVE_AFTER_SESSIONS = 3
/** Sessions listed at the bottom of the report. */
export const RECENT_SESSIONS = 5
/** Recommendation key when the category has no table entry. */
const FALLBACK_RECOMMENDATION = 'Разобрать пример из журнала и закрыть проблему через observer_resolve.'
/** Excerpt cap stored in the registry (characters). */
export const EXCERPT_LIMIT = 200

/** Paths of the two report files inside a journal directory. */
export function reportPaths(journalDir) {
  const p = path()
  return {
    dir: journalDir,
    recommendations: p.join(journalDir, RECOMMENDATIONS_FILE),
    report: p.join(journalDir, REPORT_FILE),
  }
}

/** Recommendation text for a category (exported table, with a safe fallback). */
export function recommendationFor(category) {
  const key = typeof category === 'string' ? category : ''
  return RECOMMENDATIONS[key] || FALLBACK_RECOMMENDATION
}

/** One-line, length-capped excerpt for the registry. */
function shortExcerpt(value) {
  return oneLine(value).slice(0, EXCERPT_LIMIT)
}

/** String array without duplicates or empties. */
function stringList(value) {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string' && entry !== '') : []
}

/**
 * Stable deduplication key for one journal issue.
 *
 * Prefers the issue `key` (stable sha256 of category+tool+excerpt); otherwise
 * the category, plus the sorted tool list when the issue carries tools.
 */
export function recommendationKey(issue) {
  if (!issue || typeof issue !== 'object') return 'unknown'
  if (typeof issue.key === 'string' && issue.key !== '') return issue.key
  const category = typeof issue.category === 'string' && issue.category !== '' ? issue.category : 'unknown'
  const tools = Array.isArray(issue.tools) ? issue.tools.filter((tool) => typeof tool === 'string' && tool !== '') : []
  return tools.length > 0 ? `${category}:${tools.slice().sort().join(',')}` : category
}

/** Empty registry. */
export function emptyRegistry() {
  return { version: 1, updatedAt: new Date().toISOString(), items: {} }
}

/** Read the registry; a missing or corrupt file yields the empty one. */
export function loadRecommendations(journalDir) {
  let raw
  try {
    raw = fs().readFileSync(reportPaths(journalDir).recommendations, 'utf8')
  } catch {
    return emptyRegistry()
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || typeof parsed.items !== 'object' || parsed.items === null) {
      return emptyRegistry()
    }
    return parsed
  } catch {
    return emptyRegistry()
  }
}

/** Atomic write: temp file first, then rename. */
function writeAtomic(target, tmp, text) {
  const f = fs()
  f.writeFileSync(tmp, text, 'utf8')
  f.renameSync(tmp, target)
}

/** Best-effort mkdir: a broken path must not escape as an exception. */
function ensureDir(dir) {
  try {
    fs().mkdirSync(dir, { recursive: true })
  } catch {
    // A missing directory surfaces later as a normal write error.
  }
}

/** Persist the registry atomically. */
export function saveRecommendations(journalDir, registry) {
  const paths = reportPaths(journalDir)
  registry.version = 1
  registry.updatedAt = new Date().toISOString()
  writeAtomic(paths.recommendations, paths.recommendations + '.tmp', `${JSON.stringify(registry, null, 2)}\n`)
  return paths.recommendations
}

/** Short ISO date (YYYY-MM-DD) for a timestamp, or '—'. */
function day(value) {
  const text = typeof value === 'string' ? value.slice(0, 10) : ''
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '—'
}

function unique(list) {
  const out = []
  for (const value of list) if (value && !out.includes(value)) out.push(value)
  return out
}

/**
 * Merge the current `issues.json` into the registry for one finished session.
 *
 * @param {{ registry?: object, issues?: object[], sessionId?: string | null, now?: string }} input
 * @returns {{ registry: object, fresh: object[], ongoing: object[], resolved: object[], order: string[] }}
 */
export function mergeRecommendations({ registry, issues = [], sessionId = null, now = new Date().toISOString() }) {
  const data = registry && typeof registry === 'object' && registry.items ? registry : emptyRegistry()
  if (!data.items || typeof data.items !== 'object') data.items = {}
  const order = Array.isArray(data.order) ? data.order.slice() : Object.keys(data.items)
  const fresh = []
  const ongoing = []
  const resolvedNow = []
  // Items recorded before this call: a repeated run for the SAME session must
  // rebuild `fresh` the same way, so the report is reproducible (idempotency).
  const knownBefore = new Set(Object.keys(data.items))

  for (const issue of issues) {
    if (!issue || typeof issue !== 'object') continue
    const key = recommendationKey(issue)
    const category = typeof issue.category === 'string' && issue.category !== '' ? issue.category : 'unknown'
    const sessions = Array.isArray(issue.sessions) ? issue.sessions.filter((id) => typeof id === 'string' && id !== '') : []
    const tools = stringList(issue.tools)
    const excerpt = shortExcerpt(issue.excerpt)
    let item = data.items[key]
    const isNew = !item
    // A problem is announced exactly once — on the first session that sees it.
    // Repeated runs for that same session keep the announcement (idempotency);
    // any later session only gets a counter line, while the text stays in the
    // durable reference section.
    const announcedNow = !knownBefore.has(key) || (sessionId !== null && item.firstSeenSession === sessionId)
    if (isNew) {
      item = {
        category,
        severity: issue.severity || 'low',
        firstSeen: issue.firstSeen || now,
        lastSeen: issue.lastSeen || now,
        sessions: [],
        occurrences: 0,
        reportedIn: [],
        status: 'open',
        // Durable reference: the text is decided once, on first sight, and is
        // never recomputed, so a later rewrite of REPORT.md cannot lose it.
        recommendation: recommendationFor(category),
        tools: tools.slice(),
        excerpt,
        firstSeenSession: sessions.length > 0 ? sessions[0] : sessionId || null,
      }
      data.items[key] = item
      order.push(key)
    }
    item.category = item.category || category
    item.severity = item.severity || issue.severity || 'low'
    item.firstSeen = item.firstSeen || issue.firstSeen || now
    item.lastSeen = issue.lastSeen || item.lastSeen || now
    // Text and provenance are filled once and then left alone; only a registry
    // written by an older version (no field at all) is completed here.
    if (typeof item.recommendation !== 'string' || item.recommendation === '') item.recommendation = recommendationFor(item.category)
    if (typeof item.excerpt !== 'string') item.excerpt = excerpt
    if (!Array.isArray(item.tools)) item.tools = tools.slice()
    if (item.firstSeenSession == null) item.firstSeenSession = sessions.length > 0 ? sessions[0] : sessionId || null
    item.occurrences = Math.max(Number(item.occurrences) || 0, Number(issue.count) || 0)
    item.sessions = unique([...(Array.isArray(item.sessions) ? item.sessions : []), ...sessions])
    if (!Array.isArray(item.reportedIn)) item.reportedIn = []
    item.status = 'open'

    if (announcedNow) {
      if (sessionId && !item.reportedIn.includes(sessionId)) item.reportedIn.push(sessionId)
      fresh.push({ key, ...item })
    } else {
      ongoing.push({ key, ...item })
    }
  }

  // Problems that disappeared: open, but absent from the recent completed
  // sessions. `completedSessions` is newest last.
  const completed = Array.isArray(data.completedSessions) ? data.completedSessions : []
  const recentIds = completed.slice(-RESOLVE_AFTER_SESSIONS).map((entry) => entry && entry.id).filter(Boolean)
  const seenRecently = new Set()
  for (const entry of completed.slice(-RESOLVE_AFTER_SESSIONS)) {
    if (!entry) continue
    for (const key of Array.isArray(entry.keys) ? entry.keys : []) seenRecently.add(key)
  }
  if (recentIds.length >= RESOLVE_AFTER_SESSIONS) {
    for (const key of order) {
      const item = data.items[key]
      if (!item || item.status !== 'open' || seenRecently.has(key)) continue
      item.status = 'resolved'
      item.resolvedAt = now
      resolvedNow.push({ key, ...item })
    }
  }

  if (sessionId) {
    data.completedSessions = completed.slice(-(RECENT_SESSIONS * 2))
    const known = data.completedSessions.findIndex((entry) => entry && entry.id === sessionId)
    const entry = { id: sessionId, at: now, fresh: fresh.length }
    if (known === -1) data.completedSessions.push(entry)
    else data.completedSessions[known] = entry
  }
  data.order = order
  return { registry: data, fresh, ongoing, resolved: resolvedNow, order }
}

/** Recommendation text of one item: the persisted copy, else the table. */
export function itemRecommendation(item) {
  if (item && typeof item.recommendation === 'string' && item.recommendation !== '') return item.recommendation
  return recommendationFor(item ? item.category : '')
}

/** Full block for a category seen for the first time. */
function freshBlock(item) {
  const lines = []
  lines.push(`### ${item.category} — ${item.severity}`)
  lines.push('')
  lines.push(`Встречалось: ${item.occurrences} раз(а) в ${item.sessions.length} сессии(ях); впервые ${day(item.firstSeen)}, последний раз ${day(item.lastSeen)}.`)
  if (item.excerpt) lines.push(`Пример: ${oneLine(item.excerpt).slice(0, 200)}`)
  lines.push('')
  lines.push(`Рекомендация: ${itemRecommendation(item)}`)
  return lines.join('\n')
}

/**
 * Durable reference block (2-3 lines) for one registry item: number, severity,
 * category, status, counters and the recommendation text. Rebuilt from the
 * registry on every render, so the text survives any number of rewrites.
 */
export function referenceBlock(item, index) {
  const number = Number.isInteger(index) ? index + 1 : 1
  const status = item.status === 'resolved' ? 'resolved' : 'open'
  const tools = stringList(item.tools)
  const where = tools.length > 0 ? ` · инструмент: ${tools.join(', ')}` : ''
  const session = typeof item.firstSeenSession === 'string' && item.firstSeenSession !== '' ? item.firstSeenSession : '—'
  return [
    `${number}. [${item.severity || 'low'}] ${item.category} — ${status}, ${Number(item.occurrences) || 0} раз(а) в ${stringList(item.sessions).length} сессии(ях), впервые ${day(item.firstSeen)} (сессия ${session})${where}`,
    `   Рекомендация: ${itemRecommendation(item)}`,
  ].join('\n')
}

/** Compact counter line for a problem already reported earlier. */
export function compactLine(item, { resolved = false } = {}) {
  const head = `- [${item.severity || 'low'}] ${item.category} — `
  if (resolved) {
    return `${head}похоже исправлено: не встречалось ${RESOLVE_AFTER_SESSIONS} сессии подряд (было ${item.occurrences} раз, последний раз ${day(item.lastSeen)})`
  }
  return `${head}открыто ${item.sessions.length} сессии, ${item.occurrences} раз, впервые ${day(item.firstSeen)}, последний раз ${day(item.lastSeen)}`
}

/**
 * Render the cumulative markdown report.
 * @param {{ sessionId?: string | null, cwd?: string | null, merged: object, now?: string, journalDir?: string }} input
 */
export function renderReport({ sessionId = null, cwd = null, merged, now = new Date().toISOString(), journalDir = null }) {
  const items = merged.registry.items || {}
  const all = Object.keys(items).map((key) => ({ key, ...items[key] }))
  const open = all.filter((item) => item.status !== 'resolved')
  const resolved = all.filter((item) => item.status === 'resolved')
  const byCategory = new Map()
  for (const item of open) byCategory.set(item.category, (byCategory.get(item.category) || 0) + 1)

  const lines = []
  lines.push('# Отчёт наблюдателя DSH')
  lines.push('')
  lines.push(`Обновлён: ${now} | Сессия: ${sessionId || '—'} | Рабочая область: ${cwd || '—'}`)
  lines.push('')

  lines.push('## Новое в этой сессии')
  lines.push('')
  if (merged.fresh.length === 0) {
    lines.push('Новых проблем нет — все рекомендации уже выданы ранее.')
  } else {
    merged.fresh.forEach((item, index) => {
      if (index > 0) lines.push('')
      lines.push(freshBlock(item))
    })
  }
  lines.push('')

  // Durable reference: every registry item in `order`, text included. This
  // section is why a recommendation can never disappear from the file again.
  lines.push('## Все выданные рекомендации')
  lines.push('')
  if (all.length === 0) {
    lines.push('Пусто.')
  } else {
    const ordered = []
    for (const key of Array.isArray(merged.order) ? merged.order : []) {
      if (items[key] && !ordered.some((entry) => entry.key === key)) ordered.push({ key, ...items[key] })
    }
    for (const item of all) if (!ordered.some((entry) => entry.key === item.key)) ordered.push(item)
    ordered.forEach((item, index) => {
      if (index > 0) lines.push('')
      lines.push(referenceBlock(item, index))
    })
  }
  lines.push('')

  lines.push('## Открыто давно (без повторов)')
  lines.push('')
  if (merged.ongoing.length === 0) lines.push('Пусто.')
  else for (const item of merged.ongoing) lines.push(compactLine(item))
  lines.push('')

  lines.push('## Похоже исправлено')
  lines.push('')
  const recentlyResolved = merged.resolved.length > 0
    ? merged.resolved
    : resolved.filter((item) => item.resolvedAt && day(item.resolvedAt) === day(now))
  if (recentlyResolved.length === 0) lines.push('Пусто.')
  else for (const item of recentlyResolved) lines.push(compactLine(item, { resolved: true }))
  lines.push('')

  lines.push('## Сводка')
  lines.push('')
  lines.push(`- Всего проблем: ${all.length}; открыто: ${open.length}; решено: ${resolved.length}.`)
  const breakdown = [...byCategory.entries()].sort((a, b) => b[1] - a[1]).map(([category, count]) => `${category} ×${count}`)
  lines.push(`- По категориям: ${breakdown.length > 0 ? breakdown.join(', ') : '—'}.`)
  if (journalDir) lines.push(`- Журнал: ${journalDir}`)

  const completed = Array.isArray(merged.registry.completedSessions) ? merged.registry.completedSessions : []
  if (completed.length > 0) {
    lines.push('')
    lines.push('Последние сессии:')
    for (const entry of completed.slice(-RECENT_SESSIONS)) {
      lines.push(`- ${entry.id || '—'} · ${entry.at || '—'} · нового: ${Number(entry.fresh) || 0}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * Report text without its volatile marks (timestamps and the session ids of
 * the "recent sessions" footer). A re-flush of the same session changes only
 * these, so it must leave the file alone.
 */
function stableText(value) {
  return value
    .split('\n')
    .filter((line) => !line.startsWith('Обновлён:'))
    .filter((line) => !line.startsWith('- ') || !line.includes(' · '))
    .map((line) => line.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '<ts>').replace(/\d{4}-\d{2}-\d{2}/g, '<date>'))
    .join('\n')
}

/**
 * Build (and persist) the report for one finished session. Any error is
 * reported to the caller and never thrown further.
 *
 * @returns {{ ok: boolean, changed: boolean, reportPath: string, recommendationsPath: string, fresh: number, open: number, resolved: number, error?: string }}
 */
export function writeSessionReport(journalDir, { sessionId = null, cwd = null, now = new Date().toISOString() } = {}) {
  const paths = reportPaths(journalDir)
  ensureDir(paths.dir)
  const issues = loadIssues(journalDir).issues || []
  const merged = mergeRecommendations({
    registry: loadRecommendations(journalDir),
    issues,
    sessionId,
    now,
  })
  const text = renderReport({ sessionId, cwd, merged, now, journalDir })
  saveRecommendations(journalDir, merged.registry)

  let previous = null
  try {
    previous = fs().readFileSync(paths.report, 'utf8')
  } catch {
    previous = null
  }
  // Only timestamps and the "recent sessions" footer are volatile; when they
  // are the sole difference the report is left untouched so its mtime keeps
  // meaning "content changed".
  let changed = previous !== text
  if (changed && typeof previous === 'string') changed = stableText(previous) !== stableText(text)
  if (changed) writeAtomic(paths.report, `${paths.report}.tmp`, text)

  const open = Object.values(merged.registry.items || {}).filter((item) => item.status !== 'resolved').length
  return {
    ok: true,
    changed,
    reportPath: paths.report,
    recommendationsPath: paths.recommendations,
    fresh: merged.fresh.length,
    open,
    resolved: merged.resolved.length,
    text,
  }
}

export { RECOMMENDATIONS_FILE, REPORT_FILE, RECOMMENDATIONS }
