/**
 * Observer: passively records failures and frictions into a local journal.
 *
 * The plugin does no work of its own: it only listens on harness events
 * (`tools/result`, `agent/error`, `agent/request-error`, `session/created`,
 * `agent/created`, `session/flush`) plus one waterfall (`tools/pre-execute`) and
 * appends classified entries to `<cwd>/dsh-observations`.
 *
 * The session cwd comes from the Session object, never from `exec.cwd`: the
 * `ToolExecution` contract has no `cwd` field, which is why an earlier version
 * never bound a journal directory at all. Order of resolution: the
 * `workingDirectory` service, then `exec.agent.session.header.cwd`, then the cwd
 * pinned by `session/created`.
 * Every handler is wrapped: a plugin failure must never break a session.
 */

import { classify, excerptOf, oneLine, readableExcerpt } from './classifier.js'
import { dedupeKey, journalPaths, loadIssues, normalizeForDedupe, recordEvent, resolveIssue } from './store.js'
import { buildOpenSummary, writeSessionReport } from './report.js'
import {
  FIX_COMMAND,
  REPEAT_THRESHOLD,
  STUCK_MINUTES,
  STUCK_TOOL_CALLS,
  buildNotice,
  deliverNotice,
  fixTaskText,
  highBatchKeys,
  highIssueKey,
  isNoiseIssue,
  loadNotifications,
  markNotified,
  pendingHighIssues,
  saveNotifications,
  shouldNotify,
} from './notify.js'
import { DEFAULT_TARGET_TITLE, createTargetResolver, findTargetSession, normalizeWorkspace } from './target.js'

export const name = 'observer'

// Re-exported so tests and other plugins can use the pure choice without a
// second import path.
export { DEFAULT_TARGET_TITLE, findTargetSession }

// `workingDirectory` is optional at runtime: when the service is missing the
// plugin falls back to `session.header.cwd` instead of failing to load.
export const inject = ['tools', 'workingDirectory']

/* ------------------------------------------------------------------ helpers */

function builtin(id) {
  const proc = globalThis.process
  if (proc && typeof proc.getBuiltinModule === 'function') return proc.getBuiltinModule(id)
  throw new Error(`cannot load node builtin '${id}' (process.getBuiltinModule unavailable)`)
}

/** Quiet diagnostics: stderr only, never a throw. */
function warn(scope, error) {
  try {
    const message = error && error.message ? error.message : String(error)
    if (globalThis.process && globalThis.process.stderr && typeof globalThis.process.stderr.write === 'function') {
      globalThis.process.stderr.write(`[dsh-observer] ${scope}: ${message}\n`)
    }
  } catch {
    // Diagnostics are best-effort.
  }
}

/** Run one handler body without letting anything escape into the harness. */
function guard(scope, fn) {
  try {
    const result = fn()
    if (result && typeof result.then === 'function') return result.catch((error) => warn(scope, error))
    return result
  } catch (error) {
    warn(scope, error)
  }
}

/** Journal folder name inside the session workspace. */
const JOURNAL_FOLDER = 'dsh-observations'
/** Journal directory pinned once per process; null until a session cwd is known. */
let pinnedJournalDir = null
/** Session workspace pinned from `session/created`; null until a session appears. */
let pinnedCwd = null
/** True once the "no workspace available" warning has been printed. */
let warnedNoWorkspace = false
/** Events captured before the journal directory was pinned (oldest first). */
const pendingEvents = []
/** Buffer cap: beyond this the oldest events are dropped. */
export const MAX_PENDING_EVENTS = 200

/** Forget the pinned directory and the buffer (used by tests and hot reloads). */
export function resetJournalState() {
  pinnedJournalDir = null
  pinnedCwd = null
  warnedNoWorkspace = false
  pendingEvents.length = 0
}

/** Current pinned journal directory, or null. */
export function pinnedDir() {
  return pinnedJournalDir
}

/** Session workspace pinned by `session/created`, or null. */
export function pinnedWorkspace() {
  return pinnedCwd
}

/** Events waiting for a pinned directory (a copy, oldest first). */
export function pendingSnapshot() {
  return pendingEvents.slice()
}

/** Print the "nowhere to write" warning once per process. */
function warnNoWorkspace(reason) {
  if (warnedNoWorkspace) return
  warnedNoWorkspace = true
  try {
    const stderr = globalThis.process && globalThis.process.stderr
    if (stderr && typeof stderr.write === 'function') {
      stderr.write(`[dsh-observer] журнал отключён: ${reason}\n`)
    }
  } catch {
    // Diagnostics are best-effort.
  }
}

/** DSH home: $DSH_HOME, else %USERPROFILE%\.dsh. */
function dshHome() {
  const path = builtin('path')
  const env = (globalThis.process && globalThis.process.env) || {}
  if (typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '') return path.resolve(env.DSH_HOME)
  const home = env.USERPROFILE || env.HOME
  if (typeof home === 'string' && home !== '') return path.join(home, '.dsh')
  return null
}

/** True when a directory lives under `<DSH_HOME>\profiles`. */
export function isProfileDir(dir) {
  try {
    const path = builtin('path')
    const home = dshHome()
    if (home === null || typeof dir !== 'string' || dir === '') return false
    const profiles = path.resolve(home, 'profiles').toLowerCase()
    const target = path.resolve(dir).toLowerCase()
    return target === profiles || target.startsWith(`${profiles}${path.sep}`)
  } catch {
    return false
  }
}

/** Workspace hint from the environment, when the harness exports one. */
function workspaceFromEnv() {
  const path = builtin('path')
  const env = (globalThis.process && globalThis.process.env) || {}
  for (const name of ['DSH_SESSION_WORKSPACE', 'DSH_WORKSPACE']) {
    const value = env[name]
    if (typeof value === 'string' && value !== '') return path.resolve(value)
  }
  return null
}

/**
 * Remember a session workspace. The first acceptable cwd wins and stays pinned
 * for the process; a cwd inside the DSH profile tree is rejected.
 *
 * @returns {string | null} the pinned workspace, or null when `cwd` is unusable
 */
export function rememberWorkspace(cwd) {
  const path = builtin('path')
  if (typeof cwd !== 'string' || cwd.trim() === '') return pinnedCwd
  let resolved
  try {
    resolved = path.resolve(cwd)
  } catch {
    return pinnedCwd
  }
  if (isProfileDir(resolved)) {
    // A cwd inside the DSH profile tree must never host the journal; the
    // environment hint is the only acceptable replacement.
    const base = workspaceFromEnv()
    if (base === null) {
      warnNoWorkspace(`cwd ${resolved} находится в профиле DSH, а рабочая область неизвестна`)
      return pinnedCwd
    }
    if (pinnedJournalDir === null) {
      pinnedCwd = base
      pinnedJournalDir = path.join(base, JOURNAL_FOLDER)
    }
    return pinnedCwd
  }
  if (pinnedJournalDir === null) {
    pinnedCwd = resolved
    pinnedJournalDir = path.join(resolved, JOURNAL_FOLDER)
  }
  return pinnedCwd
}

/**
 * Journal directory for one event, pinned once per process.
 *
 * Order: `config.journalDir` always wins; an explicit cwd (from the Session)
 * pins `<cwd>/dsh-observations`; otherwise the directory pinned earlier.
 * A cwd inside the DSH profile tree is rejected and replaced by a workspace
 * from the environment. Returns null when no workspace is known, so callers
 * buffer the event instead of writing into the profile directory.
 */
export function resolveJournalDir(exec, config = {}) {
  const path = builtin('path')
  if (config && typeof config.journalDir === 'string' && config.journalDir.trim() !== '') {
    pinnedJournalDir = path.resolve(config.journalDir)
    return pinnedJournalDir
  }
  if (pinnedJournalDir !== null) return pinnedJournalDir

  const cwd = exec && typeof exec.cwd === 'string' && exec.cwd.trim() !== '' ? path.resolve(exec.cwd) : null
  if (cwd === null) return null

  let base = cwd
  if (isProfileDir(cwd)) {
    base = workspaceFromEnv()
    if (base === null) {
      warnNoWorkspace(`cwd ${cwd} находится в профиле DSH, а рабочая область неизвестна`)
      return null
    }
  }
  pinnedCwd = base
  pinnedJournalDir = path.join(base, JOURNAL_FOLDER)
  return pinnedJournalDir
}

/**
 * Synchronous cwd chain: `exec.agent.session.header.cwd` and friends. Every
 * link may be missing, so each step is checked separately.
 */
export function cwdFromAgent(agent) {
  const path = builtin('path')
  const candidates = [
    () => agent.session.header.cwd,
    () => agent.session.cwd,
    () => agent.cwd,
    () => agent.session.header.workingDirectory,
  ]
  for (const read of candidates) {
    try {
      const value = read()
      if (typeof value === 'string' && value.trim() !== '') return path.resolve(value)
    } catch {
      // Missing link: try the next one.
    }
  }
  return null
}

/** Session id from a Session object (`session.id`, mirrored by the header). */
export function sessionIdOfSession(session) {
  if (!session || typeof session !== 'object') return null
  for (const value of [session.id, session.header && session.header.id, session.sessionId]) {
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

/**
 * cwd for one event: the `workingDirectory` service first (canonical), then the
 * synchronous session chain, then whatever `session/created` pinned.
 * Never throws and never falls back to `process.cwd()`.
 */
export async function cwdForExec(ctx, exec) {
  const agent = exec && typeof exec === 'object' ? exec.agent : null
  const service = ctx && typeof ctx === 'object' ? ctx.workingDirectory : null
  if (agent && service && typeof service.ensure === 'function') {
    try {
      const ensured = await service.ensure(agent, exec && exec.signal)
      if (typeof ensured === 'string' && ensured.trim() !== '') return ensured
    } catch (error) {
      warn('working-directory', error)
    }
  }
  const fromAgent = cwdFromAgent(agent)
  if (fromAgent !== null) return fromAgent
  return pinnedCwd
}

/** Extract an agent name from whatever shape the harness hands over. */

/* -------------------------------------------------------- notice target */

/** The `agents` service of a ctx, or null. */
function agentServiceOf(ctx) {
  try {
    const service = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : ctx && ctx.agents
    return service && typeof service.get === 'function' ? service : null
  } catch {
    return null
  }
}

/** The `sessionQuery` service of a ctx, or null. */
function sessionQueryOf(ctx) {
  try {
    const service = ctx && typeof ctx.get === 'function' ? ctx.get('sessionQuery') : ctx && ctx.sessionQuery
    return service && typeof service === 'object' ? service : null
  } catch {
    return null
  }
}

/**
 * Sessions that could be the notice target, for `createTargetResolver`.
 *
 * The workspace filter narrows the corpus first (`filterSessions` with a `cwd`
 * clause); the title is then matched in JS, because DSH keeps the latest title
 * as a `session/title` log event, not in the header.
 *
 * Title sources, in order of preference:
 *   1. `sessionQuery.readTitle(id)` (or `readTitleSnapshot(id)`) — the official
 *      log-backed read, the ONLY source that also works for a session which is
 *      not loaded into memory (closed, archived, or a previous DSH process);
 *   2. `sessionTitle.get(liveSession)` — cheap, but live sessions only;
 *   3. `header.title` — whatever the header happens to carry.
 *
 * A log read is expensive, so it is bounded: at most `TARGET_TITLE_READS`
 * sessions, and only those already matching the wanted workspace. The corpus is
 * newest-first, so the bound covers the freshest candidates first — and a
 * duplicate title resolves to the newest session anyway.
 */

/** Cap on log-backed title reads per lookup. */
export const TARGET_TITLE_READS = 20

/** Title text out of a snapshot: a string, or an object carrying `title`/`text`. */
function titleFromSnapshot(snapshot) {
  if (typeof snapshot === 'string') return snapshot.trim()
  if (!snapshot || typeof snapshot !== 'object') return ''
  for (const holder of [snapshot.title, snapshot]) {
    if (typeof holder === 'string' && holder.trim() !== '') return holder.trim()
    if (!holder || typeof holder !== 'object') continue
    for (const field of ['title', 'text']) {
      const value = holder[field]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
  }
  return ''
}

/**
 * Log-backed title of one session, or ''. Each read is isolated: one unreadable
 * session loses only its own title, never the whole list.
 */
async function titleFromLog(query, id) {
  if (typeof query.readTitle === 'function') {
    try {
      const found = titleFromSnapshot(await query.readTitle(id))
      if (found !== '') return found
    } catch {
      // Fall through to the snapshot read below.
    }
  }
  if (typeof query.readTitleSnapshot === 'function') {
    try {
      return titleFromSnapshot(await query.readTitleSnapshot(id))
    } catch {
      return ''
    }
  }
  return ''
}

/** Title of one session from the live `sessionTitle` service, or ''. */
function titleFromService(titles, sessions, id) {
  if (!titles || typeof titles.get !== 'function' || !sessions || typeof sessions.get !== 'function') return ''
  try {
    const live = sessions.get(id)
    return live ? titleFromSnapshot(titles.get(live)) : ''
  } catch {
    return ''
  }
}

async function listTargetCandidates(ctx, { title, workspace }) {
  const query = sessionQueryOf(ctx)
  if (query === null) return null
  let records = null
  if (typeof query.filterSessions === 'function') {
    const filters = workspace ? [{ kind: 'cwd', values: [workspace] }] : []
    records = await query.filterSessions(filters)
  } else if (typeof query.listSessions === 'function') {
    records = await query.listSessions()
  }
  if (!Array.isArray(records)) return null
  const titles = ctx && typeof ctx.get === 'function' ? ctx.get('sessionTitle') : ctx && ctx.sessionTitle
  const sessions = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : ctx && ctx.sessions
  const wantedWorkspace = normalizeWorkspace(workspace)
  const withTitles = []
  let reads = 0
  for (const record of records) {
    const header = record && record.header ? record.header : record
    const id = header && typeof header.id === 'string' ? header.id : ''
    const inWorkspace = wantedWorkspace === '' || normalizeWorkspace(header && header.cwd) === wantedWorkspace
    // Source 1 (the log) is spent only on in-workspace sessions, within the cap.
    const mayRead = inWorkspace && id !== '' && reads < TARGET_TITLE_READS
    let found = mayRead ? await titleFromLog(query, id) : ''
    if (mayRead) reads += 1
    // Sources 2 and 3: the live service, then the header itself.
    if (found === '') found = titleFromService(titles, sessions, id)
    if (found === '') found = header && typeof header.title === 'string' ? header.title.trim() : ''
    withTitles.push({ header: { ...header, title: found }, record })
  }
  // Sorting by creation time is `findTargetSession`'s job; the query already
  // returns newest-first, which is the tie-breaker.
  return withTitles.filter((entry) => entry.header.title !== '')
}

/** Flatten a tool result into text: strings, text blocks, structured fields. */
export function resultText(result) {
  if (result == null) return ''
  if (typeof result === 'string') return result
  if (Array.isArray(result)) return result.map((part) => resultText(part)).join('\n')
  if (typeof result !== 'object') return String(result)
  const parts = []
  if (Array.isArray(result.content)) parts.push(result.content.map((part) => resultText(part)).join('\n'))
  for (const field of ['text', 'error', 'reason', 'message', 'stderr', 'stdout']) {
    if (typeof result[field] === 'string' && result[field] !== '') parts.push(result[field])
  }
  return parts.join('\n')
}

/**
 * Exit status of an exec result, when the harness reports one: `exitCode` on
 * the result itself or in a nested `meta`/`data`. Null when unknown, so the
 * classifier falls back to the exit marker in the text.
 */
export function exitCodeOf(result) {
  if (result == null || typeof result !== 'object') return null
  for (const holder of [result, result.meta, result.data]) {
    if (!holder || typeof holder !== 'object') continue
    for (const field of ['exitCode', 'exit_code', 'code']) {
      const value = holder[field]
      if (typeof value === 'number' && Number.isFinite(value)) return value
    }
  }
  return null
}

/** Extract a session id from whatever shape the harness hands over. */
function sessionIdOf(exec, agent) {
  const candidates = [exec?.sessionId, exec?.session?.id, agent?.sessionId, agent?.session?.id]
  for (const value of candidates) if (typeof value === 'string' && value !== '') return value
  return null
}

/** Extract an agent name from whatever shape the harness hands over. */
function agentNameOf(agent) {
  if (!agent) return null
  for (const value of [agent.name, agent.id, agent.label, agent.agentId]) {
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

/** Message used when no session workspace is known yet. */
const NO_WORKSPACE_TEXT =
  'рабочая область сессии ещё не известна, журнал не привязан к каталогу. ' +
  'Повторите вызов после первого инструментального шага в рабочей области.'

/** Text for `observer_report` when there is not even a directory to look at. */
const NO_JOURNAL_TEXT =
  'Журнала пока нет: рабочая область ещё не известна (ни одна сессия не сообщила cwd), ' +
  'поэтому каталог dsh-observations не создан. Наблюдения появятся после первого сбоя в рабочей области.'

/**
 * Journal directory for a tool call: the pinned directory, else the cwd the
 * current session reports. Tools call this instead of `dirFor`, so a session
 * that already reported its cwd never sees "рабочая область неизвестна".
 */
async function journalDirForCall(ctx, exec, config) {
  // An explicit journalDir always wins and needs no session cwd.
  if (config && typeof config.journalDir === 'string' && config.journalDir.trim() !== '') {
    return resolveJournalDir({}, config)
  }
  if (pinnedJournalDir !== null) return pinnedJournalDir
  const cwd = await cwdForExec(ctx, exec)
  if (cwd === null) return null
  rememberWorkspace(cwd)
  return pinnedJournalDir
}

/**
 * Markdown digest of the aggregate: header counters, the OPEN issues sorted by
 * severity and then by count (excerpt + recommendation for each), one line for
 * the issues filtered as noise, and the call to action. Noise is only marked
 * here — it is never removed from the journal or from REPORT.md.
 */
function buildReport(journalDir, { days, limit }) {
  const paths = journalPaths(journalDir)
  let data
  try {
    const fs = builtin('fs')
    if (!fs.existsSync(paths.issues)) {
      return `Журнала пока нет: ${paths.issues} не существует. Наблюдения появятся после первого сбоя или вызова observer_log.`
    }
    data = loadIssues(journalDir)
  } catch (error) {
    return `Не удалось прочитать журнал ${paths.issues}: ${error && error.message ? error.message : String(error)}`
  }

  const issues = Array.isArray(data.issues) ? data.issues : []
  const cutoff = days > 0 ? Date.now() - days * 86400000 : 0
  const inWindow = cutoff > 0
    ? issues.filter((issue) => Date.parse(issue.lastSeen || issue.firstSeen || '') >= cutoff)
    : issues
  return buildOpenSummary({ issues: inWindow, limit, journalDir, path: paths.issues })
}

/* ---------------------------------------------------------------- schemas */

const renderText = (args, value) => [
  { type: 'text', text: String(value && value.text != null ? value.text : '') },
]

function outputSchema(properties) {
  return {
    schema: {
      type: 'object',
      properties: Object.assign({}, properties, {
        text: { type: 'string' },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      }),
      required: ['text'],
      additionalProperties: false,
    },
    render: renderText,
  }
}

function fail(message) {
  const text = String(message || 'unknown error')
  return { text: `ERROR: ${text}`, error: text }
}

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/* ------------------------------------------------------------- stuck tracking */

/** Root session id (the one the user watches); null until a session appears. */
let rootSessionId = null

/** Forget the remembered root session (tests and hot reloads). */
export function resetNotifyState() {
  rootSessionId = null
}

/** Remember the root session id; a child session never replaces it. */
export function rememberRootSession(sessionId, parentSession) {
  const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null
  if (id === null) return rootSessionId
  const parent = typeof parentSession === 'string' && parentSession !== '' ? parentSession : null
  if (parent === null) rootSessionId = id
  else if (rootSessionId === null) rootSessionId = id
  return rootSessionId
}

/** Current root session id, or null. */
export function rootSession() {
  return rootSessionId
}

/**
 * Per-session accounting for the stuck detector: first and last tool call, the
 * call and error counters, and the current run of identical failing calls.
 */
export function createStuckTracker() {
  const sessions = new Map()
  return {
    /** Record one tool result; returns the reasons that fired, if any. */
    record({ sessionId, tool, args, isError, now }) {
      if (typeof sessionId !== 'string' || sessionId === '') return []
      const stamp = Number.isFinite(now) ? now : Date.now()
      let state = sessions.get(sessionId)
      if (!state) {
        state = { first: stamp, last: stamp, calls: 0, errors: 0, lastSignature: null, repeats: 0 }
        sessions.set(sessionId, state)
      }
      state.last = stamp
      state.calls += 1
      if (isError) state.errors += 1
      const signature = `${tool || '-'}|${normalizeForDedupe(typeof args === 'string' ? args : JSON.stringify(args ?? ''))}`
      if (isError && signature === state.lastSignature) state.repeats += 1
      else state.repeats = isError ? 1 : 0
      state.lastSignature = signature
      return state
    },
    /** Snapshot of one session, or null. */
    get(sessionId) {
      return sessions.get(sessionId) || null
    },
    /** Forget one session (called on `session/flush`). */
    forget(sessionId) {
      sessions.delete(sessionId)
    },
    /** Number of tracked sessions. */
    size() {
      return sessions.size
    },
  }
}

/**
 * Reasons a session looks stuck. Pure: no I/O, no clock of its own.
 *
 * @returns {Array<{ reason: string, calls: number, errors: number, minutes: number, tool?: string, repeats?: number }>}
 */
export function stuckReasons(state, { tool = null, now = Date.now(), stuckToolCalls = STUCK_TOOL_CALLS, stuckMinutes = STUCK_MINUTES, repeatThreshold = REPEAT_THRESHOLD } = {}) {
  if (!state || typeof state !== 'object') return []
  const reasons = []
  const base = { calls: Number(state.calls) || 0, errors: Number(state.errors) || 0 }
  if (base.calls > stuckToolCalls) reasons.push({ reason: 'too-many-calls', ...base, minutes: 0 })
  const minutes = Math.floor(((Number.isFinite(now) ? now : Date.now()) - (Number(state.first) || 0)) / 60000)
  if (minutes > stuckMinutes) reasons.push({ reason: 'too-long', ...base, minutes })
  if ((Number(state.repeats) || 0) >= repeatThreshold) {
    reasons.push({ reason: 'retry-loop', ...base, minutes, tool, repeats: Number(state.repeats) || 0 })
  }
  return reasons
}

/* ------------------------------------------------------------------- apply */

export function apply(ctx, config = {}) {
  const settings = config && typeof config === 'object' ? config : {}
  const sessionIdByAgent = new WeakMap()
  const stuck = createStuckTracker()
  const notifyOn = settings.notify !== false
  const rootOnly = settings.notifyRootOnly !== false
  const stuckToolCalls = clampInt(settings.stuckToolCalls, STUCK_TOOL_CALLS, 1, 100000)
  const stuckMinutes = clampInt(settings.stuckMinutes, STUCK_MINUTES, 1, 100000)
  const repeatThreshold = clampInt(settings.repeatThreshold, REPEAT_THRESHOLD, 2, 1000)
  /** Keys of the high problems seen during the current pass (reported at its end). */
  let highSeen = []

  /**
   * Where notices go: the dedicated session titled `targetSessionTitle` inside
   * `targetSessionWorkspace` when it exists, the root session otherwise.
   * `targetSessionTitle: ''` turns the lookup off entirely.
   */
  const targetTitle = settings.targetSessionTitle === undefined
    ? DEFAULT_TARGET_TITLE
    : oneLine(settings.targetSessionTitle)
  const targetWorkspace = typeof settings.targetSessionWorkspace === 'string' && settings.targetSessionWorkspace.trim() !== ''
    ? settings.targetSessionWorkspace.trim()
    : null
  const target = targetTitle === ''
    ? null
    : createTargetResolver({
      title: targetTitle,
      workspace: targetWorkspace,
      lookup: (query) => listTargetCandidates(ctx, query),
      isLive: (id) => {
        const service = agentServiceOf(ctx)
        // No `agents` service at all: nothing to check, the id stands.
        return service === null ? true : Boolean(service.get(id))
      },
      warn: (reason) => warn('target', new Error(reason)),
    })
  /** True once the "no target session, falling back" reason has been printed. */
  let warnedFallback = false

  /**
   * Session id a notice is delivered to: the dedicated session when it is
   * found and live, else the root session. A missing target is announced on
   * stderr ONCE — a lost report is worse than a noisy log line.
   */
  const targetFor = async () => {
    if (target !== null) {
      try {
        const id = await target.resolve()
        if (id) return id
      } catch (error) {
        warn('target', error)
      }
      if (!warnedFallback) {
        warnedFallback = true
        warn('target', new Error(
          `сессия «${targetTitle}» недоступна — доклады доставляются в корневую сессию${rootSessionId ? '' : ' (её тоже нет)'}`,
        ))
      }
    }
    return rootSessionId
  }

  /**
   * Announce one notice into the target session chat (the dedicated one when it
   * is found, else the root session), at most once per key.
   * Never throws: delivery failures only reach stderr.
   */
  const notify = async (journalDir, event) => {
    if (!notifyOn) return false
    try {
      const notice = buildNotice(event)
      const session = rootOnly ? await targetFor() : (event.sessionId || await targetFor())
      if (!session) {
        warn('notify', new Error(`корневая сессия неизвестна, уведомление ${notice.key} не отправлено`))
        return false
      }
      const registry = journalDir ? loadNotifications(journalDir) : { version: 1, sent: {} }
      if (!shouldNotify(notice.key, registry)) return false
      const delivered = await deliverNotice(ctx, session, { text: notice.text, summary: notice.summary })
      if (!delivered) return false
      if (journalDir) {
        try {
          saveNotifications(journalDir, markNotified(registry, notice.key))
        } catch (error) {
          warn('notify-registry', error)
        }
      }
      return true
    } catch (error) {
      warn('notify', error)
      return false
    }
  }

  /**
   * Report NEW high problems as a SINGLE summary message for the whole pass.
   *
   * A pass is the stretch of tool calls between two `agent/turn-stopping`
   * boundaries, so the problems are collected while the pass runs and announced
   * once at its end: N findings never become N messages. "New" is decided
   * against `notifications.json` by category plus the normalized excerpt, and
   * the batch carries its own key, so neither a repeat example nor a second
   * flush of the same pass can announce anything twice.
   *
   * Noise issues (see `isNoiseIssue`) are skipped here and only here: they stay
   * in the journal and in REPORT.md. Never throws.
   */
  const reportHigh = async (journalDir) => {
    if (!notifyOn) return false
    try {
      if (!journalDir) return false
      const registry = loadNotifications(journalDir)
      // The journal is the source of truth; the per-pass list only narrows the
      // window, so a flush that finds nothing new stays silent.
      const collected = highSeen
      highSeen = []
      if (collected.length === 0) return false
      const wanted = new Set(collected)
      const fresh = pendingHighIssues(loadIssues(journalDir).issues, registry)
        .filter((issue) => wanted.has(highIssueKey(issue)))
      if (fresh.length === 0) return false
      const session = await targetFor()
      if (!session) {
        warn('notify', new Error('корневая сессия неизвестна, сводка по high-проблемам не отправлена'))
        return false
      }
      const notice = buildNotice({ type: 'high', issues: fresh })
      if (!shouldNotify(notice.key, registry)) return false
      const delivered = await deliverNotice(ctx, session, { text: notice.text, summary: notice.summary })
      if (!delivered) return false
      // Every issue of the batch is marked, so a later pass reports only what
      // really appeared afterwards.
      let updated = registry
      for (const key of highBatchKeys(fresh)) updated = markNotified(updated, key)
      try {
        saveNotifications(journalDir, updated)
      } catch (error) {
        warn('notify-registry', error)
      }
      return true
    } catch (error) {
      warn('notify', error)
      return false
    }
  }

  const dirFor = (exec) => {
    try {
      return resolveJournalDir(exec, settings)
    } catch (error) {
      warn('resolve-journal-dir', error)
      return pinnedJournalDir
    }
  }

  /**
   * Journal directory for one event: cwd from the agent/session (or the
   * `workingDirectory` service), pinned, and only then used. Returns the pinned
   * directory, or null so the caller buffers the event.
   */
  const dirForEvent = async (exec) => {
    try {
      const cwd = await cwdForExec(ctx, exec)
      if (cwd !== null) rememberWorkspace(cwd)
    } catch (error) {
      warn('resolve-cwd', error)
    }
    return dirFor({})
  }

  /** Append every buffered event once a directory exists. */
  const flushPending = (journalDir) => {
    while (pendingEvents.length > 0) {
      const event = pendingEvents.shift()
      try {
        recordEvent(journalDir, event)
      } catch (error) {
        warn('record-buffered', error)
      }
    }
  }

  /**
   * Write one event, or buffer it (bounded, oldest dropped) when the journal
   * directory is not pinned yet. Never throws.
   */
  const write = (journalDir, event) => {
    try {
      if (!journalDir) {
        pendingEvents.push(event)
        if (pendingEvents.length > MAX_PENDING_EVENTS) pendingEvents.splice(0, pendingEvents.length - MAX_PENDING_EVENTS)
        return
      }
      if (pendingEvents.length > 0) flushPending(journalDir)
      recordEvent(journalDir, event)
    } catch (error) {
      warn('record', error)
    }
  }

  /* ---- cwd tracking: waterfall, always continues ---- */
  if (ctx && typeof ctx.on === 'function') {
    ctx.on('tools/pre-execute', (exec, next) => {
      // `exec` has no `cwd` field; the workspace comes from the Session object.
      guard('pre-execute', () => cwdForExec(ctx, exec).then((cwd) => {
        if (cwd !== null) rememberWorkspace(cwd)
      }))
      try {
        return next()
      } catch (error) {
        warn('pre-execute', error)
        throw error
      }
    })

    /* ---- tool results ---- */
    ctx.on('tools/result', (exec, result) => guard('tools/result', async () => {
      const toolName = exec && typeof exec.name === 'string' ? exec.name : null
      const isError = Boolean(result && result.isError === true)
      const text = resultText(result)
      const agent = exec && exec.agent ? exec.agent : null
      const sessionId = sessionIdOf(exec, agent) || (agent ? sessionIdByAgent.get(agent) || null : null)
      const journalDir = await dirForEvent(exec)
      // The exit status is the one signal that separates a command that FAILED
      // from a command that merely PRINTED a word like "FAIL" or "denied".
      const verdict = classify({ toolName, text, isError, exitCode: exitCodeOf(result) })
      if (verdict !== null) {
        // One readable line, not a dump: the journal and the report are read by
        // a human (and by the agent that has to fix the cause).
        const excerpt = readableExcerpt(text)
        // Noise stays in the journal but is never announced (see isNoiseIssue).
        const noise = isNoiseIssue({ category: verdict.category, severity: verdict.severity, excerpt })
        // "Never seen before" is decided BEFORE the event is written, so the
        // notice fires on the very first sighting of a category.
        const known = journalDir
          ? loadIssues(journalDir).issues.some((issue) => issue && issue.category === verdict.category)
          : true
        write(journalDir, {
          category: verdict.category,
          severity: verdict.severity,
          tool: toolName,
          agent: agentNameOf(agent),
          excerpt,
          sessionId,
          source: 'auto',
        })
        // A category never seen in the journal before is worth one chat notice
        // — unless what was seen is noise.
        if (!known && !noise) {
          await notify(journalDir, {
            type: 'issue',
            category: verdict.category,
            severity: verdict.severity,
            tool: toolName,
            excerpt,
          })
        }
        // One summary report for every new high problem of this pass.
        if (verdict.severity === 'high' && !noise) {
          const key = highIssueKey({ category: verdict.category, excerpt })
          if (!highSeen.includes(key)) highSeen.push(key)
        }
      }
      // Stuck accounting counts every call, failing or not.
      const args = exec && exec.arguments != null ? exec.arguments : exec && exec.args
      const state = stuck.record({ sessionId, tool: toolName, args, isError, now: Date.now() })
      for (const reason of stuckReasons(state, { tool: toolName, now: Date.now(), stuckToolCalls, stuckMinutes, repeatThreshold })) {
        await notify(journalDir, { type: 'stuck', sessionId, ...reason })
      }
    }))

    /* ---- agent errors ---- */
    ctx.on('agent/error', (payload) => guard('agent/error', async () => {
      const agent = payload && payload.agent ? payload.agent : null
      const error = payload && payload.error ? payload.error : null
      const text = error && error.message ? `${error.code ? `${error.code}: ` : ''}${error.message}` : resultText(error)
      const sessionId = sessionIdOfSession(agent) || sessionIdOf(null, agent) || (agent ? sessionIdByAgent.get(agent) || null : null)
      write(await dirForEvent({ agent }), {
        category: 'agent_error',
        severity: 'high',
        tool: null,
        agent: agentNameOf(agent),
        excerpt: excerptOf(text || 'agent error without message'),
        sessionId,
        source: 'auto',
      })
    }))

    ctx.on('agent/request-error', (payload, next) => {
      guard('agent/request-error', async () => {
        const agent = payload && payload.agent ? payload.agent : null
        const failure = payload && payload.failure ? payload.failure : null
        const text = failure && failure.message
          ? `${failure.code ? `${failure.code}: ` : ''}${failure.message}`
          : resultText(failure) || resultText(payload)
        const sessionId = sessionIdOfSession(agent) || sessionIdOf(null, agent) || (agent ? sessionIdByAgent.get(agent) || null : null)
        write(await dirForEvent({ agent }), {
          category: 'agent_error',
          severity: 'medium',
          tool: null,
          agent: agentNameOf(agent),
          excerpt: excerptOf(text || 'agent request failed without message'),
          sessionId,
          source: 'auto',
        })
      })
      return next()
    })

    ctx.on('session/created', (payload) => guard('session/created', () => {
      const session = payload && payload.session ? payload.session : payload
      const agent = payload && payload.agent ? payload.agent : null
      const id = sessionIdOfSession(session) || sessionIdOf(session, agent)
      // The user watches the root session; every notice goes there.
      const parent = session && session.header ? session.header.parentSession : null
      rememberRootSession(id, parent)
      if (agent && id) {
        try {
          sessionIdByAgent.set(agent, id)
        } catch {
          // WeakMap keys must be objects; ignore anything else.
        }
      }
      // The Session object carries the absolute workspace: pin it here.
      const cwd = session && session.header ? session.header.cwd : null
      if (typeof cwd === 'string' && cwd.trim() !== '') {
        rememberWorkspace(cwd)
        if (pendingEvents.length > 0 && pinnedJournalDir !== null) flushPending(pinnedJournalDir)
      }
    }))

    ctx.on('agent/created', (payload) => guard('agent/created', () => {
      const agent = payload && payload.agent ? payload.agent : payload
      const id = sessionIdOfSession(agent) || sessionIdOf(null, agent)
      if (agent && id) {
        try {
          sessionIdByAgent.set(agent, id)
        } catch {
          // Ignore non-object agents.
        }
      }
    }))

    /* ---- end of a pass: one summary report for its new high problems ---- */
    ctx.on('agent/turn-stopping', () => guard('turn-stopping', async () => {
      // Awaited by the harness right before a turn closes: the single point
      // where "several findings of one pass" become one chat message.
      await reportHigh(pinnedJournalDir)
    }))

    /* ---- end of session: build the cumulative report (awaited hook) ---- */
    ctx.on('session/flush', async (payload) => {
      try {
        const session = payload && payload.session ? payload.session : payload
        const sessionId = sessionIdOfSession(session)
        // Stuck accounting is per session: forgetting it here stops the leak.
        if (sessionId) stuck.forget(sessionId)
        const cwd = session && session.header && typeof session.header.cwd === 'string' ? session.header.cwd : pinnedCwd
        if (cwd) rememberWorkspace(cwd)
        const journalDir = dirFor({})
        if (!journalDir) return
        if (pendingEvents.length > 0) flushPending(journalDir)
        writeSessionReport(journalDir, { sessionId, cwd: cwd || null })
      } catch (error) {
        // The harness awaits this hook: a throw would break shutdown.
        warn('session/flush', error)
      }
    })
  }

  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') return

  /* ---- observer_report ---- */
  ctx.tools.register({
    name: 'observer_report',
    description:
      'Digest of the local failure journal: total/open/resolved counters, the OPEN issues by severity then count (excerpt + recommendation each), the count of issues hidden as noise, and the "Почини" hint.',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: 'Only issues seen in the last N days (default 7, 0 = all).' },
        limit: { type: 'integer', description: 'How many open issues to list (default 10, max 50).' },
      },
    },
    output: outputSchema({
      total: { type: 'integer' },
      open: { type: 'integer' },
      journalDir: { type: 'string' },
    }),
    async execute(args, exec) {
      try {
        const days = clampInt(args && args.days, 7, 0, 3650)
        const limit = clampInt(args && args.limit, 10, 1, 50)
        const journalDir = await journalDirForCall(ctx, exec, settings)
        // No directory at all is a plain answer, not an error: there is nothing
        // to read yet. The caller keeps the tool result clean.
        if (!journalDir) return { text: NO_JOURNAL_TEXT }
        const text = buildReport(journalDir, { days, limit })
        return { text, journalDir }
      } catch (error) {
        return fail(error && error.message ? error.message : String(error))
      }
    },
  })

  /* ---- observer_log ---- */
  ctx.tools.register({
    name: 'observer_log',
    description:
      'Record a problem the agent noticed itself (e.g. a coder failed twice) into the journal with source "agent_reported".',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Short category, e.g. subagent_stall or quality.' },
        summary: { type: 'string', description: 'One-line description of what went wrong.' },
        severity: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Severity (default medium).' },
      },
      required: ['category', 'summary'],
    },
    output: outputSchema({
      key: { type: 'string' },
      created: { type: 'boolean' },
      count: { type: 'integer' },
    }),
    async execute(args, exec) {
      try {
        const category = oneLine(args && args.category)
        const summary = oneLine(args && args.summary)
        if (category === '' || summary === '') return fail('category and summary are required')
        const severity = ['low', 'medium', 'high'].includes(args && args.severity) ? args.severity : 'medium'
        const journalDir = await journalDirForCall(ctx, exec, settings)
        if (!journalDir) {
          return {
            text: `Событие не записано: ${NO_WORKSPACE_TEXT} Оно потеряется, как только закончится сессия.`,
            created: false,
          }
        }
        const excerpt = excerptOf(summary)
        const outcome = recordEvent(journalDir, {
          category,
          severity,
          tool: null,
          agent: null,
          excerpt,
          sessionId: sessionIdOfSession(exec && exec.agent) || sessionIdOf(exec, exec && exec.agent),
          source: 'agent_reported',
          dedupeKey: dedupeKey(category, null, excerpt),
        })
        const text = `Записано: ${category} (${severity}), count=${outcome.issue.count}, ключ ${outcome.key}.`
        return { text, key: outcome.key, created: outcome.created, count: outcome.issue.count }
      } catch (error) {
        return fail(error && error.message ? error.message : String(error))
      }
    },
  })

  /* ---- observer_resolve ---- */
  ctx.tools.register({
    name: 'observer_resolve',
    description:
      'Mark one journal issue resolved by its dedupeKey (a unique prefix is enough). '
      + 'Передай reason с описанием фикса, если проблему решил: он сохранится в resolvedReason и в следующей сессии будет виден.',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'dedupeKey of the issue (or a unique prefix).' },
        reason: {
          type: 'string',
          description: 'Что именно исправлено (пишется в resolvedReason записи issues.json).',
        },
      },
      required: ['key'],
    },
    output: outputSchema({
      key: { type: 'string' },
      status: { type: 'string' },
      resolvedReason: {
        type: 'string',
        description: 'Reason stored in issues.json (empty string when the issue was resolved without one).',
      },
    }),
    async execute(args, exec) {
      try {
        const key = oneLine(args && args.key)
        if (key === '') return fail('key is required')
        const reason = oneLine(args && args.reason)
        const journalDir = await journalDirForCall(ctx, exec, settings)
        if (!journalDir) return fail(NO_WORKSPACE_TEXT)
        const outcome = resolveIssue(journalDir, key, reason === '' ? {} : { reason })
        if (!outcome.ok) return fail(outcome.error)
        const resolvedReason = outcome.issue && typeof outcome.issue.resolvedReason === 'string' ? outcome.issue.resolvedReason : ''
        return {
          text: `Проблема ${outcome.issue.key} (${outcome.issue.category}) помечена как resolved.`,
          key: outcome.issue.key,
          status: 'resolved',
          resolvedReason,
        }
      } catch (error) {
        return fail(error && error.message ? error.message : String(error))
      }
    },
  })

  registerFixCommand(ctx, settings)
}

/**
 * Register the `/fix` slash command when the composition provides a command
 * registry. The handler fixes nothing itself: it returns the short task text
 * the agent then works through (report → fix one by one → observer_resolve).
 * A missing `ctx.commands` (or a registry that rejects the name) is not an
 * error: the phrase «Почини» in chat keeps working through the agent itself.
 */
export function registerFixCommand(ctx, settings = {}) {
  try {
    const registry = ctx && typeof ctx.get === 'function' ? ctx.get('commands') : ctx && ctx.commands
    if (!registry || typeof registry.register !== 'function') return false
    registry.register({
      name: FIX_COMMAND,
      description: 'Исправить открытые проблемы из журнала наблюдателя DSH (сводка → по одной → observer_resolve)',
      input: { hint: '[категория или ключ, необязательно]' },
      handler: (invocation) => {
        try {
          const journalDir = resolveJournalDir({}, settings)
          let open = 0
          if (journalDir) {
            try {
              open = loadIssues(journalDir).issues.filter((issue) => issue && issue.status !== 'resolved').length
            } catch {
              open = 0
            }
          }
          const extra = oneLine(invocation && invocation.rawInput)
          const text = fixTaskText({ open, journalDir }) + (extra !== '' ? `\nУточнение пользователя: ${extra}` : '')
          return { kind: 'success', text }
        } catch (error) {
          warn('command', error)
          return { kind: 'error', text: `Наблюдатель: не удалось подготовить задание (${error && error.message ? error.message : String(error)}).` }
        }
      },
    })
    return true
  } catch (error) {
    // No command plane, duplicate name, invalid definition — the session lives on.
    warn('command', error)
    return false
  }
}
