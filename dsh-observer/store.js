/**
 * Journal storage: append-only `journal.jsonl` plus the deduplicated
 * `issues.json` aggregate. Pure Node builtins through process.getBuiltinModule,
 * so the host can load the module without resolving a dependency graph.
 */

import { maxSeverity, oneLine } from './classifier.js'

const JOURNAL_FILE = 'journal.jsonl'
const JOURNAL_ROTATED = 'journal.1.jsonl'
const ISSUES_FILE = 'issues.json'
const ISSUES_TMP = 'issues.json.tmp'
/** Rotate the raw journal once it grows past this size. */
export const JOURNAL_MAX_BYTES = 5 * 1024 * 1024
/** Sessions kept per issue. */
const MAX_SESSIONS = 20

function builtin(id) {
  const proc = globalThis.process
  if (proc && typeof proc.getBuiltinModule === 'function') return proc.getBuiltinModule(id)
  throw new Error(`cannot load node builtin '${id}' (process.getBuiltinModule unavailable)`)
}

const fs = () => builtin('fs')
const path = () => builtin('path')
const crypto = () => builtin('crypto')

/** Journal + aggregate paths for one directory. */
export function journalPaths(journalDir) {
  const p = path()
  return {
    dir: journalDir,
    journal: p.join(journalDir, JOURNAL_FILE),
    rotated: p.join(journalDir, JOURNAL_ROTATED),
    issues: p.join(journalDir, ISSUES_FILE),
  }
}

/**
 * Normalize text for deduplication: lowercase, drop volatile tokens (paths,
 * dates, hex/long ids, numbers), collapse whitespace, keep the first 120 chars.
 */
export function normalizeForDedupe(text) {
  return oneLine(text)
    .toLowerCase()
    .replace(/[a-z]:\\[^\s"']+/g, '<path>')
    .replace(/[a-z]:\/[^\s"']*/g, '<path>')
    .replace(/\/(?:[\w.-]+\/)+[\w.-]*/g, '<path>')
    .replace(/\d{4}-\d{2}-\d{2}(?:[t\s]\d{2}:\d{2}(?::\d{2})?)?/g, '<date>')
    .replace(/\b[0-9a-f]{8,}\b/g, '<hex>')
    .replace(/\b[\w-]{24,}\b/g, '<id>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
}

/** Stable sha256 hex key for one event. */
export function dedupeKey(category, tool, excerpt) {
  const seed = `${category}|${tool || '-'}|${normalizeForDedupe(excerpt)}`
  return crypto().createHash('sha256').update(seed, 'utf8').digest('hex')
}

/** Ensure the journal directory exists; returns the paths. */
export function ensureJournalDir(journalDir) {
  const paths = journalPaths(journalDir)
  fs().mkdirSync(paths.dir, { recursive: true })
  return paths
}

/** Rotate `journal.jsonl` to `journal.1.jsonl` when it is over the cap. */
function rotateIfNeeded(paths) {
  const f = fs()
  try {
    const stat = f.statSync(paths.journal)
    if (stat.size <= JOURNAL_MAX_BYTES) return false
    f.renameSync(paths.journal, paths.rotated)
    return true
  } catch {
    // Missing journal is the normal case; a failed rotation never blocks a write.
    return false
  }
}

/** Read the aggregate, creating the empty structure when absent or corrupt. */
export function loadIssues(journalDir) {
  const paths = journalPaths(journalDir)
  const empty = { version: 1, updatedAt: new Date().toISOString(), issues: [] }
  let raw
  try {
    raw = fs().readFileSync(paths.issues, 'utf8')
  } catch {
    return empty
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.issues)) return empty
    return parsed
  } catch {
    return empty
  }
}

/** Write the aggregate atomically: temp file first, then rename. */
function writeIssues(paths, data) {
  const f = fs()
  data.updatedAt = new Date().toISOString()
  f.writeFileSync(paths.issues + '.tmp', `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  f.renameSync(paths.issues + '.tmp', paths.issues)
}

/**
 * Append one event to the journal and merge it into the aggregate.
 * @param {string} journalDir target directory (created on first write)
 * @param {object} event { category, severity, tool, agent, excerpt, sessionId, source, ts?, dedupeKey? }
 * @returns {{ issue: object, created: boolean, rotated: boolean, key: string }}
 */
export function recordEvent(journalDir, event) {
  const paths = ensureJournalDir(journalDir)
  const f = fs()

  const ts = typeof event.ts === 'string' && event.ts !== '' ? event.ts : new Date().toISOString()
  const excerpt = oneLine(event.excerpt)
  const tool = event.tool || null
  const key = event.dedupeKey || dedupeKey(event.category, tool, excerpt)
  const row = {
    ts,
    category: event.category,
    severity: event.severity || 'low',
    tool,
    agent: event.agent || null,
    excerpt,
    dedupeKey: key,
    sessionId: event.sessionId || null,
    source: event.source || 'auto',
  }

  const rotated = rotateIfNeeded(paths)
  f.appendFileSync(paths.journal, `${JSON.stringify(row)}\n`, 'utf8')

  const data = loadIssues(journalDir)
  let issue = data.issues.find((item) => item && item.key === key)
  let created = false
  if (issue) {
    issue.count = (Number(issue.count) || 0) + 1
    issue.lastSeen = ts
    issue.severity = maxSeverity(issue.severity, row.severity)
    if (tool && Array.isArray(issue.tools) && !issue.tools.includes(tool)) issue.tools.push(tool)
    if (row.agent) {
      if (!Array.isArray(issue.agents)) issue.agents = []
      if (!issue.agents.includes(row.agent)) issue.agents.push(row.agent)
    }
    if (row.sessionId && Array.isArray(issue.sessions) && !issue.sessions.includes(row.sessionId)) {
      issue.sessions.push(row.sessionId)
      if (issue.sessions.length > MAX_SESSIONS) issue.sessions = issue.sessions.slice(-MAX_SESSIONS)
    }
  } else {
    created = true
    issue = {
      key,
      category: row.category,
      severity: row.severity,
      count: 1,
      firstSeen: ts,
      lastSeen: ts,
      status: 'open',
      excerpt,
      tools: tool ? [tool] : [],
      sessions: row.sessionId ? [row.sessionId] : [],
      agents: row.agent ? [row.agent] : [],
      source: row.source,
    }
    data.issues.push(issue)
  }

  data.updatedAt = new Date().toISOString()
  writeIssues(paths, data)
  return { issue, created, rotated, key }
}

/**
 * Mark one issue resolved.
 *
 * Two callers, one file: the manual `observer_resolve` tool (a key prefix is
 * accepted, the caller asked for it) and the automatic quiet-run resolution in
 * report.js (an exact key, plus `reason`/`at`). Both are idempotent: resolving
 * an already resolved issue only refreshes its timestamps.
 *
 * @param {string} journalDir journal directory
 * @param {string} key issue key (exact, or a unique prefix for the manual tool)
 * @param {{ reason?: string, at?: string }} [options] automatic-resolution marker
 * @returns {{ ok: boolean, issue?: object, error?: string, changed?: boolean }}
 */
export function resolveIssue(journalDir, key, options = {}) {
  const wanted = typeof key === 'string' ? key.trim() : ''
  if (wanted === '') return { ok: false, error: 'key is required' }
  const data = loadIssues(journalDir)
  const issue = data.issues.find((item) => item && (item.key === wanted || item.key.startsWith(wanted)))
  if (!issue) return { ok: false, error: `issue not found: ${wanted}` }
  const at = typeof options.at === 'string' && options.at !== '' ? options.at : new Date().toISOString()
  const reason = typeof options.reason === 'string' && options.reason !== '' ? options.reason : null
  const already = issue.status === 'resolved'
  // Idempotent: a second call for the same key keeps the first resolution time
  // and only records the newer reason, so a replayed report cannot move history.
  if (already) {
    if (reason !== null) issue.resolvedReason = reason
    return { ok: true, issue, changed: false }
  }
  issue.status = 'resolved'
  issue.resolvedAt = at
  if (reason !== null) issue.resolvedReason = reason
  const paths = journalPaths(journalDir)
  writeIssues(paths, data)
  return { ok: true, issue, changed: true }
}

/**
 * Resolve one issue of the aggregate by its exact key — the automatic path used
 * by the report when a problem has been quiet long enough. Never throws: a
 * missing `issues.json` or an unknown key just means there is nothing to sync.
 *
 * @param {string} journalDir journal directory
 * @param {string} key exact `dedupeKey` of the issue
 * @param {{ reason?: string, at?: string }} [options]
 * @returns {{ ok: boolean, issue?: object, error?: string, changed?: boolean }}
 */
export function resolveIssueByKey(journalDir, key, options = {}) {
  const wanted = typeof key === 'string' ? key.trim() : ''
  if (wanted === '') return { ok: false, error: 'key is required' }
  let data
  try {
    data = loadIssues(journalDir)
  } catch {
    return { ok: false, error: `cannot read issues: ${wanted}` }
  }
  if (!Array.isArray(data.issues) || !data.issues.some((item) => item && item.key === wanted)) {
    return { ok: false, error: `issue not found: ${wanted}` }
  }
  try {
    return resolveIssue(journalDir, wanted, { ...options, exact: true })
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) }
  }
}

export { ISSUES_FILE, JOURNAL_FILE, JOURNAL_ROTATED, MAX_SESSIONS }
