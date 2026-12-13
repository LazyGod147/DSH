/**
 * Mechanical guard for `wait_agent` timeouts.
 *
 * A long blocking wait burns a whole turn for nothing: the runtime already
 * delivers the subagent completion notice on its own, so the model should end
 * its turn instead of sitting in `wait_agent` for minutes.
 *
 * The seam (`tools/pre-execute`) cannot rewrite arguments, so the only lever is
 * a deny verdict. This module is pure: no DSH imports, no I/O, no globals.
 */

/** Refuse `wait_agent` calls asking for more than this. */
const DEFAULT_MAX_WAIT_TIMEOUT_MS = 60000

/** The argument that carries the requested wait, in milliseconds. */
const TIMEOUT_KEY = 'timeout_ms'

/**
 * Read the arguments object of a tool call. Harnesses may hand it over either
 * as an object or as an already serialized JSON string.
 * @returns {Record<string, unknown> | null} null when the arguments are unusable
 */
function argumentsOf(exec) {
  const args = exec?.arguments
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) return args
  if (typeof args === 'string' && args !== '') {
    try {
      const parsed = JSON.parse(args)
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

/**
 * Keep a pending `wait_agent` call within a sane blocking budget.
 * @param {{ name?: string, arguments?: unknown } | null | undefined} exec tool call seen by the seam
 * @param {number} [maxTimeoutMs] largest allowed wait; falls back to the default when not a positive finite number
 * @returns {null | { kind: 'deny', reason: string, info: Record<string, unknown> }} null when the call may proceed
 */
function checkWaitTimeout(exec, maxTimeoutMs = DEFAULT_MAX_WAIT_TIMEOUT_MS) {
  if (exec === null || exec === undefined || exec.name !== 'wait_agent') return null

  const maxMs = typeof maxTimeoutMs === 'number' && Number.isFinite(maxTimeoutMs) && maxTimeoutMs > 0
    ? maxTimeoutMs
    : DEFAULT_MAX_WAIT_TIMEOUT_MS

  const args = argumentsOf(exec)
  if (args === null) return null
  // An absent timeout uses the tool's own 30000 ms default, which is safe.
  if (args[TIMEOUT_KEY] === undefined || args[TIMEOUT_KEY] === null) return null

  const requestedMs = Number(args[TIMEOUT_KEY])
  // Unparseable, non-finite or negative values are left to the tool's own validation.
  if (!Number.isFinite(requestedMs) || requestedMs < 0) return null
  if (requestedMs <= maxMs) return null

  return {
    kind: 'deny',
    reason: `Ожидание ${requestedMs} мс превышает лимит ${maxMs} мс для wait_agent: не жди внутри инструмента — заверши ход, рантайм сам пришлёт уведомление о завершении субагента (timeout_ms не должен превышать ${maxMs} мс).`,
    info: {
      name: 'WaitTimeoutTooLargeError',
      code: 'WAIT_TIMEOUT_TOO_LARGE',
      requestedMs,
      maxMs,
    },
  }
}

module.exports = { DEFAULT_MAX_WAIT_TIMEOUT_MS, checkWaitTimeout }
