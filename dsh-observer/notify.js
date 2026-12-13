/**
 * Proactive notifications: the plugin tells the user about a problem right in
 * the chat instead of waiting for REPORT.md.
 *
 * Three cases only — a category seen for the very first time
 * (`issue:<category>`), a new HIGH problem (`high:<category>` plus one summary
 * key per batch) and a session that looks stuck
 * (`stuck:<sessionId>:<reason>`). All are deduplicated through
 * `notifications.json` next to `issues.json`, so one cause is announced once,
 * never per event.
 *
 * Delivery goes through `agent.inject(message)` whenever the agent has it: the
 * notice becomes durable model-facing context that the NEXT request sees, and
 * NO new turn is started — a report must not cost the user a model round trip.
 * An agent without `inject` falls back to `agent.followup(message)`, which also
 * wakes the driver, so a notice is never lost. The message source is the
 * registered `schedule`/`notice` form — a private `source.kind` would make the
 * V4 session format reject the entry.
 */

import { recommendationFor } from './report.js'
import { oneLine, readableExcerpt, repairMojibake } from './classifier.js'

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
/** Severity that is reported into the chat on its own. */
export const REPORTED_SEVERITY = 'high'
/** Registry-key prefix of one high problem; the rest is the normalized excerpt. */
export const HIGH_KEY_PREFIX = 'high'
/** Registry-key prefix of the single batch notice of one pass. */
export const HIGH_BATCH_PREFIX = 'high-batch'
/** The phrase that starts the fix cycle, quoted in every call to action. */
export const FIX_TRIGGER = 'Почини'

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

/* ------------------------------------------------------------- noise filter */

/**
 * Noise kinds: failures that are NOT problems of the work the user asked for.
 * They stay in `journal.jsonl` and `issues.json` (nothing is deleted) but they
 * are never announced into the chat.
 */
export const NOISE_KINDS = ['sandbox-policy', 'temp-script', 'network']

/**
 * Raw sandbox/OS refusal banner. The banner is not the only shape a refusal
 * takes: a read/write of the application bundle fails at the OS level as
 * `EPERM: operation not permitted` / `EACCES`, with no "denied" word at all.
 */
const DENIAL_TEXT = /sandbox: file access denied|access denied under|отказано в доступе|\beperm\b|\beacces\b|errno 13|operation not permitted/i
/** Paths whose denial is the SYSTEM guarding itself, not a broken command. */
const PROTECTED_PATH = /\.dsh\b|app\.asar/i
/** A one-off test script written into a temporary directory. */
const TEMP_SCRIPT = /dsh-run-[\w.-]+\.mjs|appdata[\\/]+local[\\/]+temp|[\\/]temp[\\/]/i
/** Network trouble reaching an external site. */
const NETWORK = /und_err_connect_timeout|web fetch failed|econnreset|etimedout|enotfound|econnrefused|socket hang up|connect timeout/i

/**
 * Classify one issue as noise. PURE: no I/O, no clock, no globals — the same
 * issue always yields the same verdict, so the filter is testable on its own.
 *
 * @param {{ category?: string, severity?: string, excerpt?: string, tools?: string[] }} issue
 * @returns {string | null} the noise kind, or null for a real problem
 */
export function noiseKind(issue) {
  if (!issue || typeof issue !== 'object') return null
  const category = typeof issue.category === 'string' ? issue.category : ''
  const excerpt = typeof issue.excerpt === 'string' ? issue.excerpt : ''
  if (excerpt === '') return null
  // (1) A permission refusal aimed at the DSH profile or the application bundle:
  // the sandbox did its job, no code is broken.
  if (DENIAL_TEXT.test(excerpt) && PROTECTED_PATH.test(excerpt)) return 'sandbox-policy'
  // (2) A throw-away test script in a temporary directory: the scratch file is
  // gone, so there is nothing left to fix.
  if (category === 'command_failed' && TEMP_SCRIPT.test(excerpt) && /dsh-run-[\w.-]+\.mjs/i.test(excerpt)) return 'temp-script'
  // (3) A third-party site timed out: retrying the same fetch is the answer.
  if ((category === 'tool_error' || category === 'command_failed') && NETWORK.test(excerpt)) return 'network'
  return null
}

/** True when the issue is noise and must not be announced in the chat. */
export function isNoiseIssue(issue) {
  return noiseKind(issue) !== null
}

/**
 * Registry key of one high problem: category plus the normalized excerpt, so a
 * second example of the same category is announced on its own merit.
 */
export function highIssueKey(issue) {
  const category = issue && typeof issue.category === 'string' && issue.category !== '' ? issue.category : 'unknown'
  const excerpt = issue && typeof issue.excerpt === 'string' ? issue.excerpt : ''
  return `${HIGH_KEY_PREFIX}:${category}:${normalizeKeyText(excerpt)}`
}

/** Lowercase, digits/paths folded away, first 120 chars — stable across runs. */
function normalizeKeyText(text) {
  // Repair first: a key must never carry "СЃС‚СЂРѕРєРё" instead of "строки".
  return oneLine(repairMojibake(text))
    .toLowerCase()
    .replace(/[a-z]:\\[^\s"']+/g, '<path>')
    .replace(/[a-z]:\/[^\s"']*/g, '<path>')
    .replace(/\/(?:[\w.-]+\/)+[\w.-]*/g, '<path>')
    .replace(/\d+/g, '<n>')
    .slice(0, 120)
}

/**
 * One batch key per pass: a single summary notice covers every new high problem
 * of the same pass, so N findings never become N messages. The key carries the
 * ordered per-issue keys, so the same batch is never announced twice.
 */
export function highBatchKey(issues) {
  const keys = (Array.isArray(issues) ? issues : []).map((issue) => highIssueKey(issue)).sort()
  return `${HIGH_BATCH_PREFIX}:${normalizeKeyText(keys.join('|'))}`
}

/**
 * New high problems that still need an announcement.
 *
 * @param {object[]} issues journal issues (aggregate rows)
 * @param {object} registry `notifications.json` content
 * @returns {object[]} issues that are high, not noise and never announced
 */
export function pendingHighIssues(issues, registry) {
  const list = Array.isArray(issues) ? issues : []
  return list.filter((issue) => {
    if (!issue || typeof issue !== 'object') return false
    if (issue.status === 'resolved') return false
    if (issue.severity !== REPORTED_SEVERITY) return false
    if (isNoiseIssue(issue)) return false
    return shouldNotify(highIssueKey(issue), registry)
  })
}

/** Registry keys of one batch: every issue plus the batch key itself. */
export function highBatchKeys(issues) {
  const keys = (Array.isArray(issues) ? issues : []).map((issue) => highIssueKey(issue))
  if (keys.length > 0) keys.push(highBatchKey(issues))
  return keys
}

/** Distinct categories of a batch, in first-seen order. */
function categoriesOf(issues) {
  const out = []
  for (const issue of issues) {
    const category = issue && typeof issue.category === 'string' && issue.category !== '' ? issue.category : 'unknown'
    if (!out.includes(category)) out.push(category)
  }
  return out
}

/**
 * Text of one summary notice for a batch of new high problems. Russian, short:
 * how many, which categories, one line of what to do.
 */
export function highBatchText(issues) {
  const list = Array.isArray(issues) ? issues : []
  const n = list.length
  const head = n === 1
    ? 'Наблюдатель DSH: новая серьёзная проблема'
    : `Наблюдатель DSH: ${n} ${plural(n, 'новая серьёзная проблема', 'новые серьёзные проблемы', 'новых серьёзных проблем')}`
  const lines = [`${head}.`]
  lines.push(`Категории: ${categoriesOf(list).join(', ')}.`)
  for (const issue of list.slice(0, 5)) {
    const category = issue.category || 'unknown'
    // A raw dump is useless in a message: pick the line that says what broke.
    const example = readableExcerpt(issue.excerpt)
    lines.push(`— ${category}${example !== '' ? `: ${example}` : ''}`)
  }
  if (n > 5) lines.push(`… и ещё ${n - 5}.`)
  lines.push(`Напишите «${FIX_TRIGGER}», чтобы исправить.`)
  return lines.join('\n')
}

/** Text of one `issue:<category>` notification. */
function issueText(event) {
  const category = event.category || 'unknown'
  const severity = event.severity || 'low'
  const lines = [`Наблюдатель DSH: новая проблема — ${category} (${severity}).`]
  if (event.tool) lines.push(`Инструмент: ${event.tool}.`)
  if (event.excerpt) lines.push(`Пример: ${readableExcerpt(event.excerpt, 200)}`)
  lines.push(`Что делать: ${event.recommendation || recommendationFor(category)}`)
  // `inject` does not wake the model, so the notice must say what to do next.
  lines.push(`Напишите «${FIX_TRIGGER}», чтобы исправить.`)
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
      `Проверьте, не зациклился ли агент. Напишите «${FIX_TRIGGER}», чтобы исправить.`
  }
  if (event.reason === 'too-long') {
    return `${head}: сессия ${session} работает ${minutes(event.minutes || 0)} с первого вызова инструмента, ` +
      `за это время ${calls(callsN)} и ${errors(errorsN)}. Проверьте, не зациклился ли агент. ` +
      `Напишите «${FIX_TRIGGER}», чтобы исправить.`
  }
  return `${head}: сессия ${session} повторяет ${event.tool || 'инструмент'} с теми же аргументами ` +
    `${times(event.repeats || 0)} подряд и получает ошибку. Проверьте, не зациклился ли агент. ` +
    `Напишите «${FIX_TRIGGER}», чтобы исправить.`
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
  if (input.type === 'high') {
    // One summary notice for the whole batch of new high problems of one pass.
    const issues = Array.isArray(input.issues) ? input.issues.filter((issue) => issue && typeof issue === 'object') : []
    if (issues.length === 0) return { key: `${HIGH_BATCH_PREFIX}:empty`, severity: REPORTED_SEVERITY, text: '', summary: '' }
    const text = highBatchText(issues)
    const n = issues.length
    // «1 новых» reads wrong: the count agrees with the noun, and the severity is
    // named in Russian rather than leaked as the internal «high» token.
    const word = plural(n, 'новая серьёзная проблема', 'новые серьёзные проблемы', 'новых серьёзных проблем')
    const summary = toSummary(`${n} ${word}: ${categoriesOf(issues).join(', ')}. Напишите «${FIX_TRIGGER}».`)
    return { key: highBatchKey(issues), severity: REPORTED_SEVERITY, text, summary }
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
  if (!agent) return null
  // `inject` first: context without waking the model. `followup` is the fallback.
  if (typeof agent.inject === 'function' || typeof agent.followup === 'function') return agent
  return null
}

/**
 * Deliver one built message to an agent without starting a model turn.
 *
 * `inject(message)` queues model-facing context for the next pre-step and does
 * NOT wake an idle driver; `followup(message)` queues a whole new turn and
 * wakes it, which is why it is only the fallback for agents without `inject`.
 *
 * @returns {Promise<boolean>} true when the agent accepted the message
 */
async function pushToAgent(agent, message) {
  if (agent && typeof agent.inject === 'function') {
    await agent.inject(message)
    return true
  }
  if (agent && typeof agent.followup === 'function') {
    await agent.followup(message)
    return true
  }
  return false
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
      warn('notify', new Error(`no agent with inject/followup for session ${sessionId}`))
      return false
    }
    return await pushToAgent(agent, built)
  } catch (error) {
    warn('notify', error)
    return false
  }
}

/* -------------------------------------------------------------- fix command */

/** Name of the fix command (the validator allows `[a-z][a-z0-9_-]*`). */
export const FIX_COMMAND = 'fix'

/**
 * Short task text handed to the agent by the fix command. The handler does not
 * fix anything itself: it only tells the agent what to read and in what order.
 *
 * @param {{ open?: number, shown?: number, journalDir?: string | null }} input
 */
export function fixTaskText({ open = 0, shown = 0, journalDir = null } = {}) {
  const lines = []
  if (open <= 0) {
    lines.push(`Открытых проблем в журнале наблюдателя нет — исправлять нечего.`)
    lines.push('Проверьте это через observer_report и ответьте пользователю коротко.')
    return lines.join('\n')
  }
  lines.push(`Задание: исправить открытые проблемы журнала наблюдателя (${open}).`)
  lines.push('1. Вызовите observer_report с days: 0 — это сводка открытых проблем по severity.')
  lines.push(`2. Берите по ОДНОЙ проблеме${shown > 0 && shown < open ? ` (в сводке видно ${shown})` : ''} и исправляйте причину, а не симптом.`)
  lines.push('3. Каждую исправленную проблему сразу закрывайте: observer_resolve с её ключом (key из issues.json или из отчёта).')
  lines.push('4. Если проблему нельзя исправить сейчас — не закрывайте её, а скажите пользователю, что мешает.')
  lines.push('5. В конце ответьте списком: что исправлено, что осталось и почему.')
  if (typeof journalDir === 'string' && journalDir !== '') lines.push(`Журнал: ${journalDir}`)
  return lines.join('\n')
}
