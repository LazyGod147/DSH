/**
 * Proactive notifications: the plugin tells the user about a problem right in
 * the chat instead of waiting for REPORT.md.
 *
 * Two cases only — a category seen for the very first time (`issue:<category>`)
 * and a session that looks stuck (`stuck:<sessionId>:<reason>`). Both are
 * deduplicated through `notifications.json` next to `issues.json`, so one cause
 * is announced once, never per event.
 *
 * Delivery goes through `agent.followup(message)`: it appends a visible user
 * message and wakes the agent. The message source is the registered
 * `schedule`/`notice` form — a private `source.kind` would make the V4 session
 * format reject the entry.
 */

import { recommendationFor } from './report.js'
import { oneLine } from './classifier.js'

function builtin(id) {
  const proc = globalThis.process
  if (proc && typeof proc.getBuiltinModule === 'function') return proc.getBuiltinModule(id)
  throw new Error(`cannot load node builtin '${id}' (process.getBuiltinModule unavailable)`)
}

const fs = () => builtin('fs')
const path = () => builtin('path')

export const NOTIFICATIONS_FILE = 'notifications.json'
export const NOTIFICATIONS_TMP = 'notifications.json.tmp'
/** `source.summary` is cut by the session format at 120 characters. */
export const SUMMARY_LIMIT = 120
/** `source.kind` must stay in the registered MessageSourceMap. */
export const SOURCE_KIND = 'schedule'
export const SOURCE_FORM = 'notice'
/** Defaults, mirrored by cordis.patch.yml. */
export const STUCK_TOOL_CALLS = 60
export const STUCK_MINUTES = 20
export const REPEAT_THRESHOLD = 3
/** Reasons of a stuck session. */
export const STUCK_REASONS = ['too-many-calls', 'too-long', 'retry-loop']

/** Journal-side path of the notification registry. */
export function notificationPaths(journalDir) {
  const p = path()
  return {
    dir: journalDir,
    notifications: p.join(journalDir, NOTIFICATIONS_FILE),
    tmp: p.join(journalDir, NOTIFICATIONS_TMP),
  }
}

/** Empty registry. */
export function emptyNotifications() {
  return { version: 1, updatedAt: new Date().toISOString(), sent: {} }
}

/** Read the registry; a missing or corrupt file yields the empty one. */
export function loadNotifications(journalDir) {
  let raw
  try {
    raw = fs().readFileSync(notificationPaths(journalDir).notifications, 'utf8')
  } catch {
    return emptyNotifications()
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || typeof parsed.sent !== 'object' || parsed.sent === null) {
      return emptyNotifications()
    }
    if (Array.isArray(parsed.sent)) return emptyNotifications()
    return parsed
  } catch {
    return emptyNotifications()
  }
}

/** Atomic write: temp file first, then rename. */
export function saveNotifications(journalDir, data) {
  const paths = notificationPaths(journalDir)
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    sent: data && typeof data.sent === 'object' && data.sent !== null ? data.sent : {},
  }
  fs().mkdirSync(paths.dir, { recursive: true })
  fs().writeFileSync(paths.tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  fs().renameSync(paths.tmp, paths.notifications)
  return payload
}

/** Cap one string at `limit` characters, adding an ellipsis. */
export function clip(text, limit = SUMMARY_LIMIT) {
  const value = typeof text === 'string' ? text : String(text == null ? '' : text)
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 1))}…`
}

/** One-line, ≤SUMMARY_LIMIT summary for `source.summary`. */
export function toSummary(text, limit = SUMMARY_LIMIT) {
  return clip(oneLine(text), limit)
}

/** Text of one `issue:<category>` notification. */
function issueText(event) {
  const category = event.category || 'unknown'
  const severity = event.severity || 'low'
  const lines = [`Наблюдатель DSH: новая проблема — ${category} (${severity}).`]
  if (event.tool) lines.push(`Инструмент: ${event.tool}.`)
  if (event.excerpt) lines.push(`Пример: ${oneLine(event.excerpt).slice(0, 200)}`)
  lines.push(`Что делать: ${event.recommendation || recommendationFor(category)}`)
  return lines.join('\n')
}

/** Russian plural form for a count: 1 вызов, 2 вызова, 5 вызовов. */
export function plural(n, one, few, many) {
  const value = Math.abs(Number(n) || 0)
  const mod100 = value % 100
  const mod10 = value % 10
  if (mod100 >= 11 && mod100 <= 14) return many
  if (mod10 === 1) return one
  if (mod10 >= 2 && mod10 <= 4) return few
  return many
}

/** `61 вызов`, `12 ошибок` — no more «61 вызовов». */
function calls(n) {
  return `${n} ${plural(n, 'вызов', 'вызова', 'вызовов')}`
}

/** `4 ошибки`, `1 ошибка`, `11 ошибок`. */
function errors(n) {
  return `${n} ${plural(n, 'ошибка', 'ошибки', 'ошибок')}`
}

/** `21 минуту`, `5 минут`. */
function minutes(n) {
  return `${n} ${plural(n, 'минуту', 'минуты', 'минут')}`
}

/** `3 раза`, `1 раз`. */
function times(n) {
  return `${n} ${plural(n, 'раз', 'раза', 'раз')}`
}

/** Text of one `stuck:<sessionId>:<reason>` notification. */
function stuckText(event) {
  const session = event.sessionId || '—'
  const callsN = Number(event.calls) || 0
  const errorsN = Number(event.errors) || 0
  const head = 'Похоже, задача буксует'
  if (event.reason === 'too-many-calls') {
    return `${head}: сессия ${session} сделала ${calls(callsN)} инструментов, неудачных — ${errorsN}. ` +
      'Проверьте, не зациклился ли агент.'
  }
  if (event.reason === 'too-long') {
    return `${head}: сессия ${session} работает ${minutes(event.minutes || 0)} с первого вызова инструмента, ` +
      `за это время ${calls(callsN)} и ${errors(errorsN)}. Проверьте, не зациклился ли агент.`
  }
  return `${head}: сессия ${session} повторяет ${event.tool || 'инструмент'} с теми же аргументами ` +
    `${times(event.repeats || 0)} подряд и получает ошибку. Проверьте, не зациклился ли агент.`
}

/**
 * Build one notification from a plain event.
 *
 * @param {object} event `{ type: 'issue' | 'stuck', ... }`
 * @returns {{ key: string, severity: string, text: string, summary: string }}
 */
export function buildNotice(event) {
  const input = event && typeof event === 'object' ? event : {}
  if (input.type === 'stuck') {
    const reason = STUCK_REASONS.includes(input.reason) ? input.reason : 'too-many-calls'
    const sessionId = input.sessionId || '—'
    const text = stuckText({ ...input, reason })
    return { key: `stuck:${sessionId}:${reason}`, severity: 'high', text, summary: toSummary(text) }
  }
  const category = input.category || 'unknown'
  const severity = input.severity || 'low'
  const text = issueText({ ...input, category, severity })
  return { key: `issue:${category}`, severity, text, summary: toSummary(text) }
}

/** True when `key` was never announced before. */
export function shouldNotify(key, registry, { now = Date.now() } = {}) {
  if (typeof key !== 'string' || key === '') return false
  const sent = registry && typeof registry.sent === 'object' && registry.sent !== null ? registry.sent : {}
  const entry = sent[key]
  if (!entry || typeof entry !== 'object') return true
  // A recorded entry means "already announced"; `now` only guards nonsense.
  return false
}

/** Copy of the registry with `key` marked as announced. */
export function markNotified(registry, key, now = Date.now()) {
  const base = registry && typeof registry === 'object' ? registry : emptyNotifications()
  const sent = base.sent && typeof base.sent === 'object' && !Array.isArray(base.sent) ? { ...base.sent } : {}
  const entry = { at: new Date(now).toISOString(), kind: key.split(':')[0] || 'notice', severity: 'low' }
  const previous = sent[key]
  if (previous && typeof previous === 'object') {
    entry.kind = previous.kind || entry.kind
    entry.severity = previous.severity || entry.severity
  }
  sent[key] = entry
  return { ...base, version: 1, updatedAt: entry.at, sent }
}

/** True when the message carries the registered `schedule`/`notice` source. */
export function isNoticeMessage(message) {
  return Boolean(
    message &&
      typeof message === 'object' &&
      message.source &&
      message.source.kind === SOURCE_KIND &&
      message.source.form === SOURCE_FORM &&
      typeof message.source.summary === 'string' &&
      message.source.summary.length <= SUMMARY_LIMIT,
  )
}

/** Manually built user message: same shape `createUserMessage` produces. */
export function manualMessage(text, summary) {
  let id
  try {
    id = builtin('crypto').randomUUID()
  } catch {
    id = `notice-${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: String(text == null ? '' : text) }],
    source: { kind: SOURCE_KIND, form: SOURCE_FORM, summary: toSummary(summary == null ? text : summary) },
  }
}

/** Factory from a service, then a dynamic import, then the manual shape. */
async function resolveFactory(ctx) {
  for (const name of ['llm', 'messages']) {
    try {
      const service = ctx && typeof ctx.get === 'function' ? ctx.get(name) : ctx && ctx[name]
      if (service && typeof service.createUserMessage === 'function') return service.createUserMessage.bind(service)
    } catch {
      // Missing service: try the next source.
    }
  }
  try {
    const mod = await import('@deepseek-ai/dsh-llm')
    const factory = mod && (mod.createUserMessage || (mod.default && mod.default.createUserMessage))
    if (typeof factory === 'function') return factory
  } catch {
    // Not resolvable from a workspace plugin: fall back to the manual shape.
  }
  return null
}

/** Build the message through the factory when there is one, else by hand. */
async function buildMessage(ctx, text, summary) {
  const factory = await resolveFactory(ctx)
  if (factory === null) return manualMessage(text, summary)
  try {
    const source = { kind: SOURCE_KIND, form: SOURCE_FORM, summary: toSummary(summary) }
    const message = factory({ content: [{ type: 'text', text }], source })
    if (isNoticeMessage(message)) return message
    if (message && typeof message === 'object' && message.source) return message
  } catch {
    // A failing factory must not lose the notice.
  }
  return manualMessage(text, summary)
}

/** The agent of one session, via the `agents` service. */
function agentFor(ctx, sessionId) {
  const service = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : ctx && ctx.agents
  if (!service || typeof service.get !== 'function') return null
  const agent = service.get(sessionId)
  return agent && typeof agent.followup === 'function' ? agent : null
}

/** stderr only: delivery problems never break a session. */
function warn(scope, error) {
  try {
    const message = error && error.message ? error.message : String(error)
    const stderr = globalThis.process && globalThis.process.stderr
    if (stderr && typeof stderr.write === 'function') stderr.write(`[dsh-observer] ${scope}: ${message}\n`)
  } catch {
    // Diagnostics are best-effort.
  }
}

/**
 * Deliver one notice into a session chat. `message` is `{ text, summary }` or a
 * ready message object. Returns false on any failure and never throws.
 */
export async function deliverNotice(ctx, sessionId, message) {
  try {
    if (typeof sessionId !== 'string' || sessionId === '') {
      warn('notify', new Error('no root session id'))
      return false
    }
    const input = message && typeof message === 'object' ? message : { text: String(message == null ? '' : message) }
    const text = typeof input.text === 'string' ? input.text : ''
    const summary = typeof input.summary === 'string' && input.summary !== '' ? input.summary : text
    const built = isNoticeMessage(input) ? input : await buildMessage(ctx, text, summary)
    const agent = agentFor(ctx, sessionId)
    if (agent === null) {
      warn('notify', new Error(`no agent with followup for session ${sessionId}`))
      return false
    }
    await agent.followup(built)
    return true
  } catch (error) {
    warn('notify', error)
    return false
  }
}
