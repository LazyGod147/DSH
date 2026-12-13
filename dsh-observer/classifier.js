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
 *
 * v2.1 closes the same hole for exec tools: the *output* of a command is data
 * too. Printing a test log, a `git log`, a grep of source or a listing must not
 * read as a failure just because the text contains "FAIL", "sandbox_denied" or
 * "access denied". An exec result is a failure only on evidence:
 *   - the harness flagged it (`isError`), or
 *   - the command exited non-zero (a marker in the text or a reported `exitCode`), or
 *   - the text is a bare refusal banner, not a document that quotes one.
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
    // The last alternative is the ENOENT form, and it used to be a trap: a
    // bare `\b(?:sh|exe|cmd)` matched the "sh" of a path ("dsh-observations")
    // and the "exe" of a stack frame ("process/execution:451"), so a crashed
    // node script read as a missing command. The file name now has to END in a
    // script/binary extension.
    match: /commandnotfoundexception|не распознано как имя командлета|is not recognized as|command not found|(?:no such file or directory)[^\n]*\.(?:exe|cmd|bat|ps1|sh|bin|vbs)\b|(?:no such file or directory)[^\n]*(?:команд|command)/,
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
    // A clean wait result (`{"timedOut":true}`) is the NORMAL answer of
    // wait_agent: the lead is expected to poll a sub-agent, and the timeout only
    // means "no news yet". Such a payload is dropped before matching (see
    // isBareWaitResult), and a stall is reported only on real evidence: the
    // harness flagged the call, or the text says the sub-agent is stuck.
    match: /timed out|timed_out|timeout expired|not finished|still running|всё ещё работает|перезапуск|restarted|did not complete|didn't complete|did not finish|не завершил|не сделал|остановлен до завершения|stopped before|gave up/,
    // Flagged by the harness: any wait/delegation result is a failure then.
    anyWhenError: true,
  },
]

/**
 * A bare wait result: the whole text is one object whose only meaningful key is
 * `timedOut` (`{"timedOut":true}`, `{"timedOut": false, "status": "running"}`).
 * That is a poll answer, not a stall report.
 */
function isBareWaitResult(text) {
  const value = String(text == null ? '' : text).trim()
  if (!value.startsWith('{') || !value.endsWith('}')) return false
  if (!/"?timed[ _]?out"?\s*:/i.test(value)) return false
  // Only the flag on its own, or the flag plus a status, is a poll. Anything
  // that says more ("note": "still running", a message, an error) is a report.
  const rest = value
    .replace(/"?timed[ _]?out"?\s*:\s*(?:true|false)/gi, '')
    .replace(/"?status"?\s*:\s*"[^"]*"/gi, '')
    .replace(/[{}\s,]/g, '')
  return rest === ''
}

/** Non-zero exit code marker. */
const NONZERO_EXIT = /\bexit code[:= ]*-?[1-9]|\bexited with code[:= ]*-?[1-9]|\bexit status[:= ]*-?[1-9]|\[exit code: [1-9]/

/** Error payload that must accompany a non-zero exit for `command_failed`. */
const FAILURE_PAYLOAD = /traceback \(most recent call last\)|error:|fatal:|unhandled|\bexception\b|\bthrow\b/

/**
 * A refusal/error banner starts the text. A document that merely QUOTES one has
 * something else in front of it ("PASS noise: ... sandbox: file access denied",
 * "notify.js:126:const DENIAL_TEXT = ..."), which is what keeps a printed log,
 * a grep of source or a listing from reading as a failure.
 */
const BANNER_STARTS = /^\s*(?:\[sandbox: |(?:error|fatal):|(?:eperm|eacces|errno 13)\b|[\w.-]+ : )/i

/** Result text larger than this is cut before regex work; excerpts are 400 chars anyway. */
const SCAN_LIMIT = 4000
/** First N characters kept as the human-readable excerpt. */
const EXCERPT_LIMIT = 400
/** The excerpt a chat notice shows; one readable line, never a dump. */
export const READABLE_LIMIT = 160

/**
 * Mojibake guard. A tool can hand over text whose UTF-8 bytes were decoded as
 * a single-byte code page, so `строки` arrives as `СЃС‚СЂРѕРєРё`. The observer
 * must not journal or announce that: the pattern is two or more consecutive
 * Cyrillic characters drawn from the CP1251/UTF-8 artefact alphabet (`Р`, `С`
 * followed by a continuation glyph). Real Russian almost never produces runs
 * like `СЃС‚`.
 */
const MOJIBAKE_RUN = /[РС][\u0400-\u045F\u0490-\u04FFЃЂ‚ѓ„…†‡]|[СР][\u0402-\u040F\u0452-\u045F]/
/** A Cyrillic letter pair that marks a mis-decoded byte sequence. */
const MOJIBAKE_PAIRS = /[РС](?:[\u0402-\u040F\u0452-\u045F]|Ѓ|‚|ѓ|„|…|†|‡)/g

/** Does the text look like UTF-8 read through a single-byte code page? */
export function looksLikeMojibake(text) {
  const value = String(text == null ? '' : text)
  if (value === '') return false
  const hits = value.match(MOJIBAKE_PAIRS)
  if (hits === null) return false
  // One pair can be a coincidence ("Р°" in a name); two or more is a mis-decode.
  if (hits.length >= 2) return true
  // A single pair plus the tell-tale box/control glyphs is still mojibake.
  return /[\u0402-\u040F\u0452-\u045F]/.test(value) && MOJIBAKE_RUN.test(value)
}

/**
 * Repair UTF-8 text that was decoded as windows-1251, when that is provably
 * what happened: re-encode to CP1251 bytes and decode as UTF-8. Returns the
 * input untouched when the result is not cleaner (a lossless no-op).
 */
export function repairMojibake(text) {
  const value = String(text == null ? '' : text)
  if (!looksLikeMojibake(value)) return value
  try {
    const bytes = []
    for (const char of value) {
      const code = char.codePointAt(0)
      if (code < 0x80) {
        bytes.push(code)
        continue
      }
      const byte = CP1251_REVERSE.get(char)
      // A character outside CP1251 means this is not a CP1251 mis-read.
      if (byte === undefined) return value
      bytes.push(byte)
    }
    const repaired = Buffer.from(bytes).toString('utf8')
    // Reject a repair that produced replacement characters: the guess was wrong.
    if (repaired.includes('\uFFFD')) return value
    return repaired
  } catch {
    return value
  }
}

/** CP1251 -> Unicode table for the bytes a mis-decoded UTF-8 sequence produces. */
const CP1251_REVERSE = (() => {
  const map = new Map()
  try {
    const decoder = new TextDecoder('windows-1251')
    for (let byte = 0x80; byte <= 0xff; byte += 1) {
      const char = decoder.decode(Uint8Array.from([byte]))
      if (char && char !== '\uFFFD' && !map.has(char)) map.set(char, byte)
    }
  } catch {
    // No windows-1251 decoder in this runtime: the guard stays a no-op.
  }
  return map
})()

/** Collapse all whitespace (including newlines) into single spaces. */
function oneLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
}

/** A table rule ("---- ----"), a bare separator or a fence: no content of its own. */
const SEPARATOR_LINE = /^\s*(?:[-=*_]{2,}\s*)+$|^\s*[-=*_]{3,}\s*$|^\s*`{3}/
/**
 * A table header row: two or more column titles that contain no sentence, no
 * colon and no digits ("Name Length", "Mode LastWriteTime Length"). A real
 * message has punctuation or a verb and is kept.
 */
const TABLE_HEADER_ROW = /^\s*(?:[A-Za-zА-Яа-яЁё][\w.-]*\s+){1,6}[A-Za-zА-Яа-яЁё][\w.-]*\s*$/
/** Column-count guard for TABLE_HEADER_ROW: a header has no long words. */
function looksLikeHeaderRow(line) {
  if (line.length > 60) return false
  if (/[:,.!?;]/.test(line) || /\d/.test(line)) return false
  if (!TABLE_HEADER_ROW.test(line)) return false
  return line.split(/\s+/).length >= 2
}

/** A "=== title ===" banner that only announces a section of a dump. */
const SECTION_BANNER = /^\s*===.*===\s*$/

/**
 * A line that reports success: a test harness line ("PASS target: ...", "ok 12
 * ...", "> PASS"), or a summary that counts zero problems. Such a line is never
 * the example of a failure, even when it contains the word "error" inside a
 * negation ("no match is a plain null, not an error").
 */
const SUCCESS_LINE = /^\s*(?:>+\s*)?(?:PASS|ok|✔|√)\b|^\s*\d+\s+(?:passed|ok)\b|\b0\s+(?:errors?|failed|failures|проблем|ошибок)\b/i

/** "error" said in a negation: the line mentions the word, not a failure. */
const NEGATED_ERROR = /\b(?:not|no|without)\s+an?\s+error\b|\bno\s+errors?\b|\bzero\s+errors?\b|\b0\s+errors?\b|не\s+ошибк|без\s+ошибок/i

/** Does this line carry a real error signature (and not a negated one)? */
function looksLikeErrorLine(line) {
  if (SUCCESS_LINE.test(line)) return false
  if (NEGATED_ERROR.test(line)) {
    // Only the negation is neutral: a line that also states a hard failure
    // ("no such file or directory: not an error? error: EPERM") stays an error.
    return /traceback|exception|commandnotfound|не распознано|отказано|eperm|eacces|errno|enoent/i.test(line)
  }
  return ERROR_SIGNATURE.test(line)
}

/** Cut at the last word boundary so the excerpt never ends mid-word. */
function cutAtWord(line, limit) {
  if (line.length <= limit) return line
  const head = line.slice(0, Math.max(0, limit - 1))
  const space = head.lastIndexOf(' ')
  // Only honour a boundary that keeps most of the text; else hard-cut.
  const kept = space > limit * 0.5 ? head.slice(0, space) : head
  return `${kept.trimEnd()}…`
}

/**
 * The line of a result that best describes what went wrong, for a chat notice.
 *
 * A raw dump is useless in a message: the first line of a printed test log is
 * "=== строки, начинающиеся с FAIL ===" and the first line of a listing is a
 * table header. Service lines (separators, table headers) are dropped and the
 * line that carries the error signature wins; the result is one readable line
 * of at most `limit` characters, cut on a word boundary.
 *
 * @param {string} text raw result text
 * @param {number} limit maximum length of the excerpt
 * @returns {string} one line, ≤ limit characters
 */
export function readableExcerpt(text, limit = READABLE_LIMIT) {
  const raw = repairMojibake(String(text == null ? '' : text))
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .filter((line) => !SEPARATOR_LINE.test(line) && !looksLikeHeaderRow(line))
  if (lines.length === 0) return cutAtWord(oneLine(raw), limit)
  // Prefer the first line that looks like an error; else the first real line
  // that is not a success line; else whatever is left.
  // A section banner ("=== title ===") only announces a dump, so it is used
  // solely when nothing else is left to show.
  const content = lines.filter((line) => !SECTION_BANNER.test(line))
  const pool = content.length > 0 ? content : lines
  const failures = pool.filter((line) => !SUCCESS_LINE.test(line))
  const informative = pool.find((line) => looksLikeErrorLine(line)) || failures[0] || pool[0]
  return cutAtWord(oneLine(informative), limit)
}

/** Cheap test for "this line says something went wrong". */
const ERROR_SIGNATURE = /sandbox|denied|eperm|eacces|errno|permission|not found|not recognized|не распознано|отказано|error|fatal|exception|traceback|fail|timeout|timed out|cannot|unable|refus/i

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
function isCommandFailure(haystack, original, exitCode = null) {
  // The harness-reported exit status is authoritative; otherwise the marker in
  // the text decides. Either way an error payload must follow.
  const failed = typeof exitCode === 'number' && Number.isFinite(exitCode) ? exitCode !== 0 : NONZERO_EXIT.test(haystack)
  if (!failed) return false
  if (looksLikeListing(original)) return false
  if (FAILURE_PAYLOAD.test(haystack)) return true
  // An explicit stderr banner with something after it also counts.
  const banner = original.indexOf('--- stderr ---')
  if (banner === -1) return false
  const rest = original.slice(banner + '--- stderr ---'.length).trim()
  return rest !== ''
}

/**
 * Exit status as a tri-state: `true` (failed), `false` (succeeded, known from a
 * reported `exitCode`), `null` (unknown — only the text is left to judge by).
 * A command that reported `exitCode: 0` is never a failure, whatever it printed.
 */
function exitFailed(exitCode, haystack) {
  if (typeof exitCode === 'number' && Number.isFinite(exitCode)) return exitCode !== 0
  if (NONZERO_EXIT.test(haystack)) return true
  return null
}

/**
 * Classify one observation.
 * @param {{ toolName?: string | null, text?: string, isError?: boolean, exitCode?: number | null }} input
 * @returns {{ category: string, severity: 'low' | 'medium' | 'high', reason: string } | null}
 */
export function classify(input) {
  const toolName = input && typeof input.toolName === 'string' && input.toolName !== '' ? input.toolName : null
  const isError = Boolean(input && input.isError)
  const exitCode = input && typeof input.exitCode === 'number' && Number.isFinite(input.exitCode) ? input.exitCode : null
  const original = String(input && input.text != null ? input.text : '').slice(0, SCAN_LIMIT)
  const text = oneLine(original)
  const haystack = text.toLowerCase()
  const isExec = toolName !== null && EXEC_TOOLS.has(toolName)
  const isDelegation = isDelegationTool(toolName)
  const isBilling = toolName !== null && toolName.startsWith('closerouter_')
  // Exec output is data unless the command itself failed. The exit status is the
  // one signal that separates a FAILED command from one that merely PRINTED a
  // word like "FAIL", "sandbox_denied" or "access denied".
  const failed = isExec ? exitFailed(exitCode, haystack) : null
  const execFailed = isExec && (isError || failed === true)
  // A command that provably succeeded (exitCode 0) is judged by nothing else.
  const execSucceeded = isExec && !isError && failed === false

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

  // (B2) A command whose exit status is 0 is not a failure: its output is output.
  if (execSucceeded) return null

  if (text === '') {
    return isError ? { category: 'tool_error', severity: 'low', reason: 'tool reported an empty error result' } : null
  }

  // (C) Hard signatures, highest priority first.
  for (const rule of RULES) {
    // Narrow scopes: a stall is all a delegation tool may report, billing is
    // all a closerouter_* tool may report; exec tools take every rule.
    if (!isExec && !(isDelegation && isStallRule(rule)) && !(isBilling && rule.category === 'budget')) continue
    if (!toolMatches(rule, toolName)) continue
    // A rule may accept any text once the harness flagged the call itself; a
    // flagged wait/delegation call is a stall whatever its payload says.
    const flagged = isError && rule.anyWhenError === true
    if (!flagged) {
      // A clean poll answer of a wait tool is not a stall, however it is spelled.
      if (isStallRule(rule) && !isExec && isBareWaitResult(original)) continue
      if (!rule.match.test(haystack)) continue
    }
    // An exec result is a failure on evidence. Without a non-zero exit, only a
    // bare banner at the START of the text still counts: a document that merely
    // quotes "access denied" or "command not found" is a printed log.
    if (isExec && !execFailed && !BANNER_STARTS.test(original)) continue
    return { category: rule.category, severity: rule.severity, reason: rule.reason }
  }

  // A non-zero exit without a more specific signature is still a failed command,
  // but only with a real error payload: "exit code 1" alone (or a listing that
  // ends with it) is not evidence that anything broke.
  if (isExec && isCommandFailure(haystack, original, exitCode)) {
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
    'Писать только в рабочую область сессии; для путей вне неё заранее менять политику файлов или просить пользователя о доступе — не повторять тот же путь после отказа. Отказ из-за именованных каналов (signal pipe, Win32 error 5) лечится расширением прав (sandbox_permissions: danger-full-access), а не повтором того же вызова.',
  command_missing:
    'Не вызывать отсутствующую команду: проверить её наличие (Get-Command/where) или использовать встроенный инструмент; путь/имя команды держать в конфиге.',
  command_failed:
    'Исправить причину из stderr (код возврата, аргументы, каталог), а не перезапускать ту же команду. Для run_script помнить: код исполняется как ESM — нужен import / await import(...), а не require(...).',
  config_error:
    'Проверить пресеты агентов и модели в cordis.patch.yml: дубликаты id, существование модели, наличие модуля в зависимостях.',
  budget:
    'Остановить дорогие шаги и спросить пользователя о пополнении; не повторять вызов при 402/429, уменьшить размер задачи.',
  subagent_stall:
    '{"timedOut":true} от wait_agent — штатный ответ, а не залипание: реальный признак сбоя — isError или текст о том, что субагент не завершился. Не ждать бесконечно: уменьшить объём задачи, разбить её на части и забирать результат через job_output вместо повторного wait.',
  tool_error:
    'Проверить аргументы вызова инструмента по его схеме; при повторной ошибке переходить на другой инструмент.',
  agent_error:
    'Смотреть сообщение агента целиком и его настройки (персона, инструменты); при повторной ошибке делегировать задачу другому агенту.',
}

/* ------------------------------------------------------ solutions registry */

/** Directory of the solution registry, next to the plugin in the workspace. */
export const SOLUTIONS_DIR = 'dsh-solutions'
/** Machine-readable registry of confirmed fixes, keyed by symptom. */
export const SOLUTIONS_FILE = 'solutions.json'
/** Text scanned for a symptom (characters); matches classify's own cap. */
const SOLUTIONS_SCAN_LIMIT = 2000

function solutionsBuiltin(id) {
  const proc = globalThis.process
  if (proc && typeof proc.getBuiltinModule === 'function') return proc.getBuiltinModule(id)
  throw new Error(`cannot load node builtin '${id}' (process.getBuiltinModule unavailable)`)
}

/**
 * The registry path: `$DSH_SOLUTIONS_FILE` when set, otherwise
 * `<workspace>/dsh-solutions/solutions.json`. The workspace is the parent of
 * this plugin directory, which also makes a copy of the plugin self-contained.
 * Never throws: an unknown location just means "no registry".
 */
export function solutionsFile() {
  try {
    const env = globalThis.process && globalThis.process.env ? globalThis.process.env : {}
    if (typeof env.DSH_SOLUTIONS_FILE === 'string' && env.DSH_SOLUTIONS_FILE.trim() !== '') {
      return solutionsBuiltin('path').resolve(env.DSH_SOLUTIONS_FILE)
    }
    const url = import.meta.url
    const here = url.startsWith('file:') ? solutionsBuiltin('url').fileURLToPath(url) : ''
    if (here === '') return null
    const p = solutionsBuiltin('path')
    return p.join(p.dirname(p.dirname(here)), SOLUTIONS_DIR, SOLUTIONS_FILE)
  } catch {
    return null
  }
}

/** Parse one registry entry; null when the shape is unusable. */
function normalizeSolution(entry) {
  if (!entry || typeof entry !== 'object') return null
  if (typeof entry.match !== 'string' || entry.match === '') return null
  if (typeof entry.solution !== 'string' || entry.solution === '') return null
  let pattern
  try {
    pattern = new RegExp(entry.match, 'i')
  } catch {
    return null
  }
  const tools = Array.isArray(entry.tools) ? entry.tools.filter((tool) => typeof tool === 'string' && tool !== '') : []
  return {
    id: typeof entry.id === 'string' && entry.id !== '' ? entry.id : entry.match,
    pattern,
    tools,
    category: typeof entry.category === 'string' ? entry.category : '',
    symptom: typeof entry.symptom === 'string' ? entry.symptom : '',
    solution: entry.solution,
    confirmedAt: typeof entry.confirmedAt === 'string' ? entry.confirmedAt : '',
    source: typeof entry.source === 'string' ? entry.source : '',
  }
}

/** Compiled registry, cached per resolved path; a missing file caches "none". */
let solutionsCache = { file: null, entries: [] }

/**
 * Read and compile the solution registry. Never throws: a missing, unreadable
 * or corrupt file simply yields an empty list, so the caller falls back to the
 * category table. Deterministic: the first matching entry in file order wins.
 *
 * @returns {Array<{ id: string, pattern: RegExp, tools: string[], category: string, symptom: string, solution: string, confirmedAt: string, source: string }>}
 */
export function loadSolutions() {
  const file = solutionsFile()
  if (file === null) return []
  if (solutionsCache.file === file) return solutionsCache.entries
  let entries = []
  try {
    const raw = solutionsBuiltin('fs').readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      entries = parsed.map(normalizeSolution).filter((entry) => entry !== null)
    }
  } catch {
    // Absent or corrupt registry: the category table is the answer.
    entries = []
  }
  solutionsCache = { file, entries }
  return entries
}

/** Drop the cached registry (tests, or after the file was edited). */
export function resetSolutionsCache() {
  solutionsCache = { file: null, entries: [] }
}

/**
 * A confirmed fix for this exact symptom, or null.
 *
 * A record matches when its regex is found in the tool output AND its `tools`
 * list is empty (any tool) or names the tool that produced the output.
 *
 * @param {string} text tool output
 * @param {string | null} [toolName] tool that produced it
 * @returns {object | null}
 */
export function matchSolution(text, toolName) {
  const haystack = String(text == null ? '' : text).slice(0, SOLUTIONS_SCAN_LIMIT)
  if (haystack === '') return null
  const tool = typeof toolName === 'string' && toolName !== '' ? toolName : null
  for (const entry of loadSolutions()) {
    if (entry.tools.length > 0 && (tool === null || !entry.tools.includes(tool))) continue
    if (entry.pattern.test(haystack)) return entry
  }
  return null
}

/** Severity ordering, exported for the aggregate store. */
export const SEVERITY_RANK = { low: 1, medium: 2, high: 3 }

/** Maximum of two severities. */
export function maxSeverity(a, b) {
  return (SEVERITY_RANK[b] || 0) > (SEVERITY_RANK[a] || 0) ? b : a
}

export { excerptOf, oneLine, RULES }
