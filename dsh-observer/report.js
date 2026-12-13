/**
 * End-of-session report: durable `recommendations.json` registry plus one
 * cumulative `REPORT.md`.
 *
 * The report is built deterministically from the journal — no model is called.
 * Its whole point is deduplication: a recommendation is announced in full once,
 * on the session that first sees the problem, and never again as "new". The
 * text itself is persisted per item (`recommendation`) and re-rendered forever
 * in the durable reference section, so it can never be lost by a rewrite. A
 * problem that stops appearing is marked `resolved` only when BOTH hold: it was
 * absent for RESOLVE_AFTER_SESSIONS completed sessions AND at least
 * RESOLVE_AFTER_HOURS of real time passed since it was last seen. Sub-agents
 * spawn their own sessions, so three sessions can pass in seconds; the time
 * gate is what keeps "похоже исправлено" from being claimed too early.
 */

import { loadIssues, resolveIssueByKey } from './store.js'
import { RECOMMENDATIONS, matchSolution, oneLine } from './classifier.js'
import { FIX_TRIGGER, isNoiseIssue } from './notify.js'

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
/** Real hours since `lastSeen` before a quiet problem counts as resolved. */
export const RESOLVE_AFTER_HOURS = 24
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

/**
 * Recommendation text for a category, narrowed to the symptom when the text is
 * known: the confirmed fix from `dsh-solutions/solutions.json` wins, the
 * per-category table of `RECOMMENDATIONS` is the fallback. Never throws — a
 * missing registry just means the category answer.
 *
 * @param {string} category observer category
 * @param {string} [text] tool output the category was derived from
 * @param {string | null} [toolName] tool that produced it
 * @returns {string}
 */
export function recommendationFor(category, text, toolName) {
  const key = typeof category === 'string' ? category : ''
  if (typeof text === 'string' && text !== '') {
    let known = null
    try {
      known = matchSolution(text, toolName)
    } catch {
      known = null
    }
    if (known) return known.solution
  }
  return RECOMMENDATIONS[key] || FALLBACK_RECOMMENDATION
}

/* --------------------------------------------------------- open-issue digest */

/** Severity ordering for the digest: high first. */
const SEVERITY_ORDER = { high: 3, medium: 2, low: 1 }
/** Excerpt shown next to one issue in the digest (characters). */
export const DIGEST_EXCERPT = 120

/** Numeric rank of a severity, for sorting. */
function severityRank(value) {
  return SEVERITY_ORDER[value] || 0
}

/**
 * Open issues, highest severity first, then the most frequent.
 * Pure: works on plain aggregate rows.
 *
 * @param {object[]} issues aggregate rows
 * @returns {object[]} sorted copy
 */
export function sortOpenIssues(issues) {
  const list = Array.isArray(issues) ? issues.filter((issue) => issue && typeof issue === 'object') : []
  return list
    .filter((issue) => issue.status !== 'resolved')
    .slice()
    .sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || (Number(b.count) || 0) - (Number(a.count) || 0))
}

/**
 * Short digest of the open issues for `observer_report`: header counters, the
 * open list (severity, count, category, excerpt, recommendation), one line for
 * the filtered noise, and the call to action.
 *
 * @param {{ issues?: object[], limit?: number, journalDir?: string | null, path?: string | null }} input
 * @returns {string} markdown-ish plain text
 */
export function buildOpenSummary({ issues = [], limit = 10, journalDir = null, path = null } = {}) {
  const all = Array.isArray(issues) ? issues.filter((issue) => issue && typeof issue === 'object') : []
  const open = sortOpenIssues(all)
  const resolved = all.length - open.length
  const noisy = open.filter((issue) => isNoiseIssue(issue))
  const real = open.filter((issue) => !isNoiseIssue(issue))
  const newHigh = real.filter((issue) => issue.severity === 'high').length

  if (all.length === 0) {
    return 'Проблем нет: журнал пуст, исправлять нечего.'
  }

  const lines = []
  lines.push('# Наблюдения DSH: открытые проблемы')
  lines.push('')
  lines.push(`Всего: ${all.length} · открыто: ${open.length} · решено: ${resolved} · новых high: ${newHigh}.`)
  if (typeof path === 'string' && path !== '') lines.push(`Журнал: ${path}`)
  lines.push('')

  if (real.length === 0) {
    lines.push(noisy.length > 0 ? 'Открытых проблем нет: всё, что осталось, скрыто как шум.' : 'Открытых проблем нет.')
  } else {
    const shown = real.slice(0, limit)
    shown.forEach((issue, index) => {
      const category = issue.category || 'unknown'
      const severity = issue.severity || 'low'
      const count = Number(issue.count) || 0
      const excerpt = oneLine(issue.excerpt).slice(0, DIGEST_EXCERPT)
      const key = typeof issue.key === 'string' ? issue.key.slice(0, 12) : '—'
      lines.push(`${index + 1}. [${severity}] ${category} ×${count} · ключ ${key}`)
      if (excerpt !== '') lines.push(`   Пример: ${excerpt}`)
      lines.push(`   Рекомендация: ${recommendationFor(category)}`)
    })
    if (real.length > shown.length) lines.push(`… и ещё ${real.length - shown.length}: увеличьте limit.`)
  }

  if (noisy.length > 0) {
    lines.push('')
    lines.push(`${noisy.length} ${plural(noisy.length, 'проблема скрыта', 'проблемы скрыты', 'проблем скрыто')} как шум (отказы политики доступа, разовые тестовые скрипты, сетевые таймауты); они остались в REPORT.md и issues.json.`)
  }
  lines.push('')
  lines.push(`Напишите «${FIX_TRIGGER}», чтобы исправить открытые проблемы.`)
  if (typeof journalDir === 'string' && journalDir !== '') lines.push(`Каталог журнала: ${journalDir}`)
  return lines.join('\n')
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

/** Milliseconds of a timestamp, or null when it is missing or unparsable. */
function timestamp(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/** Russian plural form for a count: 1 день, 2 дня, 5 дней. */
function plural(count, one, few, many) {
  const n = Math.abs(Math.trunc(count))
  const tail10 = n % 10
  const tail100 = n % 100
  if (tail10 === 1 && tail100 !== 11) return one
  if (tail10 >= 2 && tail10 <= 4 && (tail100 < 12 || tail100 > 14)) return few
  return many
}

/**
 * Human-readable interval in Russian: "2 дня", "5 часов", "40 минут".
 * Returns '—' when the interval is not a finite number of milliseconds.
 */
export function humanInterval(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const minutes = Math.floor(ms / 60000)
  if (minutes < 1) return 'меньше минуты'
  if (minutes < 60) return `${minutes} ${plural(minutes, 'минута', 'минуты', 'минут')}`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} ${plural(hours, 'час', 'часа', 'часов')}`
  const days = Math.floor(hours / 24)
  return `${days} ${plural(days, 'день', 'дня', 'дней')}`
}

function unique(list) {
  const out = []
  for (const value of list) if (value && !out.includes(value)) out.push(value)
  return out
}

/**
 * Copy an automatic resolution back into `issues.json`, which is the file the
 * digest and the report count open/resolved by. Without this the registry said
 * "resolved" while the aggregate stayed `open` forever, so "решено" was always 0.
 * Idempotent and silent on a missing aggregate: the caller only needs the file
 * to agree, never an exception.
 *
 * @param {string} journalDir journal directory
 * @param {object[]} resolvedNow items resolved by this flush
 * @param {string} now resolution timestamp
 * @returns {number} how many rows actually changed
 */
export function syncResolvedIssues(journalDir, resolvedNow, now) {
  const list = Array.isArray(resolvedNow) ? resolvedNow : []
  let changed = 0
  for (const item of list) {
    const key = item && typeof item.key === 'string' ? item.key : ''
    if (key === '') continue
    try {
      const out = resolveIssueByKey(journalDir, key, { reason: 'auto: quiet run', at: now })
      if (out && out.changed) changed += 1
    } catch {
      // A broken aggregate must never break the report itself.
    }
  }
  return changed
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

  // A rewritten aggregate may keep a row that a newer flush already rolled
  // back; the timestamp proves the regression, so the sighting is not lost.
  let rewound = false
  const fileKeys = new Set(issues.filter((issue) => issue && typeof issue === 'object').map((issue) => recommendationKey(issue)))
  const issueByKey = new Map()
  for (const issue of issues) {
    if (!issue || typeof issue !== 'object') continue
    const known = issueByKey.get(recommendationKey(issue))
    const knownMs = known ? timestamp(known.lastSeen) : null
    if (known === undefined || knownMs === null || (timestamp(issue.lastSeen) || 0) > knownMs) issueByKey.set(recommendationKey(issue), issue)
  }
  for (const [key, item] of Object.entries(data.items)) {
    if (!item || typeof item !== 'object' || fileKeys.has(key)) continue
    const current = issueByKey.get(key)
    if (!current) continue
    const seenMs = timestamp(current.lastSeen)
    if (seenMs === null || seenMs <= (timestamp(item.lastSeen) || -Infinity)) continue
    item.lastSeen = current.lastSeen
    item.occurrences = Math.max(Number(item.occurrences) || 0, Number(current.count) || 0)
    item.sessions = unique([...(Array.isArray(item.sessions) ? item.sessions : []), ...stringList(current.sessions)])
    if (item.status === 'resolved') {
      item.status = 'open'
      delete item.resolvedAt
      delete item.resolvedAfter
    }
    rewound = true
  }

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
        recommendation: recommendationFor(category, issue.excerpt, tools.length > 0 ? tools[0] : null),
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
    // The aggregate is authoritative for the last sighting: a rewrite can only
    // lag behind, never run ahead of the journal.
    item.lastSeen = issue.lastSeen || item.lastSeen || now
    if (timestamp(item.lastSeen) === null) item.lastSeen = issue.lastSeen || now
    // Text and provenance are filled once and then left alone; only a registry
    // written by an older version (no field at all) is completed here.
    if (typeof item.recommendation !== 'string' || item.recommendation === '') {
      const storedTool = Array.isArray(item.tools) && item.tools.length > 0 ? item.tools[0] : null
      item.recommendation = recommendationFor(item.category, issue.excerpt, storedTool || (tools.length > 0 ? tools[0] : null))
    }
    if (typeof item.excerpt !== 'string') item.excerpt = excerpt
    if (!Array.isArray(item.tools)) item.tools = tools.slice()
    if (item.firstSeenSession == null) item.firstSeenSession = sessions.length > 0 ? sessions[0] : sessionId || null
    item.occurrences = Math.max(Number(item.occurrences) || 0, Number(issue.count) || 0)
    item.sessions = unique([...(Array.isArray(item.sessions) ? item.sessions : []), ...sessions])
    if (!Array.isArray(item.reportedIn)) item.reportedIn = []
    // A problem that shows up again is open again, whatever it was before.
    const wasResolved = item.status === 'resolved'
    item.status = 'open'
    if (wasResolved) {
      delete item.resolvedAt
      delete item.resolvedAfter
    }

    if (announcedNow && !wasResolved) {
      if (sessionId && !item.reportedIn.includes(sessionId)) item.reportedIn.push(sessionId)
      fresh.push({ key, ...item })
    } else {
      ongoing.push({ key, ...item })
    }
  }

  // Problems that disappeared: open, but absent from the recent completed
  // sessions. `completedSessions` is newest last. Both conditions are required:
  // sub-agents open their own sessions, so three sessions alone can pass in
  // seconds and must never be read as "fixed".
  const completed = Array.isArray(data.completedSessions) ? data.completedSessions : []
  // The session flushing right now has finished too, so it belongs in the
  // count: leaving it out made the report lag reality by one session.
  const finished = sessionId && !completed.some((entry) => entry && entry.id === sessionId)
    ? [...completed, { id: sessionId, at: now }]
    : completed
  // Quiet run: count the finished sessions that ENDED AFTER the problem was
  // last seen. A fixed window over the newest sessions would also count the
  // session that first reported the problem as "quiet", so the threshold would
  // shift by one and depend on flush order.
  const nowMs = timestamp(now)
  if (nowMs !== null) {
    // Quiet window: RESOLVE_AFTER_SESSIONS completed sessions AND
    // RESOLVE_AFTER_HOURS of real time, measured from the last sighting.
    const quietWindowStart = nowMs - RESOLVE_AFTER_HOURS * 3600000
    for (const key of order) {
      const item = data.items[key]
      if (!item || item.status !== 'open') continue
      const lastMs = timestamp(item.lastSeen)
      // An unknown last sighting proves nothing: stay open rather than lie.
      if (lastMs === null) continue
      // A session that actually saw the problem never counts as quiet. The
      // session that first reported it records its completion a moment AFTER
      // the failure timestamp, so without this exclusion it would count itself
      // as quiet and the threshold would fire one session too early.
      const seenIn = new Set([
        ...(Array.isArray(item.sessions) ? item.sessions : []),
        ...(Array.isArray(item.reportedIn) ? item.reportedIn : []),
      ])
      if (item.firstSeenSession != null) seenIn.add(item.firstSeenSession)
      const quietSessions = finished.filter((entry) => {
        if (!entry) return false
        if (entry.id && seenIn.has(entry.id)) return false
        const atMs = timestamp(entry.at)
        return atMs !== null && atMs > lastMs
      }).length
      if (quietSessions < RESOLVE_AFTER_SESSIONS) continue
      if (lastMs > quietWindowStart) continue
      const quietMs = nowMs - lastMs
      item.status = 'resolved'
      item.resolvedAt = now
      item.resolvedAfter = humanInterval(quietMs)
      resolvedNow.push({ key, ...item })
    }
  }

  if (sessionId) {
    data.completedSessions = completed.slice(-(RECENT_SESSIONS * 2))
    const entry = { id: sessionId, at: now, fresh: fresh.length, keys: fresh.map((item) => item.key) }
    const known = data.completedSessions.findIndex((entry) => entry && entry.id === sessionId)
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

/** Short excerpt shown in compact lines (characters). */
export const LABEL_EXCERPT = 60

/**
 * Short distinguishing mark of one item: tool name plus the head of its
 * excerpt. Two problems of the same category have different keys but looked
 * identical in the compact lists, which made the report unreadable.
 */
export function itemLabel(item) {
  const parts = []
  const tools = stringList(item && item.tools)
  if (tools.length > 0) parts.push(tools.join(', '))
  const excerpt = oneLine(item && item.excerpt).replace(/[«»]/g, '')
  if (excerpt !== '') {
    const head = excerpt.slice(0, LABEL_EXCERPT)
    parts.push(`«${head}${excerpt.length > LABEL_EXCERPT ? '…' : ''}»`)
  }
  return parts.join(' · ')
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
  const label = itemLabel(item)
  const mark = label !== '' ? ` · ${label}` : ''
  const session = typeof item.firstSeenSession === 'string' && item.firstSeenSession !== '' ? item.firstSeenSession : '—'
  return [
    `${number}. [${item.severity || 'low'}] ${item.category}${mark} — ${status}, ${Number(item.occurrences) || 0} раз(а) в ${stringList(item.sessions).length} сессии(ях), впервые ${day(item.firstSeen)} (сессия ${session})${where}`,
    `   Рекомендация: ${itemRecommendation(item)}`,
  ].join('\n')
}

/** Compact counter line for a problem already reported earlier. */
export function compactLine(item, { resolved = false, now = null } = {}) {
  const label = itemLabel(item)
  const head = `- [${item.severity || 'low'}] ${item.category}${label !== '' ? ` · ${label}` : ''} — `
  if (resolved) {
    // The interval is part of the claim: "3 sessions" alone says nothing about
    // real time, and that is exactly what made the old wording misleading.
    let quiet = typeof item.resolvedAfter === 'string' && item.resolvedAfter !== '' ? item.resolvedAfter : null
    if (quiet === null) {
      const lastMs = timestamp(item.lastSeen)
      const resolvedMs = timestamp(item.resolvedAt)
      if (lastMs !== null && resolvedMs !== null) quiet = humanInterval(resolvedMs - lastMs)
      else if (lastMs !== null && timestamp(now) !== null) quiet = humanInterval(timestamp(now) - lastMs)
    }
    const span = quiet !== null ? `${RESOLVE_AFTER_SESSIONS} сессии и ${quiet}` : `${RESOLVE_AFTER_SESSIONS} сессии`
    return `${head}похоже исправлено: не встречалось ${span} (было ${item.occurrences} раз, последний раз ${day(item.lastSeen)})`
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
  else for (const item of merged.ongoing) lines.push(compactLine(item, { now }))
  lines.push('')

  lines.push('## Похоже исправлено')
  lines.push('')
  const recentlyResolved = merged.resolved.length > 0
    ? merged.resolved
    : resolved.filter((item) => item.resolvedAt && day(item.resolvedAt) === day(now))
  if (recentlyResolved.length === 0) lines.push('Пусто.')
  else for (const item of recentlyResolved) lines.push(compactLine(item, { resolved: true, now }))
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
  // The registry is only a view: the aggregate is the source of truth for the
  // counters, so an automatic resolution has to land in issues.json as well.
  syncResolvedIssues(journalDir, merged.resolved, now)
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
