/**
 * Tests for the `wait_agent` timeout guard. Plain node, no dependencies:
 *   node wait-timeout-guard/wait-timeout-guard.test.js
 */

const { DEFAULT_MAX_WAIT_TIMEOUT_MS, checkWaitTimeout } = require('./wait-timeout-guard.js')

let passed = 0
let failed = 0

function ok(name, condition) {
  if (condition) {
    passed += 1
    console.log(`ok   ${name}`)
  } else {
    failed += 1
    console.log(`FAIL ${name}`)
  }
}

function waitCall(timeoutMs) {
  const args = timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }
  return { name: 'wait_agent', arguments: args, agent: { id: 'agent-1' }, signal: undefined }
}

function allows(name, exec, maxMs) {
  const verdict = maxMs === undefined ? checkWaitTimeout(exec) : checkWaitTimeout(exec, maxMs)
  ok(`${name} → allow`, verdict === null)
  return verdict
}

function denies(name, exec, maxMs) {
  const verdict = maxMs === undefined ? checkWaitTimeout(exec) : checkWaitTimeout(exec, maxMs)
  ok(`${name} → deny`, verdict !== null && verdict !== undefined && verdict.kind === 'deny')
  return verdict
}

// ---- default limit ------------------------------------------------------
ok('DEFAULT_MAX_WAIT_TIMEOUT_MS is 60000', DEFAULT_MAX_WAIT_TIMEOUT_MS === 60000)

// ---- numeric timeouts ---------------------------------------------------
denies('timeout_ms=3600000', waitCall(3600000))
denies('timeout_ms=60001', waitCall(60001))
allows('timeout_ms=60000', waitCall(60000))
allows('timeout_ms=30000', waitCall(30000))
allows('timeout_ms absent', waitCall(undefined))

// ---- arguments as JSON text --------------------------------------------
denies('arguments is JSON string {"timeout_ms":900000}', {
  name: 'wait_agent',
  arguments: '{"timeout_ms":900000}',
})
allows('arguments is garbage string', { name: 'wait_agent', arguments: 'not json at all' })
allows('arguments is JSON array', { name: 'wait_agent', arguments: '[1,2,3]' })
allows('arguments missing', { name: 'wait_agent' })

// ---- string and odd values ---------------------------------------------
denies('timeout_ms="900000" (string)', waitCall('900000'))
allows('timeout_ms="abc"', waitCall('abc'))
allows('timeout_ms=-1', waitCall(-1))
allows('timeout_ms=null', waitCall(null))
allows('timeout_ms=NaN', waitCall(Number.NaN))
allows('timeout_ms=Infinity', waitCall(Number.POSITIVE_INFINITY))

// ---- other tools and empty exec ----------------------------------------
allows('other tool pwsh with timeout_ms=3600000', { name: 'pwsh', arguments: { timeout_ms: 3600000 } })
allows('exec=null', null)
allows('exec=undefined', undefined)

// ---- explicit limit argument -------------------------------------------
denies('limit argument 1000 with timeout_ms=5000', waitCall(5000), 1000)
allows('invalid limit argument falls back to default', waitCall(30000), Number.NaN)

// ---- verdict shape ------------------------------------------------------
const verdict = checkWaitTimeout(waitCall(3600000))
ok('info.code === WAIT_TIMEOUT_TOO_LARGE', verdict !== null && verdict.info !== undefined && verdict.info.code === 'WAIT_TIMEOUT_TOO_LARGE')
ok('info.name === WaitTimeoutTooLargeError', verdict !== null && verdict.info !== undefined && verdict.info.name === 'WaitTimeoutTooLargeError')
ok('info.requestedMs / info.maxMs', verdict !== null && verdict.info !== undefined && verdict.info.requestedMs === 3600000 && verdict.info.maxMs === 60000)
ok(
  'reason is a non-empty string shorter than 300 chars',
  verdict !== null && typeof verdict.reason === 'string' && verdict.reason.length > 0 && verdict.reason.length < 300,
)

// ---- reason wording ------------------------------------------------------
const reason = verdict === null ? '' : verdict.reason
ok('reason names the requested value 3600000', reason.includes('3600000'))
ok('reason names the limit value 60000', reason.includes('60000'))
ok('reason names wait_agent', reason.includes('wait_agent'))
ok('reason tells the model to end the turn', reason.includes('заверши ход'))
ok('reason does not invite a retry with a smaller timeout', !reason.includes('или вызови') && !reason.includes('повтори'))

// The reason must name both numbers whatever the limit is.
const customReason = checkWaitTimeout(waitCall(900000), 1000)?.reason ?? ''
ok(
  'custom-limit reason names 900000 and 1000',
  customReason.includes('900000') && customReason.includes('1000') && customReason.includes('заверши ход'),
)

// ---- summary ------------------------------------------------------------
console.log(`\n${passed} passed, ${failed} failed, ${passed + failed} total`)
process.exitCode = failed === 0 ? 0 : 1
