/**
 * Classifier for the observer journal (v2).
 *
 * Pure: no I/O, no ctx, no globals. `classify()` maps one observation onto a
 * journal category, or null when the text looks healthy.
 *
 * v2 exists because v1 classified the *content* of read files: a document that
 * merely mentions "timeout" or "plugin" was reported as a failure. The rule is
 * now scope-first:
 *   1. tools whose result is DATA (read/grep/web/...) are never classified by
 *      text; only an explicit `isError` makes them a low `tool_error`;
 *   2. everything else that is not an exec tool is also skipped;
 *   3. exec tools must show a hard error signature — no generic words.
 */

/** Text-producing tools: their result is data, never a failure signal. */
export const EXCLUDED_TOOLS = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'repo_map',
  'session_search',
  'todo_write',
  'ask_user_question',
  'web_search',
  'web_fetch',
  'list_agents',
  'observer_report',
  'observer_log',
  'observer_resolve',
  // job_list/send_message results are data too: a job title may legitimately
  // contain words like "restarted", which must not read as a stall. Only
  // job_output is watched, because waiting on a job can genuinely time out.
  'job_list',
  'send_message',
])

/** Tools that really execute commands; text rules apply only to these. */
export const EXEC_TOOLS = new Set(['pwsh', 'bash', 'run_script', 'run_command', 'shell', 'exec'])

/**
 * Delegation tools: they are not exec tools, but a stall report is their whole
 * failure mode, so the stall rule (and only it) may read their text.
 */
export const DELEGATION_TOOLS = new Set([
  'wait_agent',
  'wait_job',
  'wait',
  'delegate',
  'delegate_task',
  'list_agents',
  'send_message',
])

/** Tool-name prefixes that may report a stall. */
const STALL_TOOL_PREFIXES = ['wait_', 'delegate_', 'job_', 'agent_']
/** Bare delegation tool names (no underscore) that may still report a stall. */
const STALL_TOOL_NAMES = ['delegate', 'wait', 'delegate_task']

/** A command result that starts with a banner and a table is a listing, not a failure. */
const LISTING_START = /^=== /
const LISTING_TABLE = /---- /

/** Hard error signatures per category, highest priority first. */
const RULES = [
  {
    category: 'sandbox_denied',
    severity: 'high',
    reason: 'file sandbox or OS denied access',
    match: /sandbox: file access denied|access denied under|permission denied|отказано в доступе|errno 13|\beacces\b|\beperm\b/,
  },
  {
    category: 'command_missing',
    severity: 'medium',
    reason: 'command or cmdlet does not exist',
    match: /commandnotfoundexception|не распознано как имя командлета|is not recognized as|command not found|(?:no such file or directory)[^\n]*\b(?:exe|cmd|bat|ps1|sh|bin|команд)/,
  },
  {
    category: 'config_error',
    severity: 'high',
    reason: 'agent preset or model configuration is broken',
    match: /duplicate agent preset|unknown model|model_not_found|model not found/,
  },
  {
    category: 'config_error',
    severity: 'medium',
    reason: 'a module the command needs cannot be resolved',
    match: /cannot find module|err_module_not_found|module_not_found|cannot resolve|cannot resolve module|modulenotfounderror/,
  },
  {
    category: 'budget',
    severity: 'high',
    reason: 'provider reports exhausted credit or a rate limit',
    toolPrefixes: ['closerouter_'],
    match: /insufficient|not enough credit|quota exceeded|\b402\b|\b429\b/,
  },
  {
    category: 'subagent_stall',
    severity: 'medium',
    reason: 'a wait/delegation call did not finish',
    toolCheck: isDelegationTool,
    // The value matters: wait_agent answers `{"timedOut":true}` on a timeout and
    // `{"timedOut":false}` on a clean wait, so requiring `true` is what keeps a
    // normal wait from being reported as a stall.
    match: /"?timed[ _]?out"?\s*[:=]\s*true\b|timed out|timed_out|timeout expired|not finished|still running|всё ещё работает|перезапуск|restarted|did not complete/,
  },
]

/** Non-zero exit code marker. */
const NONZERO_EXIT = /\bexit code[:= ]*-?[1-9]|\bexited with code[:= ]*-?[1-9]|\bexit status[:= ]*-?[1-9]|\[exit code: [1-9]/

/** Error payload that must accompany a non-zero exit for `command_failed`. */
const FAILURE_PAYLOAD = /traceback \(most recent call last\)|error:|fatal:|unhandled|\bexception\b|\bthrow\b/

/** Result text larger than this is cut before regex work; excerpts are 400 chars anyway. */
const SCAN_LIMIT = 4000
/** First N characters kept as the human-readable excerpt. */
const EXCERPT_LIMIT = 400

/** Collapse all whitespace (including newlines) into single spaces. */
function oneLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
}

/** One-line excerpt, hard-capped at EXCERPT_LIMIT characters. */
function excerptOf(text, limit = EXCERPT_LIMIT) {
  const line = oneLine(text)
  return line.length > limit ? line.slice(0, limit) : line
}

/** Does a tool name satisfy the rule's tool restriction (prefixes or predicate)? */
function toolMatches(rule, toolName) {
  if (typeof rule.toolCheck === 'function') return rule.toolCheck(toolName)
  if (!rule.toolPrefixes) return true
  if (!toolName) return false
  return rule.toolPrefixes.some((prefix) => toolName.startsWith(prefix))
}

/** Is the rule a stall rule (the only rule allowed to read delegation text)? */
function isStallRule(rule) {
  return rule.category === 'subagent_stall'
}

/** Is the tool a delegation/wait tool (may only report a stall)? */
export function isDelegationTool(toolName) {
  if (typeof toolName !== 'string' || toolName === '') return false
  if (STALL_TOOL_NAMES.includes(toolName)) return true
  return STALL_TOOL_PREFIXES.some((prefix) => toolName.startsWith(prefix))
}

/** True when the text looks like a directory listing or dump rather than an error. */
function looksLikeListing(text) {
  return LISTING_START.test(text) && LISTING_TABLE.test(text)
}

/** Non-zero exit code AND a real failure payload. */
function isCommandFailure(haystack, original) {
  if (!NONZERO_EXIT.test(haystack)) return false
  if (looksLikeListing(original)) return false
  if (FAILURE_PAYLOAD.test(haystack)) return true
  // An explicit stderr banner with something after it also counts.
  const banner = original.indexOf('--- stderr ---')
  if (banner === -1) return false
  const rest = original.slice(banner + '--- stderr ---'.length).trim()
  return rest !== ''
}

/**
 * Classify one observation.
 * @param {{ toolName?: string | null, text?: string, isError?: boolean }} input
 * @returns {{ category: string, severity: 'low' | 'medium' | 'high', reason: string } | null}
 */
export function classify(input) {
  const toolName = input && typeof input.toolName === 'string' && input.toolName !== '' ? input.toolName : null
  const isError = Boolean(input && input.isError)
  const original = String(input && input.text != null ? input.text : '').slice(0, SCAN_LIMIT)
  const text = oneLine(original)
  const haystack = text.toLowerCase()
  const isExec = toolName !== null && EXEC_TOOLS.has(toolName)
  const isDelegation = isDelegationTool(toolName)
  const isBilling = toolName !== null && toolName.startsWith('closerouter_')

  // (A) Data tools are never judged by their content: a file that mentions
  // "timeout" or "Duplicate agent preset" is not a failure.
  if (toolName !== null && EXCLUDED_TOOLS.has(toolName)) {
    return isError
      ? { category: 'tool_error', severity: 'low', reason: 'tool reported an error without a known pattern' }
      : null
  }

  // (B) Anything that neither executes commands, waits on a subagent, talks to
  // the billing gateway, nor was flagged by the harness is ignored.
  if (!isExec && !isDelegation && !isBilling && !isError) return null

  if (text === '') {
    return isError ? { category: 'tool_error', severity: 'low', reason: 'tool reported an empty error result' } : null
  }

  // (C) Hard signatures, highest priority first.
  for (const rule of RULES) {
    // Narrow scopes: a stall is all a delegation tool may report, billing is
    // all a closerouter_* tool may report; exec tools take every rule.
    if (!isExec && !(isDelegation && isStallRule(rule)) && !(isBilling && rule.category === 'budget')) continue
    if (!toolMatches(rule, toolName)) continue
    if (!rule.match.test(haystack)) continue
    return { category: rule.category, severity: rule.severity, reason: rule.reason }
  }

  if (isExec && isCommandFailure(haystack, original)) {
    return { category: 'command_failed', severity: 'medium', reason: 'command exited non-zero with an error payload' }
  }

  // (D) Fallback: the harness flagged the call, nothing else matched.
  if (isError) return { category: 'tool_error', severity: 'low', reason: 'tool reported an error without a known pattern' }
  return null
}

/**
 * One short, concrete recommendation per category, used by the end-of-session
 * report (report.js). Extend this table when a category is added to RULES.
 */
export const RECOMMENDATIONS = {
  sandbox_denied:
    'Писать только в рабочую область сессии; для путей вне неё заранее менять политику файлов или просить пользователя о доступе — не повторять тот же путь после отказа.',
  command_missing:
    'Не вызывать отсутствующую команду: проверить её наличие (Get-Command/where) или использовать встроенный инструмент; путь/имя команды держать в конфиге.',
  command_failed:
    'Читать stderr перед повтором: исправить саму причину (код возврата, аргументы, каталог), а не перезапускать ту же команду.',
  config_error:
    'Проверить пресеты агентов и модели в cordis.patch.yml: дубликаты id, существование модели, наличие модуля в зависимостях.',
  budget:
    'Остановить дорогие шаги и спросить пользователя о пополнении; не повторять вызов при 402/429, уменьшить размер задачи.',
  subagent_stall:
    'Не ждать бесконечно: уменьшить объём задачи субагента, разбить её на части и проверять результат через job_output вместо повторного wait.',
  tool_error:
    'Проверить аргументы вызова инструмента по его схеме; при повторной ошибке переходить на другой инструмент.',
  agent_error:
    'Смотреть сообщение агента целиком и его настройки (персона, инструменты); при повторной ошибке делегировать задачу другому агенту.',
}

/** Severity ordering, exported for the aggregate store. */
export const SEVERITY_RANK = { low: 1, medium: 2, high: 3 }

/** Maximum of two severities. */
export function maxSeverity(a, b) {
  return (SEVERITY_RANK[b] || 0) > (SEVERITY_RANK[a] || 0) ? b : a
}

export { excerptOf, oneLine, RULES }
