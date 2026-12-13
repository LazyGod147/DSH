/**
 * Self-contained test battery for @local/dsh-observer.
 * No external dependencies; everything runs in a fresh os.tmpdir() directory.
 * Run: node test.mjs  -> exit 0 on success, 1 on any failure.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  MAX_PENDING_EVENTS,
  apply,
  name as pluginName,
  inject,
  isProfileDir,
  pendingSnapshot,
  pinnedDir,
  resetJournalState,
  resolveJournalDir,
  resultText,
} from './index.js'
import { classify } from './classifier.js'
import {
  JOURNAL_MAX_BYTES,
  dedupeKey,
  journalPaths,
  loadIssues,
  normalizeForDedupe,
  recordEvent,
} from './store.js'

const stats = { pass: 0, fail: 0 }

/**
 * Fresh plugin instance: its own journal dir, its own handler list.
 * The pinned directory is module state, so every mount starts from scratch.
 */
function mount(journalDir) {
  resetJournalState()
  const registry = []
  const events = new Map()
  apply(
    {
      on(event, handler) {
        const list = events.get(event) || []
        list.push(handler)
        events.set(event, list)
      },
      tools: { register: (definition) => registry.push(definition) },
    },
    journalDir ? { journalDir } : {},
  )
  const tools = new Map(registry.map((definition) => [definition.name, definition]))
  return { tools, events }
}

const shared = mount(path.join(os.tmpdir(), 'dsh-observer-plugin-scope'))
const tools = shared.tools
const events = shared.events

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function run(label, fn) {
  try {
    await fn()
    stats.pass += 1
    console.log(`PASS ${label}`)
  } catch (error) {
    stats.fail += 1
    console.log(`FAIL ${label}: ${error && error.message ? error.message : String(error)}`)
  }
}

const tmpRoots = []
function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-observer-'))
  tmpRoots.push(dir)
  return dir
}

/* ------------------------------------------------------------- plugin shape */

await run('plugin exports name/inject/apply and registers 3 tools', () => {
  assert(pluginName === 'observer', 'name')
  assert(Array.isArray(inject) && inject.includes('tools'), 'inject')
  assert(typeof apply === 'function', 'apply')
  assert([...tools.keys()].sort().join(',') === 'observer_log,observer_report,observer_resolve', 'tools')
})

await run('resolveJournalDir: config wins, otherwise <cwd>/dsh-observations', () => {
  resetJournalState()
  assert(resolveJournalDir({ cwd: 'C:/ws' }, {}) === path.join(path.resolve('C:/ws'), 'dsh-observations'), 'cwd')
  resetJournalState()
  assert(resolveJournalDir({ cwd: 'C:/ws' }, { journalDir: 'C:/j' }) === path.resolve('C:/j'), 'config wins')
  resetJournalState()
})

await run('resolveJournalDir: no cwd -> null, nothing pinned, no process.cwd() fallback', () => {
  resetJournalState()
  assert(resolveJournalDir({}, {}) === null, 'null without cwd')
  assert(resolveJournalDir(null, {}) === null, 'null without exec')
  assert(pinnedDir() === null, 'nothing pinned')
})

await run('resolveJournalDir: first cwd pins, later cwds are ignored', () => {
  resetJournalState()
  const first = resolveJournalDir({ cwd: 'C:/ws-one' }, {})
  const second = resolveJournalDir({ cwd: 'C:/ws-two' }, {})
  assert(first === second, 'same directory for both events')
  assert(second === path.join(path.resolve('C:/ws-one'), 'dsh-observations'), `pinned to first cwd, got ${second}`)
  resetJournalState()
})

await run('isProfileDir: recognises <DSH_HOME>/profiles, not the workspace', () => {
  const env = process.env
  const saved = { DSH_HOME: env.DSH_HOME, USERPROFILE: env.USERPROFILE }
  env.DSH_HOME = path.join(os.tmpdir(), 'dsh-home-test')
  try {
    assert(isProfileDir(path.join(env.DSH_HOME, 'profiles', 'desktop')), 'profile dir rejected')
    assert(!isProfileDir(path.join(os.tmpdir(), 'some-workspace')), 'workspace accepted')
  } finally {
    if (saved.DSH_HOME === undefined) delete env.DSH_HOME
    else env.DSH_HOME = saved.DSH_HOME
    if (saved.USERPROFILE !== undefined) env.USERPROFILE = saved.USERPROFILE
  }
})

await run('handlers: tools/result with isError writes a journal entry', async () => {
  const dir = tmpDir()
  const handler = mount(dir).events.get('tools/result')[0]
  await handler({ name: 'pwsh', cwd: dir, sessionId: 's1' }, { isError: true, text: 'CommandNotFoundException: pnpm' })
  const data = loadIssues(dir)
  assert(data.issues.length === 1, `expected 1 issue, got ${data.issues.length}`)
  assert(data.issues[0].category === 'command_missing', `category ${data.issues[0].category}`)
  assert(data.issues[0].sessions[0] === 's1', 'session id recorded')
  const journal = fs.readFileSync(journalPaths(dir).journal, 'utf8').trim().split('\n')
  const row = JSON.parse(journal[0])
  assert(row.source === 'auto', 'source auto')
  assert(row.ts && !Number.isNaN(Date.parse(row.ts)), 'ts iso')
  assert(row.dedupeKey && row.dedupeKey.length === 64, 'dedupeKey sha256')
})

await run('handlers: healthy tools/result writes nothing', async () => {
  const dir = tmpDir()
  await mount(dir).events.get('tools/result')[0]({ name: 'read', cwd: dir }, { text: 'file contents ok' })
  assert(!fs.existsSync(journalPaths(dir).issues), 'no issues.json for a healthy result')
})

await run('handlers: agent/error records agent_error, never throws', async () => {
  const dir = tmpDir()
  const handler = mount(dir).events.get('agent/error')[0]
  await handler({ agent: { name: 'coder' }, error: { message: 'boom' } })
  await handler(null)
  const issue = loadIssues(dir).issues[0]
  assert(issue && issue.category === 'agent_error', 'agent_error recorded')
  assert(issue.agents.includes('coder'), 'agent name kept')
})

await run('handlers: agent/request-error continues the chain', async () => {
  const dir = tmpDir()
  let called = false
  const next = () => {
    called = true
    return 'ok'
  }
  const out = await mount(dir).events.get('agent/request-error')[0](
    { agent: { name: 'coder' }, failure: { message: 'boom' } },
    next,
  )
  assert(called === true && out === 'ok', 'next() called')
  assert(loadIssues(dir).issues[0].severity === 'medium', 'request error is medium')
})

await run('handlers: tools/pre-execute tracks cwd and always calls next()', async () => {
  const dir = tmpDir()
  const handler = mount(dir).events.get('tools/pre-execute')[0]
  let called = false
  const out = await handler({ name: 'read', cwd: dir }, () => {
    called = true
    return 'next-result'
  })
  assert(called === true && out === 'next-result', 'chain continued')
})

await run('handlers: subagent wait timeout and budget are classified', async () => {
  const dir = tmpDir()
  const handler = mount(dir).events.get('tools/result')[0]
  await handler({ name: 'wait_agent', cwd: dir }, { text: 'subagent still running after 60s' })
  await handler({ name: 'closerouter_billing', cwd: dir }, { isError: true, text: 'not enough credit' })
  const categories = loadIssues(dir).issues.map((issue) => issue.category).sort()
  assert(categories.join(',') === 'budget,subagent_stall', categories.join(','))
})

await run('pinning: events without cwd are buffered, then all land in <cwd>/dsh-observations', async () => {
  const dir = tmpDir()
  const local = mount(undefined)
  const agentError = local.events.get('agent/error')[0]
  const requestError = local.events.get('agent/request-error')[0]
  const result = local.events.get('tools/result')[0]

  await agentError({ agent: { name: 'coder' }, error: { message: 'boom one' } })
  await requestError({ agent: { name: 'coder' }, failure: { message: 'boom two' } }, () => 'ok')
  assert(pendingSnapshot().length === 2, `buffered 2, got ${pendingSnapshot().length}`)
  assert(pinnedDir() === null, 'nothing pinned yet')
  assert(!fs.existsSync(path.join(dir, 'dsh-observations')), 'no journal before cwd')

  await result({ name: 'read', cwd: dir }, { isError: true, text: 'Permission denied' })
  const paths = journalPaths(path.join(dir, 'dsh-observations'))
  assert(fs.existsSync(paths.issues), 'journal created under the session cwd')
  const rows = fs.readFileSync(paths.journal, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert(rows.length === 3, `3 rows (2 buffered + 1 new), got ${rows.length}`)
  assert(pendingSnapshot().length === 0, 'buffer drained')
  assert(pinnedDir() === path.join(dir, 'dsh-observations'), 'pinned to session cwd')
})

await run('pinning: two different cwds share ONE journal bound to the first cwd', async () => {
  const dirA = tmpDir()
  const dirB = tmpDir()
  const local = mount(undefined)
  const result = local.events.get('tools/result')[0]
  await result({ name: 'read', cwd: dirA }, { isError: true, text: 'Permission denied in A' })
  await result({ name: 'read', cwd: dirB }, { isError: true, text: 'Permission denied in B' })
  const pathsA = journalPaths(path.join(dirA, 'dsh-observations'))
  assert(fs.existsSync(pathsA.issues), 'journal lives under the first cwd')
  assert(!fs.existsSync(path.join(dirB, 'dsh-observations')), 'second cwd ignored')
  const rows = fs.readFileSync(pathsA.journal, 'utf8').trim().split('\n')
  assert(rows.length === 2, `both events in one journal, got ${rows.length}`)
})

await run('pinning: cwd inside <DSH_HOME>/profiles is rejected, nothing written there', async () => {
  const home = tmpDir()
  const profileDir = path.join(home, 'profiles', 'desktop')
  fs.mkdirSync(profileDir, { recursive: true })
  const env = process.env
  const saved = { DSH_HOME: env.DSH_HOME, DSH_WORKSPACE: env.DSH_WORKSPACE, DSH_SESSION_WORKSPACE: env.DSH_SESSION_WORKSPACE }
  env.DSH_HOME = home
  delete env.DSH_WORKSPACE
  delete env.DSH_SESSION_WORKSPACE
  try {
    const local = mount(undefined)
    const result = local.events.get('tools/result')[0]
    await result({ name: 'read', cwd: profileDir }, { isError: true, text: 'Permission denied' })
    assert(!fs.existsSync(path.join(profileDir, 'dsh-observations')), 'no journal in the profile dir')
    assert(!fs.existsSync(path.join(home, 'dsh-observations')), 'no journal in the DSH home')
    assert(pinnedDir() === null, 'nothing pinned')
    assert(pendingSnapshot().length === 1, 'event buffered instead of dropped')

    // With a workspace in the environment the event goes there instead.
    const workspace = tmpDir()
    env.DSH_SESSION_WORKSPACE = workspace
    resetJournalState()
    const redirected = mount(undefined).events.get('tools/result')[0]
    await redirected({ name: 'read', cwd: profileDir }, { isError: true, text: 'Permission denied' })
    assert(pinnedDir() === path.join(workspace, 'dsh-observations'), 'redirected to DSH_SESSION_WORKSPACE')
    assert(fs.existsSync(journalPaths(path.join(workspace, 'dsh-observations')).issues), 'journal in workspace')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
  }
})

await run('pinning: buffer is capped at MAX_PENDING_EVENTS, oldest dropped', async () => {
  const dir = tmpDir()
  const local = mount(undefined)
  const agentError = local.events.get('agent/error')[0]
  for (let i = 0; i < MAX_PENDING_EVENTS + 25; i += 1) {
    await agentError({ agent: { name: 'coder' }, error: { message: `boom ${i}` } })
  }
  assert(pendingSnapshot().length === MAX_PENDING_EVENTS, `capped, got ${pendingSnapshot().length}`)
  await local.events.get('tools/result')[0]({ name: 'read', cwd: dir }, { isError: true, text: 'Permission denied' })
  const rows = fs.readFileSync(journalPaths(path.join(dir, 'dsh-observations')).journal, 'utf8').trim().split('\n')
  assert(rows.length === MAX_PENDING_EVENTS + 1, `flushed buffer + new event, got ${rows.length}`)
})

await run('tools: without a pinned workspace they answer in text, never throw', async () => {
  resetJournalState()
  const local = mount(undefined).tools
  const report = await local.get('observer_report').execute({}, {})
  assert(report.text.startsWith('ERROR:') && report.text.includes('рабочая область'), report.text)
  const logged = await local.get('observer_log').execute({ category: 'quality', summary: 'x' }, {})
  assert(logged.text.includes('не записано'), logged.text)
  const resolved = await local.get('observer_resolve').execute({ key: 'abc' }, {})
  assert(resolved.text.startsWith('ERROR:'), 'resolve reports the missing workspace')
})

/* -------------------------------------------------------------- classifier */

const CASES = [
  ['sandbox denial', { toolName: 'run_script', text: '[sandbox: file access denied under workspace-write mode]', isError: true }, 'sandbox_denied'],
  ['permission denied ru', { toolName: 'run_script', text: 'Отказано в доступе. EACCES', isError: true }, 'sandbox_denied'],
  ['non-zero exit', { toolName: 'pwsh', text: 'Command finished with exit code 1: fatal: not a git repository', isError: false }, 'command_failed'],
  ['missing command (ru cmdlet)', { toolName: 'pwsh', text: 'pnpm : не распознано как имя командлета', isError: true }, 'command_missing'],
  ['missing command (en)', { toolName: 'run_script', text: 'CommandNotFoundException', isError: true }, 'command_missing'],
  ['wait timeout', { toolName: 'wait_agent', text: 'subagent not finished after 60000 ms', isError: false }, 'subagent_stall'],
  ['delegation timeout', { toolName: 'delegate', text: 'request timed out', isError: false }, 'subagent_stall'],
  ['insufficient credit', { toolName: 'closerouter_billing', text: 'insufficient balance: 0.02 USD', isError: true }, 'budget'],
  ['rate limit', { toolName: 'closerouter_guard', text: 'HTTP 429 Too Many Requests', isError: true }, 'budget'],
  ['duplicate agent preset', { toolName: 'pwsh', text: 'Duplicate agent preset "coder"', isError: true }, 'config_error'],
  ['unknown model', { toolName: 'run_script', text: 'Unknown model deepseek-x', isError: true }, 'config_error'],
  ['missing module', { toolName: 'run_script', text: "Cannot find module 'x'", isError: true }, 'config_error'],
  ['bare error flag', { toolName: 'glob', text: 'something odd', isError: true }, 'tool_error'],
  ['false: plain success', { toolName: 'read', text: 'export const a = 1', isError: false }, null],
  ['false: healthy balance', { toolName: 'closerouter_billing', text: 'balance 12.40 USD, ok', isError: false }, null],
  ['false: success summary', { toolName: 'pwsh', text: '12 passed, 0 failed', isError: false }, null],
  ['false: empty result', { toolName: 'read', text: '', isError: false }, null],
]

for (const [label, input, expected] of CASES) {
  await run(`classify: ${label}`, () => {
    const verdict = classify(input)
    const got = verdict === null ? null : verdict.category
    assert(got === expected, `expected ${expected}, got ${got}`)
    if (verdict) {
      assert(['low', 'medium', 'high'].includes(verdict.severity), 'severity enum')
      assert(typeof verdict.reason === 'string' && verdict.reason !== '', 'reason')
    }
  })
}

await run('classify is pure: same input, same output', () => {
  const input = { toolName: 'read', text: 'Permission denied', isError: true }
  assert(JSON.stringify(classify(input)) === JSON.stringify(classify(input)), 'stable')
})

/* ------------------- regression: real false positives from live journal */

const FALSE_POSITIVES = [
  [
    'read of DEPLOY.md mentioning deploy/restart',
    'read',
    '<path>C:/ws/DEPLOY.md</path> <type>file</type> <content> 1: # Деплой сайта (автоматически через GitHub)… При каждом пуше… перезапуск контейнера timeout 30',
  ],
  [
    'read of observer index.js (word "failures", "plugin")',
    'read',
    '<path>C:\\ws\\dsh-observer\\index.js</path> <type>file</type> <content> 1: /** 2: * Observer: passively records failures and frictions into a local journal.',
  ],
  [
    'read of events.ts (word "timeout")',
    'read',
    '<path>C:\\ws\\dsh-tools\\src\\events.ts</path> shares execution policy events; timeout is configured per hook',
  ],
  [
    'observer_report table (self-referential)',
    'observer_report',
    '# Наблюдения DSH за последние 7 дн. Всего проблем: 11; открыто: 9. | # | count | category | severity |',
  ],
  ['pwsh test summary mentioning "plugin"', 'pwsh', 'PASS plugin exports name/inject/apply and registers 3 tools\nPASS resolveJournalDir: config wins'],
  ['pwsh directory listing', 'pwsh', '=== app root ===\nName ---- locales resources 7zip-installer-COPYING.txt'],
]

for (const [label, toolName, text] of FALSE_POSITIVES) {
  await run(`regression: real false positives from live journal — ${label}`, () => {
    const verdict = classify({ toolName, text, isError: false })
    assert(verdict === null, `expected null, got ${verdict && verdict.category}`)
  })
}

await run('regression: file content with error words is never a failure', () => {
  const contents = [
    'Traceback (most recent call last): File "x.py", line 1',
    'set timeout = 30 and retry on timeout expired',
    'Duplicate agent preset: see docs',
    "Cannot find module 'foo' happens when the dependency is missing",
    'Permission denied appears when the file is locked',
    'exit code 1 is returned by git diff',
  ]
  for (const toolName of ['read', 'grep', 'repo_map', 'session_search', 'web_fetch']) {
    for (const text of contents) {
      const verdict = classify({ toolName, text: `<content> ${text}`, isError: false })
      assert(verdict === null, `${toolName} + "${text.slice(0, 24)}" -> ${verdict && verdict.category}`)
    }
  }
})

await run('regression: read with isError=true is tool_error (low), never config_error', () => {
  const verdict = classify({ toolName: 'read', text: 'Duplicate agent preset; Cannot find module x', isError: true })
  assert(verdict !== null && verdict.category === 'tool_error', `got ${verdict && verdict.category}`)
  assert(verdict.severity === 'low', `severity ${verdict.severity}`)
})

await run('regression: real failures are still caught', () => {
  const cases = [
    [
      'run_script traceback + exit code',
      { toolName: 'run_script', text: 'Traceback (most recent call last):\nValueError: bad\n--- stderr ---\nValueError: bad\nexit code 1', isError: false },
      'command_failed',
    ],
    ['sandbox refusal', { toolName: 'pwsh', text: '[sandbox: file access denied under workspace-write mode]', isError: false }, 'sandbox_denied'],
    ['ru cmdlet missing', { toolName: 'pwsh', text: 'pnpm : не распознано как имя командлета', isError: false }, 'command_missing'],
    ['wait_agent timed out', { toolName: 'wait_agent', text: 'wait timed out after 60000 ms', isError: false }, 'subagent_stall'],
    ['closerouter 429', { toolName: 'closerouter_guard', text: 'HTTP 429 rate limited', isError: false }, 'budget'],
    ['closerouter 402', { toolName: 'closerouter_billing', text: 'status 402 payment required', isError: false }, 'budget'],
  ]
  for (const [label, input, expected] of cases) {
    const verdict = classify(input)
    assert(verdict !== null && verdict.category === expected, `${label}: expected ${expected}, got ${verdict && verdict.category}`)
  }
  const sandbox = classify({ toolName: 'pwsh', text: '[sandbox: file access denied under workspace-write mode]', isError: false })
  assert(sandbox.severity === 'high', `sandbox severity ${sandbox.severity}`)
})

await run('regression: listing with exit code 1 is not a failure', () => {
  const listing = '=== app root ===\nName ---- locales resources 7zip-installer-COPYING.txt\nexit code 1'
  assert(classify({ toolName: 'pwsh', text: listing, isError: false }) === null, 'listing ignored')
})

await run('regression: exit code alone (no error payload) is not a failure', () => {
  assert(classify({ toolName: 'pwsh', text: 'Command finished with exit code 1', isError: false }) === null, 'no payload')
  assert(classify({ toolName: 'pwsh', text: '12 passed, 0 failed', isError: false }) === null, 'test summary')
})

await run('regression: budget words outside closerouter_* are ignored', () => {
  assert(classify({ toolName: 'pwsh', text: 'quota exceeded in the doc', isError: false }) === null, 'not closerouter')
  assert(classify({ toolName: 'closerouter_models', text: 'balance 12.40 USD', isError: false }) === null, 'balance is not a trigger')
})

await run('regression: wait_agent timedOut must be true, not merely present', () => {
  // wait_agent answers `{"timedOut":true}` on a timeout and `{"timedOut":false}`
  // on a clean wait. Only the true value is a stall: matching the bare key would
  // report every successful wait as a stall.
  const stall = classify({ toolName: 'wait_agent', text: '{"timedOut":true}', isError: false })
  assert(stall !== null && stall.category === 'subagent_stall', `timedOut:true must be a stall, got ${stall && stall.category}`)

  const clean = classify({ toolName: 'wait_agent', text: '{"timedOut":false}', isError: false })
  assert(clean === null, `timedOut:false is a clean wait, got ${clean && clean.category}`)

  const spaced = classify({ toolName: 'wait_agent', text: '{"timedOut": true}', isError: false })
  assert(spaced !== null && spaced.category === 'subagent_stall', 'spaced json form is a stall')

  const stillRunning = classify({ toolName: 'wait_agent', text: '{"timedOut":false,"note":"still running"}', isError: false })
  assert(stillRunning !== null && stillRunning.category === 'subagent_stall', 'still running is a stall')
})

await run('regression: job waits are watched, plain job output is not', () => {
  const stalled = classify({ toolName: 'job_output', text: '{"timedOut":true}', isError: false })
  assert(stalled !== null && stalled.category === 'subagent_stall', `job wait timeout is a stall, got ${stalled && stalled.category}`)

  const running = classify({ toolName: 'job_output', text: '[status: running]\n(no new output)', isError: false })
  assert(running === null, `normal job polling is not a failure, got ${running && running.category}`)

  const listing = classify({ toolName: 'job_list', text: 'pwsh-abc [running] build the thing', isError: false })
  assert(listing === null, `job_list is data, got ${listing && listing.category}`)
})

/* ------------------------------------------------------------------- store */

await run('store: first record creates issues.json and journal.jsonl', () => {
  const dir = tmpDir()
  recordEvent(dir, { category: 'tool_error', severity: 'low', tool: 'read', excerpt: 'first problem' })
  const paths = journalPaths(dir)
  assert(fs.existsSync(paths.issues), 'issues.json')
  assert(fs.existsSync(paths.journal), 'journal.jsonl')
  const data = loadIssues(dir)
  assert(data.version === 1 && data.issues.length === 1, 'version 1 + one issue')
  assert(data.issues[0].status === 'open' && data.issues[0].count === 1, 'open, count 1')
})

await run('store: same text increments count instead of adding an issue', () => {
  const dir = tmpDir()
  recordEvent(dir, { category: 'tool_error', severity: 'low', tool: 'read', excerpt: 'Permission denied for C:/a/b.txt' })
  recordEvent(dir, { category: 'tool_error', severity: 'high', tool: 'read', excerpt: 'Permission denied for C:/c/d.txt' })
  const data = loadIssues(dir)
  assert(data.issues.length === 1, `one issue, got ${data.issues.length}`)
  assert(data.issues[0].count === 2, `count 2, got ${data.issues[0].count}`)
  assert(data.issues[0].severity === 'high', 'severity takes the maximum')
})

await run('store: excerpt is stored on a single line', () => {
  const dir = tmpDir()
  recordEvent(dir, { category: 'tool_error', severity: 'low', tool: 'read', excerpt: 'line1\nline2\r\n\tline3' })
  const issue = loadIssues(dir).issues[0]
  assert(!/[\r\n\t]/.test(issue.excerpt), 'no newlines')
  assert(issue.excerpt.length <= 400, 'excerpt capped')
})

await run('store: sessions list is unique and capped', () => {
  const dir = tmpDir()
  for (let i = 0; i < 30; i += 1) {
    recordEvent(dir, { category: 'agent_error', severity: 'high', tool: null, excerpt: 'same', sessionId: `s${i % 25}` })
  }
  const issue = loadIssues(dir).issues[0]
  assert(new Set(issue.sessions).size === issue.sessions.length, 'unique')
  assert(issue.sessions.length <= 20, `capped, got ${issue.sessions.length}`)
})

await run('store: rotation moves a >5MB journal to journal.1.jsonl', () => {
  const dir = tmpDir()
  fs.mkdirSync(dir, { recursive: true })
  const paths = journalPaths(dir)
  fs.writeFileSync(paths.journal, 'x'.repeat(JOURNAL_MAX_BYTES + 1024), 'utf8')
  recordEvent(dir, { category: 'tool_error', severity: 'low', tool: 'read', excerpt: 'after rotation' })
  assert(fs.existsSync(paths.rotated), 'journal.1.jsonl created')
  assert(fs.statSync(paths.journal).size < 1024, 'new journal is small')
  assert(fs.statSync(paths.rotated).size > JOURNAL_MAX_BYTES, 'rotated file kept the old bytes')
})

await run('store: 100 identical events -> exactly 1 issue with count 100', () => {
  const dir = tmpDir()
  for (let i = 0; i < 100; i += 1) {
    recordEvent(dir, { category: 'command_failed', severity: 'medium', tool: 'pwsh', excerpt: 'exit code 1 at 12:00:0' + (i % 10) })
  }
  const data = loadIssues(dir)
  assert(data.issues.length === 1, `one issue, got ${data.issues.length}`)
  assert(data.issues[0].count === 100, `count 100, got ${data.issues[0].count}`)
  assert(fs.readFileSync(journalPaths(dir).journal, 'utf8').trim().split('\n').length === 100, 'journal has 100 rows')
})

await run('store: dedupeKey ignores numbers, paths and ids', () => {
  const a = dedupeKey('tool_error', 'read', 'failed at C:/x/1.txt after 42 ms id 550e8400e29b41d4a716446655440000')
  const b = dedupeKey('tool_error', 'read', 'failed at D:/y/2.txt after 7 ms id 550e8400e29b41d4a716446655440001')
  assert(a === b, 'keys equal')
  assert(a.length === 64, 'sha256 hex')
  assert(normalizeForDedupe('A  B').length <= 120, 'capped')
})

await run('store: corrupt issues.json is recovered instead of throwing', () => {
  const dir = tmpDir()
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(journalPaths(dir).issues, '{not json', 'utf8')
  recordEvent(dir, { category: 'tool_error', severity: 'low', tool: 'read', excerpt: 'after corruption' })
  assert(loadIssues(dir).issues.length === 1, 'rebuilt')
})

/* ------------------------------------------------------------------- tools */

const exec = (dir) => ({ name: 'observer_report', cwd: dir })

await run('observer_report: explains a missing journal', async () => {
  const dir = tmpDir()
  const out = await mount(dir).tools.get('observer_report').execute({}, exec(dir))
  assert(typeof out.text === 'string' && out.text.includes('Журнала пока нет'), out.text)
  assert(out.error === undefined || out.error === null, 'no error field')
})

await run('observer_log + observer_report + observer_resolve round trip', async () => {
  const dir = tmpDir()
  const local = mount(dir).tools
  const logged = await local.get('observer_log').execute(
    { category: 'subagent_stall', summary: 'кодер не справился дважды', severity: 'high' },
    exec(dir),
  )
  assert(typeof logged.key === 'string' && logged.key.length === 64, 'key returned')
  const issue = loadIssues(dir).issues[0]
  assert(issue.source === 'agent_reported', 'source agent_reported')
  const report = await local.get('observer_report').execute({ days: 0, limit: 5 }, exec(dir))
  assert(report.text.includes('subagent_stall'), 'report lists category')
  assert(report.text.includes('открыто: 1'), report.text)
  const resolved = await local.get('observer_resolve').execute({ key: logged.key.slice(0, 12) }, exec(dir))
  assert(resolved.status === 'resolved', 'resolved by prefix')
  assert(loadIssues(dir).issues[0].resolvedAt, 'resolvedAt set')
  const after = await local.get('observer_report').execute({}, exec(dir))
  assert(after.text.includes('открыто: 0'), after.text)
})

await run('tools never throw: bad arguments return text with an error', async () => {
  const dir = tmpDir()
  const local = mount(dir).tools
  for (const [toolName, args] of [
    ['observer_log', {}],
    ['observer_resolve', { key: 'does-not-exist' }],
    ['observer_report', { days: 'abc', limit: -5 }],
  ]) {
    const out = await local.get(toolName).execute(args, exec(dir))
    assert(typeof out.text === 'string' && out.text.length > 0, `${toolName} returned text`)
  }
  const missing = await local.get('observer_resolve').execute({ key: 'deadbeef' }, exec(dir))
  assert(missing.text.startsWith('ERROR:'), 'missing key reported, no throw')
})

await run('resultText flattens harness shapes', () => {
  assert(resultText({ content: [{ type: 'text', text: 'a' }] }).includes('a'), 'content blocks')
  assert(resultText('plain') === 'plain', 'string')
  assert(resultText(null) === '', 'null')
})

/* ---------------------------------------------------------------- teardown */

for (const dir of tmpRoots) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // Temp cleanup is best-effort.
  }
}

console.log(`${stats.pass} passed, ${stats.fail} failed`)
process.exitCode = stats.fail === 0 ? 0 : 1
