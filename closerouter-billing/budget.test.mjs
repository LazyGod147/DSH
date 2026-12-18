/**
 * Contract tests for the per-task spend brake. No network, no DSH: the pure
 * decision, the notice formatter, and the settings file are exercised directly.
 *
 * Run: node closerouter-billing/budget.test.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_TASK_LIMIT_USD,
  ESCAPE_TOOL,
  SUMMARY_LIMIT,
  configPath,
  createConfigReader,
  createTaskLedger,
  decideTaskBudget,
  decideToolAccess,
  formatBudgetNotice,
  isActiveLimit,
  loadConfig,
  saveConfig,
  shouldCancelNow,
  startsNewTask,
  taskLabelOf,
} from './budget.js'

let passed = 0
const failures = []

function test(label, fn) {
  try {
    fn()
    passed += 1
  } catch (error) {
    failures.push(`${label}: ${error.message.split('\n')[0]}`)
  }
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'closerouter-budget-'))
}

// ---- 1. below the limit -------------------------------------------------
test('spend below the limit does not stop', () => {
  const verdict = decideTaskBudget({ spentUsd: 0.12, limitUsd: 0.5, alreadyStopped: false })
  assert.equal(verdict.over, false)
  assert.equal(verdict.shouldStopNow, false)
  // Just under the cap is still under it.
  assert.deepEqual(decideTaskBudget({ spentUsd: 0.4999, limitUsd: 0.5, alreadyStopped: false }), {
    over: false,
    shouldStopNow: false,
    spendUnknown: false,
  })
})

// ---- 2. at and above the limit ------------------------------------------
test('exactly at the limit is over and stops now', () => {
  assert.deepEqual(decideTaskBudget({ spentUsd: 0.5, limitUsd: 0.5, alreadyStopped: false }), {
    over: true,
    shouldStopNow: true,
    spendUnknown: false,
  })
})

test('above the limit is over and stops now', () => {
  assert.deepEqual(decideTaskBudget({ spentUsd: 0.83, limitUsd: 0.5, alreadyStopped: false }), {
    over: true,
    shouldStopNow: true,
    spendUnknown: false,
  })
})

// ---- 3. no spam after the stop ------------------------------------------
test('a repeated check after the stop does not stop again', () => {
  const verdict = decideTaskBudget({ spentUsd: 0.9, limitUsd: 0.5, alreadyStopped: true })
  assert.equal(verdict.over, true, 'still over the cap')
  assert.equal(verdict.shouldStopNow, false, 'the stop and the notice happen once per task')

  const ledger = createTaskLedger()
  ledger.start('task', 10)
  assert.equal(ledger.claimStop(), true, 'the first claim wins')
  assert.equal(ledger.claimStop(), false, 'the second claim is refused')
  const again = decideTaskBudget({ spentUsd: 1.5, limitUsd: 0.5, alreadyStopped: ledger.current.stopped })
  assert.equal(again.shouldStopNow, false)
})

// ---- 4. limit 0 turns the brake off -------------------------------------
test('a zero or negative limit disables the brake', () => {
  for (const limitUsd of [0, -1, -0.5]) {
    assert.equal(isActiveLimit(limitUsd), false)
    assert.deepEqual(decideTaskBudget({ spentUsd: 99, limitUsd, alreadyStopped: false }), {
      over: false,
      shouldStopNow: false,
      spendUnknown: false,
    })
  }
  // A positive limit is active.
  assert.equal(isActiveLimit(0.5), true)
})

// ---- 5. the notice ------------------------------------------------------
test('the notice carries both amounts and a summary within 120 characters', () => {
  const notice = formatBudgetNotice({ spentUsd: 0.5123, limitUsd: 0.5, taskLabel: 'рефакторинг плагина' })
  assert.equal(typeof notice.text, 'string')
  assert.equal(typeof notice.summary, 'string')
  assert.match(notice.text, /\$0\.5123/)
  assert.match(notice.text, /\$0\.5000/)
  assert.match(notice.summary, /\$0\.5123/)
  assert.match(notice.summary, /\$0\.5000/)
  assert.match(notice.text, /рефакторинг плагина/)
  assert.ok(notice.summary.length <= SUMMARY_LIMIT, `summary is ${notice.summary.length} characters`)

  // A very long label must not push the summary over the bound.
  const long = formatBudgetNotice({ spentUsd: 1.2345, limitUsd: 0.5, taskLabel: 'x'.repeat(500) })
  assert.ok(long.summary.length <= SUMMARY_LIMIT, `long-label summary is ${long.summary.length} characters`)
  assert.equal(long.summary.includes('\n'), false, 'the summary stays one line')

  // Unknown amounts are still rendered as readable text, never "NaN".
  const unknown = formatBudgetNotice({ spentUsd: null, limitUsd: 0.5 })
  assert.equal(unknown.text.includes('NaN'), false)
  assert.equal(unknown.summary.includes('NaN'), false)
  assert.ok(unknown.summary.length <= SUMMARY_LIMIT)
})

// ---- 6. the settings file ----------------------------------------------
test('the settings file round-trips and defaults to 0 (brake off) when absent', () => {
  const dir = tempDir()
  try {
    assert.equal(loadConfig(dir).taskLimitUsd, 0, 'a missing file yields the default: brake off')
    assert.equal(DEFAULT_TASK_LIMIT_USD, 0)
    assert.equal(isActiveLimit(DEFAULT_TASK_LIMIT_USD), false, 'the default cap does not stop work')
    assert.equal(decideTaskBudget({ spentUsd: 99, limitUsd: DEFAULT_TASK_LIMIT_USD }).over, false)

    const saved = saveConfig({ taskLimitUsd: 1.25 }, dir)
    assert.equal(saved.taskLimitUsd, 1.25)
    assert.equal(loadConfig(dir).taskLimitUsd, 1.25, 'the written cap reads back')
    assert.equal(JSON.parse(readFileSync(configPath(dir), 'utf8')).taskLimitUsd, 1.25)

    // Zero is a real value ("brake off"), not a fallback to the default.
    saveConfig({ taskLimitUsd: 0 }, dir)
    assert.equal(loadConfig(dir).taskLimitUsd, 0)

    // A corrupt file is not a crash.
    writeFileSync(configPath(dir), '{ not json', 'utf8')
    assert.equal(loadConfig(dir).taskLimitUsd, DEFAULT_TASK_LIMIT_USD)

    // Neither is a payload without a usable number.
    writeFileSync(configPath(dir), JSON.stringify({ taskLimitUsd: 'lots' }), 'utf8')
    assert.equal(loadConfig(dir).taskLimitUsd, DEFAULT_TASK_LIMIT_USD)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- 7. fail-open on an unknown spend ----------------------------------
test('an unknown spend never stops the task', () => {
  for (const spentUsd of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, '0.9']) {
    const verdict = decideTaskBudget({ spentUsd, limitUsd: 0.5, alreadyStopped: false })
    assert.equal(verdict.over, false, `spentUsd=${String(spentUsd)} must not be over`)
    assert.equal(verdict.shouldStopNow, false)
    assert.equal(verdict.spendUnknown, true, 'an unknown spend is reported as such')
  }
  assert.deepEqual(decideTaskBudget(), { over: false, shouldStopNow: false, spendUnknown: true })

  // A stale baseline (an earlier failed read) is flagged even when the delta
  // itself looks fine, so the caller can tell a partial figure from a full one.
  assert.equal(decideTaskBudget({ spentUsd: 0.1, limitUsd: 0.5, spendUnknown: true }).spendUnknown, true)
  assert.equal(decideTaskBudget({ spentUsd: 0.1, limitUsd: 0.5, spendUnknown: false }).spendUnknown, false)

  // The ledger reports null while the baseline or the reading is missing.
  const ledger = createTaskLedger()
  assert.equal(ledger.spentUsd(12), null, 'no open task, no spend')
  ledger.start('task', undefined)
  assert.equal(ledger.spentUsd(12), null, 'an unknown baseline keeps the delta unknown')
  ledger.markSpendUnknown()
  assert.equal(ledger.spentUsd(12), null)
  ledger.start('task-2', 10)
  assert.equal(ledger.spentUsd(undefined), null, 'an unknown reading keeps the delta unknown')
  assert.equal(ledger.spentUsd(10.25), 0.25)
  // A gateway that reports less than the baseline must not go negative.
  assert.equal(ledger.spentUsd(9), 0)
})

// ---- 8. the escape hatch stays open ------------------------------------
test('the budget tool is reachable while every other tool is denied', () => {
  const over = { over: true, spentUsd: 0.75, limitUsd: 0.5 }

  // The documented way out must actually work, or the brake is a trap.
  assert.deepEqual(decideToolAccess({ toolName: ESCAPE_TOOL, ...over }), { allow: true })

  // Every other tool is denied, with a reason naming the escape hatch.
  for (const toolName of ['bash', 'write', 'subagent', 'closerouter_billing', undefined]) {
    const access = decideToolAccess({ toolName, ...over })
    assert.equal(access.allow, false, `${String(toolName)} must be denied while over the cap`)
    assert.equal(typeof access.denyReason, 'string')
    assert.match(access.denyReason, /\$0\.7500/)
    assert.match(access.denyReason, /\$0\.5000/)
    assert.ok(access.denyReason.includes(ESCAPE_TOOL), 'the denial must name the escape hatch')
  }

  // Under the cap nothing is blocked, the escape tool included.
  for (const toolName of ['bash', ESCAPE_TOOL]) {
    assert.deepEqual(decideToolAccess({ toolName, over: false, spentUsd: 0.1, limitUsd: 0.5 }), { allow: true })
  }
  // Fail-open: an unknown verdict is not a denial.
  assert.deepEqual(decideToolAccess({ toolName: 'bash' }), { allow: true })
})

// ---- 9. one cancel per turn --------------------------------------------
test('a cap change does not cancel the turn a second time', () => {
  // First trip: over the cap, nothing spent yet.
  assert.equal(shouldCancelNow({ over: true, alreadyStopped: false, cancelledThisTurn: false }), true)

  const ledger = createTaskLedger()
  ledger.start('task', 10)
  assert.equal(ledger.claimStop(), true)
  assert.equal(ledger.claimCancel(), true)

  // The tool raises the cap mid-turn: the stop is re-armed, the cancel is not.
  ledger.rearm()
  assert.equal(ledger.current.stopped, false, 'the stop is re-armed so tools may block again')
  assert.equal(ledger.current.cancelledThisTurn, true, 'this turn already cancelled')
  assert.equal(
    shouldCancelNow({ over: true, alreadyStopped: false, cancelledThisTurn: true }),
    false,
    'no second cancel in the same turn',
  )
  assert.equal(ledger.claimCancel(), false, 'the ledger refuses the second cancel')
  // And the decision the hook actually makes agrees.
  assert.equal(
    decideTaskBudget({ spentUsd: 1, limitUsd: 0.5, alreadyStopped: false, cancelledThisTurn: true }).shouldStopNow,
    false,
  )

  // A new task (a fresh user message) cancels again.
  ledger.start('next task', 20)
  assert.equal(ledger.current.cancelledThisTurn, false)
  assert.equal(ledger.current.stopped, false)
  assert.equal(shouldCancelNow({ over: true, alreadyStopped: false, cancelledThisTurn: false }), true)
  assert.equal(ledger.claimCancel(), true, 'a new task may cancel again')

  // Under the cap there is nothing to cancel.
  assert.equal(shouldCancelNow({ over: false, alreadyStopped: false, cancelledThisTurn: false }), false)
})

// ---- 10. only a genuine prompt opens a task ----------------------------
test('rpc, retry and notice messages do not start a new task', () => {
  const message = (source) => ({ id: 'm', role: 'user', content: [{ type: 'text', text: 'x' }], source })

  // The real thing: a human prompt from the client.
  assert.equal(startsNewTask([message({ kind: 'user' })]), true)
  assert.equal(startsNewTask([message({ kind: 'user' }), message({ kind: 'schedule', form: 'notice', summary: 's' })]), true)

  // Transport variants of the same kind must not reset the baseline.
  assert.equal(startsNewTask([message({ kind: 'user', rpcId: 'rpc-1' })]), false, 'user-rpc is not a new task')
  assert.equal(startsNewTask([message({ kind: 'retry', rpcId: 'rpc-1' })]), false, 'retry-rpc is not a new task')
  assert.equal(startsNewTask([message({ kind: 'retry-rpc', rpcId: 'rpc-1' })]), false)
  assert.equal(startsNewTask([message({ kind: 'user', form: 'notice', summary: 's' })]), false, 'a notice is not a prompt')

  // Notices, synthetic context and role messages never start a task.
  assert.equal(startsNewTask([message({ kind: 'schedule', form: 'notice', summary: 's' })]), false)
  assert.equal(startsNewTask([message({ kind: 'runtime-context', form: 'snapshot', sections: [] })]), false)
  assert.equal(startsNewTask([{ role: 'assistant', content: [], source: { kind: 'model', provider: 'p', model: 'm' } }]), false)
  assert.equal(startsNewTask([]), false)
  assert.equal(startsNewTask(undefined), false)
  assert.equal(startsNewTask([null, {}]), false)

  // The label comes from the genuine prompt only, never from a notice.
  const label = taskLabelOf([
    { role: 'user', content: [{ type: 'text', text: '  сделай ревью  ' }], source: { kind: 'user' } },
    { role: 'user', content: [{ type: 'text', text: 'notice text' }], source: { kind: 'schedule', form: 'notice', summary: 's' } },
  ])
  assert.equal(label, 'сделай ревью')
  assert.equal(taskLabelOf([{ role: 'user', content: [], source: { kind: 'user', rpcId: 'rpc-1' } }]), '')
})

// ---- 11. the cap is cached by mtime ------------------------------------
test('the cached config reader picks up a change and ignores repeats', () => {
  const dir = tempDir()
  try {
    const readConfig = createConfigReader(dir)
    assert.equal(readConfig().taskLimitUsd, DEFAULT_TASK_LIMIT_USD, 'no file yet: the default')

    saveConfig({ taskLimitUsd: 2 }, dir)
    assert.equal(readConfig().taskLimitUsd, 2, 'a new file is picked up')
    // Same stamp, same answer: the hot path returns the cached object.
    assert.equal(readConfig(), readConfig())

    saveConfig({ taskLimitUsd: 0.25 }, dir)
    assert.equal(readConfig().taskLimitUsd, 0.25, 'a changed file is re-read')

    rmSync(configPath(dir))
    assert.equal(readConfig().taskLimitUsd, DEFAULT_TASK_LIMIT_USD, 'a removed file falls back to the default')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- verdict ------------------------------------------------------------
if (failures.length > 0) {
  console.error(`FAILED ${failures.length}/${passed + failures.length} checks:`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(`${passed} passed, 0 failed`)
