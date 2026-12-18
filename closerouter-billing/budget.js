/**
 * Per-task spend brake: a hard dollar cap for one task (the work between two
 * user messages). This module stays free of DSH imports so bare node can test
 * the decision and the settings file without a harness.
 *
 * The gateway reports only the lifetime figure (`total_usage` on `/credits`), so
 * a task is measured as a delta: lifetime spend now minus lifetime spend when
 * the task started.
 */

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

function builtin(id) {
  const proc = globalThis.process
  if (proc && typeof proc.getBuiltinModule === 'function') return proc.getBuiltinModule(id)
  return createRequire(import.meta.url)(id)
}

const fs = () => builtin('node:fs')

/** Settings file kept next to the plugin sources. */
export const CONFIG_FILE = 'budget.config.json'
/** Default per-task cap in USD; 0 = brake off. Mirrors `cordis.patch.yml` and `index.js`. */
export const DEFAULT_TASK_LIMIT_USD = 0
/** `source.summary` of a delivered notice is cut by the session format at 120 characters. */
export const SUMMARY_LIMIT = 120
/** `source.kind` must stay in the registered MessageSourceMap. */
export const SOURCE_KIND = 'schedule'
export const SOURCE_FORM = 'notice'

/** Directory holding this module; the settings file lives beside it. */
export const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

/** Path of the settings file, `budget.config.json` by default. */
export function configPath(dir = PLUGIN_DIR) {
  return join(dir, CONFIG_FILE)
}

/** True for a usable cap: a finite number above zero. Zero and below disable the brake. */
export function isActiveLimit(limitUsd) {
  return typeof limitUsd === 'number' && Number.isFinite(limitUsd) && limitUsd > 0
}

/**
 * The one tool that must stay reachable while the brake is down: it is the
 * documented way out (raise the cap, or turn the brake off).
 */
export const ESCAPE_TOOL = 'closerouter_budget'

/**
 * Whether one tool call may run under the brake. Pure: the escape hatch stays
 * open even when the cap is spent, so the promised exit is a real exit.
 */
export function decideToolAccess({ toolName, over, spentUsd, limitUsd } = {}) {
  if (toolName === ESCAPE_TOOL) return { allow: true }
  if (over !== true) return { allow: true }
  return {
    allow: false,
    denyReason: `Per-task budget exhausted: ${usd(spentUsd)} spent against the ${usd(limitUsd)} cap. Stop and ask the user to raise the cap with ${ESCAPE_TOOL}, or send a new request to start a fresh task.`,
  }
}

/**
 * Whether the brake may cancel the turn right now. One cancel and one notice
 * per turn: a cap change re-opens the tools but never re-fires the cancel.
 */
export function shouldCancelNow({ over, alreadyStopped, cancelledThisTurn } = {}) {
  if (over !== true) return false
  if (alreadyStopped === true) return false
  if (cancelledThisTurn === true) return false
  return true
}

/**
 * True only for a genuine human prompt. `MessageSourceMap` also declares
 * `user-rpc` / `retry-rpc` (both `kind: 'user'`) and the `schedule`/`notice`
 * producer; neither may reset a task baseline, or a transport retry would zero
 * the accounting of the task it belongs to.
 */
export function isUserPromptSource(source) {
  if (source === null || source === undefined || typeof source !== 'object') return false
  if (source.kind !== 'user') return false
  // A declared context form means synthetic context, not a human prompt.
  if (source.form !== undefined && source.form !== null) return false
  // Transport identities: an rpc request or an rpc retry of one.
  if (source.rpcId !== undefined && source.rpcId !== null) return false
  return true
}

/** True when the claimed batch carries a genuine human prompt. */
export function startsNewTask(messages) {
  if (!Array.isArray(messages)) return false
  for (const message of messages) {
    if (message === null || message === undefined || typeof message !== 'object') continue
    if (isUserPromptSource(message.source)) return true
  }
  return false
}

/** Text of the last genuine user prompt in the batch, used as the task label. */
export function taskLabelOf(messages) {
  if (!Array.isArray(messages)) return ''
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === null || message === undefined || typeof message !== 'object') continue
    if (!isUserPromptSource(message.source)) continue
    const content = Array.isArray(message.content) ? message.content : []
    let text = ''
    for (const block of content) {
      if (block !== null && block !== undefined && block.type === 'text' && typeof block.text === 'string') {
        text += `${block.text} `
      }
    }
    return clip(text.replace(/\s+/g, ' ').trim(), 60)
  }
  return ''
}

/**
 * The one decision the brake makes. Pure: no I/O, no state.
 *
 * Fail-open by construction — an unknown spend (`null`, `undefined`, `NaN`) is
 * not "over the limit", so a billing read failure never stops work.
 */
export function decideTaskBudget({ spentUsd, limitUsd, alreadyStopped, spendUnknown, cancelledThisTurn } = {}) {
  const unknown = typeof spentUsd !== 'number' || !Number.isFinite(spentUsd)
  if (!isActiveLimit(limitUsd)) {
    return { over: false, shouldStopNow: false, spendUnknown: spendUnknown === true || unknown }
  }
  if (unknown) return { over: false, shouldStopNow: false, spendUnknown: true }
  // At the limit counts as over: the cap is a ceiling, not a target.
  const over = spentUsd >= limitUsd
  const shouldStopNow = shouldCancelNow({ over, alreadyStopped, cancelledThisTurn })
  // `spendUnknown` reports a stale baseline: an earlier read failed, so this
  // delta may be short by whatever the failed read missed.
  return { over, shouldStopNow, spendUnknown: spendUnknown === true }
}

/** USD with enough decimals to tell 0.5 from 0.501. */
function usd(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'н/д'
  return `$${value.toFixed(4)}`
}

/** Cap one string at `limit` characters, adding an ellipsis. */
export function clip(text, limit = SUMMARY_LIMIT) {
  const value = typeof text === 'string' ? text : String(text == null ? '' : text)
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 1))}…`
}

/** Collapse whitespace so a summary stays one line. */
function oneLine(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
}

/**
 * The notice text plus the bounded one-line summary for `source.summary`.
 * `text` is model-facing and unbounded; `summary` never exceeds 120 characters.
 */
export function formatBudgetNotice({ spentUsd, limitUsd, taskLabel } = {}) {
  const label = typeof taskLabel === 'string' && taskLabel !== '' ? oneLine(taskLabel) : ''
  const who = label === '' ? '' : ` «${clip(label, 40)}»`
  const spent = usd(spentUsd)
  const limit = usd(limitUsd)
  const summary = clip(`Бюджет задачи${who} исчерпан: потрачено ${spent} при лимите ${limit}. Ход остановлен.`)
  const text = [
    `⛔ Бюджетный тормоз CloseRouter: лимит на задачу исчерпан.`,
    `Потрачено ${spent} при лимите ${limit}${who === '' ? '' : ` (задача${who})`}.`,
    'Текущий ход прерван, новые обращения к модели заблокированы до нового сообщения пользователя.',
    'Чтобы продолжить: попроси пользователя поднять лимит (инструмент closerouter_budget с limit_usd) или напиши новый запрос — он начнёт новую задачу с нулевым расходом.',
  ].join('\n')
  return { text, summary }
}

/** Settings as the tool and the brake read them. */
export function emptyConfig() {
  return { taskLimitUsd: DEFAULT_TASK_LIMIT_USD }
}

/**
 * Read `budget.config.json`. A missing or corrupt file falls back to the
 * default cap; a non-positive value is kept as-is, because zero means "off".
 */
export function loadConfig(dir = PLUGIN_DIR) {
  let raw
  try {
    raw = fs().readFileSync(configPath(dir), 'utf8')
  } catch {
    return emptyConfig()
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return emptyConfig()
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyConfig()
  const limit = parsed.taskLimitUsd
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return emptyConfig()
  return { taskLimitUsd: limit }
}

/** Persist the cap atomically: temp file first, then rename. */
export function saveConfig(config, dir = PLUGIN_DIR) {
  const limit = typeof config?.taskLimitUsd === 'number' && Number.isFinite(config.taskLimitUsd)
    ? config.taskLimitUsd
    : DEFAULT_TASK_LIMIT_USD
  const payload = { taskLimitUsd: limit }
  const target = configPath(dir)
  const tmp = `${target}.tmp`
  fs().mkdirSync(dir, { recursive: true })
  fs().writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  fs().renameSync(tmp, target)
  return payload
}

/**
 * A `loadConfig` reader that only touches the disk when the file's mtime or
 * size changed. The brake reads the cap on every pre-step and pre-execute, so
 * the hot path must not stat-and-parse a JSON file each time.
 */
export function createConfigReader(dir = PLUGIN_DIR) {
  let stamp
  let cached = emptyConfig()
  return function readConfig() {
    let next
    try {
      const stat = fs().statSync(configPath(dir))
      next = `${stat.mtimeMs}:${stat.size}`
    } catch {
      // No file: the default cap, cached until a file appears.
      next = 'absent'
    }
    if (next === stamp) return cached
    stamp = next
    cached = loadConfig(dir)
    return cached
  }
}

/**
 * Task ledger. A task starts with a fresh baseline, so spend is always
 * `totalUsageUsd - baselineUsd`; `stopped` keeps the brake to one stop and one
 * notice per task.
 */
export function createTaskLedger() {
  let current
  return {
    /** Open a new task. A `undefined` baseline means "spend unknown for now". */
    start(label, baselineUsd) {
      current = {
        id: (current?.id ?? 0) + 1,
        label,
        baselineUsd: typeof baselineUsd === 'number' && Number.isFinite(baselineUsd) ? baselineUsd : undefined,
        startedAt: Date.now(),
        stopped: false,
        cancelledThisTurn: false,
        spendUnknown: baselineUsd === undefined,
      }
      return current
    },
    /** The open task, or undefined before the first start. */
    get current() {
      return current
    },
    /** Spend of the open task, or null when either side of the delta is unknown. */
    spentUsd(totalUsageUsd) {
      if (current === undefined) return null
      if (current.baselineUsd === undefined) return null
      if (typeof totalUsageUsd !== 'number' || !Number.isFinite(totalUsageUsd)) return null
      return Math.max(0, totalUsageUsd - current.baselineUsd)
    },
    /** Remember that the billing read failed; the ledger stays fail-open. */
    markSpendUnknown() {
      if (current !== undefined) current.spendUnknown = true
    },
    /** Claim the single stop of this task; false when it was already claimed. */
    claimStop() {
      if (current === undefined || current.stopped) return false
      current.stopped = true
      return true
    },
    /** Claim the single cancel of this turn; false when this turn already cancelled. */
    claimCancel() {
      if (current === undefined || current.cancelledThisTurn) return false
      current.cancelledThisTurn = true
      return true
    },
    /**
     * Re-open the brake after a cap change: the tools may block again, but the
     * cancel of this turn stays spent, so the notice is not repeated.
     */
    rearm() {
      if (current !== undefined) current.stopped = false
    },
  }
}
