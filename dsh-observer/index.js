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

import { classify, excerptOf, oneLine } from './classifier.js'
import { dedupeKey, journalPaths, loadIssues, normalizeForDedupe, recordEvent, resolveIssue } from './store.js'
import { writeSessionReport } from './report.js'
import {
  REPEAT_THRESHOLD,
  STUCK_MINUTES,
  STUCK_TOOL_CALLS,
  buildNotice,
  deliverNotice,
  loadNotifications,
  markNotified,
  saveNotifications,
  shouldNotify,
} from './notify.js'

export const name = 'observer'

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

/** Markdown summary of the aggregate. */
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
  if (issues.length === 0) return `Журнал ${paths.issues} пуст: проблем не зафиксировано.`

  const cutoff = days > 0 ? Date.now() - days * 86400000 : 0
  const inWindow = cutoff > 0
    ? issues.filter((issue) => Date.parse(issue.lastSeen || issue.firstSeen || '') >= cutoff)
    : issues
  const open = inWindow.filter((issue) => issue.status !== 'resolved')
  const resolved = inWindow.length - open.length
  const top = open
    .slice()
    .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
    .slice(0, limit)

  const lines = []
  const scope = days > 0 ? ` за последние ${days} дн.` : ''
  lines.push(`# Наблюдения DSH${scope}`)
  lines.push('')
  lines.push(`Всего проблем: ${inWindow.length}; открыто: ${open.length}; решено: ${resolved}.`)
  lines.push(`Журнал: ${paths.issues}`)
  if (top.length === 0) {
    lines.push('')
    lines.push('Открытых проблем нет.')
    return lines.join('\n')
  }
  lines.push('')
  lines.push('| # | count | category | severity | last seen | excerpt |')
  lines.push('| - | ----- | -------- | -------- | --------- | ------- |')
  top.forEach((issue, index) => {
    const cell = (value) => oneLine(value).replace(/\|/g, '\\|').slice(0, 160)
    lines.push(
      `| ${index + 1} | ${Number(issue.count) || 0} | ${cell(issue.category)} | ${cell(issue.severity)} | ${cell(issue.lastSeen)} | ${cell(issue.excerpt)} |`,
    )
  })
  lines.push('')
  lines.push('Ключ проблемы передайте в observer_resolve, чтобы закрыть её.')
  return lines.join('\n')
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

  /**
   * Announce one notice into the root session chat, at most once per key.
   * Never throws: delivery failures only reach stderr.
   */
  const notify = async (journalDir, event) => {
    if (!notifyOn) return false
    try {
      const notice = buildNotice(event)
      const target = rootOnly ? rootSessionId : (event.sessionId || rootSessionId)
      if (!target) {
        warn('notify', new Error(`корневая сессия неизвестна, уведомление ${notice.key} не отправлено`))
        return false
      }
      const registry = journalDir ? loadNotifications(journalDir) : { version: 1, sent: {} }
      if (!shouldNotify(notice.key, registry)) return false
      const delivered = await deliverNotice(ctx, target, { text: notice.text, summary: notice.summary })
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
      const verdict = classify({ toolName, text, isError })
      if (verdict !== null) {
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
          excerpt: excerptOf(text),
          sessionId,
          source: 'auto',
        })
        // A category never seen in the journal before is worth one chat notice.
        if (!known) {
          await notify(journalDir, {
            type: 'issue',
            category: verdict.category,
            severity: verdict.severity,
            tool: toolName,
            excerpt: excerptOf(text),
          })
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
      'Markdown summary of the local failure journal: total/open/resolved issues and the top-N by repeat count, with category, severity and last example.',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: 'Only issues seen in the last N days (default 7, 0 = all).' },
        limit: { type: 'integer', description: 'How many top issues to list (default 10, max 50).' },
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
    description: 'Mark one journal issue resolved by its dedupeKey (a unique prefix is enough).',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'dedupeKey of the issue (or a unique prefix).' },
      },
      required: ['key'],
    },
    output: outputSchema({
      key: { type: 'string' },
      status: { type: 'string' },
    }),
    async execute(args, exec) {
      try {
        const key = oneLine(args && args.key)
        if (key === '') return fail('key is required')
        const journalDir = await journalDirForCall(ctx, exec, settings)
        if (!journalDir) return fail(NO_WORKSPACE_TEXT)
        const outcome = resolveIssue(journalDir, key)
        if (!outcome.ok) return fail(outcome.error)
        return {
          text: `Проблема ${outcome.issue.key} (${outcome.issue.category}) помечена как resolved.`,
          key: outcome.issue.key,
          status: 'resolved',
        }
      } catch (error) {
        return fail(error && error.message ? error.message : String(error))
      }
    },
  })

}
