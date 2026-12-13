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
  createStuckTracker,
  name as pluginName,
  inject,
  isProfileDir,
  pendingSnapshot,
  pinnedDir,
  pinnedWorkspace,
  resetJournalState,
  resetNotifyState,
  resolveJournalDir,
  resultText,
  rootSession,
  stuckReasons,
} from './index.js'
import {
  buildNotice,
  deliverNotice,
  emptyNotifications,
  loadNotifications,
  markNotified,
  notificationPaths,
  saveNotifications,
  shouldNotify,
} from './notify.js'
import { classify } from './classifier.js'
import {
  JOURNAL_MAX_BYTES,
  dedupeKey,
  journalPaths,
  loadIssues,
  normalizeForDedupe,
  recordEvent,
} from './store.js'
import {
  RESOLVE_AFTER_HOURS,
  RESOLVE_AFTER_SESSIONS,
  humanInterval,
  loadRecommendations,
  mergeRecommendations,
  renderReport,
  reportPaths,
  writeSessionReport,
} from './report.js'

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

/**
 * Same as mount(), but with an explicit `ctx.workingDirectory` service (or
 * `null` to simulate a DSH build without it).
 */
function mountWithService(journalDir, service) {
  resetJournalState()
  const registry = []
  const events = new Map()
  const ctx = {
    on(event, handler) {
      const list = events.get(event) || []
      list.push(handler)
      events.set(event, list)
    },
    tools: { register: (definition) => registry.push(definition) },
  }
  if (service !== null) ctx.workingDirectory = service
  apply(ctx, journalDir ? { journalDir } : {})
  const tools = new Map(registry.map((definition) => [definition.name, definition]))
  return { tools, events }
}

/** Minimal Session object with the fields the plugin reads. */
function fakeSession(id, cwd) {
  return { id, header: { id, cwd }, seq: 0 }
}

/** Minimal agent object: `agent.id` equals the session id, `agent.session` is live. */
function fakeAgent(id, cwd) {
  return { id, name: 'coder', session: fakeSession(id, cwd) }
}

/** exec as the DSH pipeline hands it over: name/arguments/agent/signal, no cwd. */
function fakeExec(name, agent, signal) {
  return { callId: 'c1', rootCallId: 'c1', name, arguments: {}, agent, signal: signal || new AbortController().signal }
}

/**
 * Handler bodies that touch the cwd service are async, so a hook may still be
 * writing when its call returns. Drain the microtask queue before asserting.
 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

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
  assert(inject.includes('workingDirectory'), 'workingDirectory injected (optional at runtime)')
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
  await handler(fakeExec('pwsh', fakeAgent('s1', dir)), { isError: true, text: 'CommandNotFoundException: pnpm' })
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
  await mount(dir).events.get('tools/result')[0](fakeExec('read', fakeAgent('s1', dir)), { text: 'file contents ok' })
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
  await settle()
  assert(loadIssues(dir).issues[0].severity === 'medium', 'request error is medium')
})

await run('handlers: tools/pre-execute tracks cwd and always calls next()', async () => {
  const dir = tmpDir()
  const handler = mount(dir).events.get('tools/pre-execute')[0]
  let called = false
  const out = await handler(fakeExec('read', fakeAgent('s1', dir)), () => {
    called = true
    return 'next-result'
  })
  assert(called === true && out === 'next-result', 'chain continued')
})

await run('handlers: subagent wait timeout and budget are classified', async () => {
  const dir = tmpDir()
  const handler = mount(dir).events.get('tools/result')[0]
  const agent = fakeAgent('s1', dir)
  await handler(fakeExec('wait_agent', agent), { text: 'subagent still running after 60s' })
  await handler(fakeExec('closerouter_billing', agent), { isError: true, text: 'not enough credit' })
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
  await settle()
  assert(pendingSnapshot().length === 2, `buffered 2, got ${pendingSnapshot().length}`)
  assert(pinnedDir() === null, 'nothing pinned yet')
  assert(!fs.existsSync(path.join(dir, 'dsh-observations')), 'no journal before cwd')

  await result(fakeExec('read', fakeAgent('s1', dir)), { isError: true, text: 'Permission denied' })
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
  await result(fakeExec('read', fakeAgent('s1', dirA)), { isError: true, text: 'Permission denied in A' })
  await result(fakeExec('read', fakeAgent('s2', dirB)), { isError: true, text: 'Permission denied in B' })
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
    await result(fakeExec('read', fakeAgent('s1', profileDir)), { isError: true, text: 'Permission denied' })
    await settle()
    assert(!fs.existsSync(path.join(profileDir, 'dsh-observations')), 'no journal in the profile dir')
    assert(!fs.existsSync(path.join(home, 'dsh-observations')), 'no journal in the DSH home')
    assert(pinnedDir() === null, 'nothing pinned')
    assert(pendingSnapshot().length === 1, 'event buffered instead of dropped')

    // With a workspace in the environment the event goes there instead.
    const workspace = tmpDir()
    env.DSH_SESSION_WORKSPACE = workspace
    resetJournalState()
    const redirected = mount(undefined).events.get('tools/result')[0]
    await redirected(fakeExec('read', fakeAgent('s1', profileDir)), { isError: true, text: 'Permission denied' })
    await settle()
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
  await local.events.get('tools/result')[0](fakeExec('read', fakeAgent('s1', dir)), { isError: true, text: 'Permission denied' })
  const rows = fs.readFileSync(journalPaths(path.join(dir, 'dsh-observations')).journal, 'utf8').trim().split('\n')
  assert(rows.length === MAX_PENDING_EVENTS + 1, `flushed buffer + new event, got ${rows.length}`)
})

await run('tools: without a pinned workspace they answer in text, never throw', async () => {
  resetJournalState()
  const local = mount(undefined).tools
  const report = await local.get('observer_report').execute({}, {})
  assert(report.text.includes('Журнала пока нет'), report.text)
  assert(report.error === undefined || report.error === null, 'no error field, just an explanation')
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

// Tool calls arrive with the calling agent (which owns the Session), never with a cwd.
const exec = (dir) => fakeExec('observer_report', fakeAgent('s-tool', dir))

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

/* ------------------------------------------------- cwd from the Session (bug) */

await run('cwd: session/created pins session.header.cwd and flushes the buffer', async () => {
  const dir = tmpDir()
  const local = mount(undefined)
  const agentError = local.events.get('agent/error')[0]
  const created = local.events.get('session/created')[0]

  await agentError({ agent: { name: 'coder' }, error: { message: 'boom before cwd' } })
  await settle()
  assert(pendingSnapshot().length === 1, 'event buffered before the session')
  assert(pinnedDir() === null, 'nothing pinned before the session')

  created(fakeSession('sess-1', dir))
  assert(pinnedDir() === path.join(dir, 'dsh-observations'), `pinned from header.cwd, got ${pinnedDir()}`)
  assert(pinnedWorkspace() === dir, 'workspace pinned')
  assert(pendingSnapshot().length === 0, 'buffer flushed on session/created')
  assert(loadIssues(path.join(dir, 'dsh-observations')).issues.length === 1, 'buffered event landed in the session journal')
})

await run('cwd: events after session/created land in the right directory', async () => {
  const dir = tmpDir()
  const local = mount(undefined)
  local.events.get('session/created')[0](fakeSession('sess-2', dir))
  // No agent on the exec: the pinned workspace must be used.
  await local.events.get('tools/result')[0](fakeExec('pwsh', undefined), { isError: true, text: 'Permission denied' })
  await settle()
  const rows = fs.readFileSync(journalPaths(path.join(dir, 'dsh-observations')).journal, 'utf8').trim().split('\n')
  assert(rows.length === 1, `one row in the session journal, got ${rows.length}`)
})

await run('cwd: exec has no cwd field — tools/result still resolves via exec.agent.session', async () => {
  const dir = tmpDir()
  const local = mount(undefined)
  const execObj = fakeExec('pwsh', fakeAgent('sess-3', dir))
  assert(!('cwd' in execObj), 'the fake exec mirrors the real ToolExecution: no cwd')
  await local.events.get('tools/result')[0](execObj, { isError: true, text: 'Permission denied' })
  await settle()
  assert(pinnedDir() === path.join(dir, 'dsh-observations'), 'resolved from agent.session.header.cwd')
})

await run('cwd: session.header.cwd inside <DSH_HOME>/profiles is rejected', async () => {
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
    local.events.get('session/created')[0](fakeSession('sess-4', profileDir))
    assert(pinnedDir() === null, 'profile cwd rejected, nothing pinned')
    await local.events.get('tools/result')[0](fakeExec('pwsh', undefined), { isError: true, text: 'Permission denied' })
    await settle()
    assert(!fs.existsSync(path.join(profileDir, 'dsh-observations')), 'no journal in the profile tree')
    assert(pendingSnapshot().length === 1, 'event buffered instead of written into the profile')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
  }
})

await run('cwd: workingDirectory.ensure() wins and pins its result', async () => {
  const dir = tmpDir()
  const ensured = tmpDir()
  const calls = []
  const service = {
    async ensure(agent, signal) {
      calls.push({ agent, signal })
      return ensured
    },
  }
  const local = mountWithService(undefined, service)
  const agent = fakeAgent('sess-5', dir)
  await local.events.get('tools/result')[0](fakeExec('pwsh', agent), { isError: true, text: 'Permission denied' })
  await settle()
  assert(calls.length === 1 && calls[0].agent === agent, 'ensure called with the exec agent')
  assert(pinnedDir() === path.join(ensured, 'dsh-observations'), `pinned to the ensured cwd, got ${pinnedDir()}`)
  assert(!fs.existsSync(path.join(dir, 'dsh-observations')), 'session header cwd not used when ensure answers')
})

await run('cwd: a throwing/missing workingDirectory service falls back to session.header.cwd', async () => {
  const dir = tmpDir()
  const service = {
    async ensure() {
      throw new Error('service exploded')
    },
  }
  const local = mountWithService(undefined, service)
  await local.events.get('tools/result')[0](fakeExec('pwsh', fakeAgent('sess-6', dir)), { isError: true, text: 'Permission denied' })
  await settle()
  assert(pinnedDir() === path.join(dir, 'dsh-observations'), `fell back to header.cwd, got ${pinnedDir()}`)

  // No service at all (older DSH build): still works, still no throw.
  const dir2 = tmpDir()
  const bare = mountWithService(undefined, null)
  await bare.events.get('tools/result')[0](fakeExec('pwsh', fakeAgent('sess-7', dir2)), { isError: true, text: 'Permission denied' })
  await settle()
  assert(pinnedDir() === path.join(dir2, 'dsh-observations'), 'no service -> header.cwd')
})

await run('observer_report: uses the session cwd, never says "workspace unknown"', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  local.events.get('session/created')[0](fakeSession('sess-8', dir))
  const out = await local.tools.get('observer_report').execute({}, fakeExec('observer_report', undefined))
  assert(!out.text.includes('рабочая область сессии ещё не известна'), out.text)
  assert(out.text.includes('Журнала пока нет'), `explains the missing journal, got: ${out.text}`)
  assert(out.error === undefined || out.error === null, 'no error field')
})

/* ----------------------------------------- end-of-session report (part 2) */

/** Run one whole session: create it, record events, then let it flush. */
async function runSession(local, { id, cwd, events: list = [], ts = null, quiet = false }) {
  local.events.get('session/created')[0](fakeSession(id, cwd))
  const result = local.events.get('tools/result')[0]
  const agent = fakeAgent(id, cwd)
  for (const [toolName, text] of list) {
    await result(fakeExec(toolName, agent), { isError: true, text })
  }
  // Journal events carry their own timestamp; a test that needs a realistic
  // timeline rewrites them before the flush reads the aggregate. A `quiet`
  // session has nothing new in the aggregate and only advances the report.
  if (ts !== null && !quiet) {
    const dir = path.join(cwd, 'dsh-observations')
    const aggregate = loadIssues(dir)
    // Only the issues THIS session touched get its timestamp; the others stay
    // as they were, exactly like a real quiet session.
    const touched = new Set(aggregate.issues
      .filter((issue) => Array.isArray(issue.sessions) && issue.sessions.includes(id))
      .map((issue) => issue.key))
    for (const issue of aggregate.issues) {
      if (!touched.has(issue.key)) continue
      issue.firstSeen = issue.firstSeen && ts < issue.firstSeen ? ts : issue.firstSeen
      issue.lastSeen = ts
    }
    fs.writeFileSync(journalPaths(dir).issues, `${JSON.stringify(aggregate, null, 2)}\n`, 'utf8')
  }
  await settle()
  if (ts === null) await local.events.get('session/flush')[0](fakeSession(id, cwd))
  else writeSessionReport(path.join(cwd, 'dsh-observations'), { sessionId: id, cwd, now: ts })
}

/** Report text for a session workspace (the journal lives in <cwd>/dsh-observations). */
const readReport = (dir) => fs.readFileSync(reportPaths(path.join(dir, 'dsh-observations')).report, 'utf8')

await run('report: first session prints both categories as FULL blocks', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  await runSession(local, {
    id: 'sess-a',
    cwd: dir,
    events: [['pwsh', '[sandbox: file access denied under workspace-write mode]'], ['run_script', 'CommandNotFoundException']],
  })
  const text = readReport(dir)
  assert(text.startsWith('# Отчёт наблюдателя DSH'), 'title')
  assert(text.includes('## Новое в этой сессии'), 'new section')
  assert(text.includes('### sandbox_denied — high'), 'sandbox block')
  assert(text.includes('### command_missing — medium'), 'command_missing block')
  assert(text.includes('Рекомендация: '), 'recommendation text present')
  assert(text.includes('писать только в рабочую область') || text.includes('Писать только в рабочую область'), 'concrete recommendation')
  const registry = loadRecommendations(path.join(dir, 'dsh-observations'))
  assert(Object.keys(registry.items).length === 2, 'two registry items')
  for (const item of Object.values(registry.items)) {
    assert(item.status === 'open' && item.reportedIn.includes('sess-a'), 'open + reportedIn')
  }
})

await run('report: second session does NOT announce the problem again, text stays in the reference', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  await runSession(local, {
    id: 'sess-a',
    cwd: dir,
    events: [['pwsh', '[sandbox: file access denied under workspace-write mode]']],
  })
  await runSession(local, {
    id: 'sess-b',
    cwd: dir,
    events: [['pwsh', '[sandbox: file access denied under workspace-write mode]']],
  })
  const text = readReport(dir)
  assert(!text.includes('### sandbox_denied'), `no repeated full block, got:\n${text}`)
  assert(text.includes('## Все выданные рекомендации'), 'durable reference section')
  assert(text.includes('Рекомендация: Писать только в рабочую область сессии'), 'text kept in the reference')
  assert(text.includes('## Открыто давно (без повторов)'), 'compact section')
  assert(/- \[high\] sandbox_denied · pwsh · «.+» — открыто 2 сессии, 2 раз, впервые \d{4}-\d{2}-\d{2}/.test(text), text)
  assert(text.includes('Новых проблем нет'), 'nothing new in session B')
})

await run('report: third session with a NEW category -> new full block, old ones compact', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  const denial = ['pwsh', '[sandbox: file access denied under workspace-write mode]']
  await runSession(local, { id: 'sess-a', cwd: dir, events: [denial] })
  await runSession(local, { id: 'sess-b', cwd: dir, events: [denial] })
  await runSession(local, { id: 'sess-c', cwd: dir, events: [denial, ['closerouter_billing', 'insufficient credit']] })
  const text = readReport(dir)
  assert(text.includes('### budget — high'), 'new category gets a full block')
  assert(text.includes('Рекомендация: '), 'recommendation printed for the new one')
  assert(!text.includes('### sandbox_denied'), 'old category is not a full block any more')
  assert(/- \[high\] sandbox_denied · pwsh · «.+» — открыто 3 сессии, 3 раз/.test(text), 'old category is a compact counter line')
  // One text in the full block, one in the durable reference — per problem.
  assert((text.match(/^Рекомендация: /gm) || []).length === 1, 'exactly one full-block recommendation text')
  assert((text.match(/^   Рекомендация: /gm) || []).length === 2, 'both texts in the durable reference')
})

await run('report: a problem absent for 3 sessions AND 25 hours becomes resolved ("похоже исправлено")', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  await runSession(local, {
    id: 'sess-a',
    cwd: dir,
    ts: '2026-01-01T00:00:00.000Z',
    events: [['pwsh', '[sandbox: file access denied under workspace-write mode]']],
  })
  for (const [id, ts] of [['sess-b', '2026-01-02T00:00:00.000Z'], ['sess-c', '2026-01-02T00:30:00.000Z'], ['sess-d', '2026-01-02T01:00:00.000Z']]) {
    await runSession(local, { id, cwd: dir, ts, events: [['pwsh', 'CommandNotFoundException']] })
  }
  // Quiet sessions are counted as "ended after lastSeen"; the session being
  // flushed does not count itself, so the third one is registered here.
  await runSession(local, { id: 'sess-e', cwd: dir, ts: '2026-01-02T02:00:00.000Z', events: [['pwsh', 'CommandNotFoundException']] })
  const text = readReport(dir)
  assert(text.includes('## Похоже исправлено'), 'resolved section')
  assert(/- \[high\] sandbox_denied · pwsh · «.+» — похоже исправлено/.test(text), text)
  assert(/похоже исправлено: не встречалось 3 сессии и \d+ (день|дня|дней|час|часа|часов|минут)/.test(text), `human interval in the line:\n${text}`)
  const registry = loadRecommendations(path.join(dir, 'dsh-observations'))
  const item = Object.values(registry.items).find((entry) => entry.category === 'sandbox_denied')
  assert(item && item.status === 'resolved', `status resolved, got ${item && item.status}`)
  assert(item.resolvedAt, 'resolvedAt set')
})

await run('report: flush with an internal error never throws outward', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  local.events.get('session/created')[0](fakeSession('sess-x', dir))
  const flush = local.events.get('session/flush')[0]
  const journalDir = path.join(dir, 'dsh-observations')
  fs.mkdirSync(journalDir, { recursive: true })
  // Block the registry write: a directory where recommendations.json should be.
  fs.mkdirSync(reportPaths(journalDir).recommendations, { recursive: true })
  let threw = null
  try {
    await flush(fakeSession('sess-x', dir))
    await flush(fakeSession('sess-y', dir))
  } catch (error) {
    threw = error
  }
  assert(threw === null, `flush must swallow its own errors, got ${threw && threw.message}`)
})

await run('report: unchanged content does not rewrite REPORT.md', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  await runSession(local, {
    id: 'sess-a',
    cwd: dir,
    events: [['pwsh', '[sandbox: file access denied under workspace-write mode]']],
  })
  // A second flush of the same session moves the recommendation from "new" to
  // "compact" — that is a real change and must be written.
  await local.events.get('session/flush')[0](fakeSession('sess-a', dir))
  const reportPath = reportPaths(path.join(dir, 'dsh-observations')).report
  const before = fs.readFileSync(reportPath, 'utf8')
  const mtimeBefore = fs.statSync(reportPath).mtimeMs
  // From here nothing changes but the timestamps: the file must stay untouched.
  await new Promise((resolve) => setTimeout(resolve, 20))
  await local.events.get('session/flush')[0](fakeSession('sess-a', dir))
  const after = fs.readFileSync(reportPath, 'utf8')
  assert(fs.statSync(reportPath).mtimeMs === mtimeBefore, 'mtime unchanged for identical content')
  assert(before === after, 'content unchanged')
})

await run('report: one cumulative REPORT.md, no per-session files', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  for (const id of ['sess-a', 'sess-b', 'sess-c']) {
    await runSession(local, { id, cwd: dir, events: [['pwsh', '[sandbox: file access denied under workspace-write mode]']] })
  }
  const files = fs.readdirSync(path.join(dir, 'dsh-observations')).sort()
  assert(files.includes('REPORT.md') && files.includes('recommendations.json'), files.join(','))
  assert(files.filter((name) => name.startsWith('REPORT') && name.endsWith('.md')).length === 1, 'exactly one report')
  assert(!files.some((name) => name.includes('sess-')), 'no per-session files')
  const text = readReport(dir)
  assert(text.includes('Последние сессии:'), 'recent sessions listed')
  assert((text.match(/^- sess-/gm) || []).length <= 5, 'at most 5 sessions listed')
})

await run('report: registry survives a corrupt recommendations.json', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  await runSession(local, { id: 'sess-a', cwd: dir, events: [['pwsh', '[sandbox: file access denied under workspace-write mode]']] })
  fs.writeFileSync(reportPaths(path.join(dir, 'dsh-observations')).recommendations, '{not json', 'utf8')
  await runSession(local, { id: 'sess-b', cwd: dir, events: [['pwsh', '[sandbox: file access denied under workspace-write mode]']] })
  const registry = loadRecommendations(path.join(dir, 'dsh-observations'))
  assert(Object.keys(registry.items).length === 1, 'registry rebuilt')
  assert(readReport(dir).includes('## Отчёт наблюдателя DSH') || readReport(dir).startsWith('# Отчёт'), 'report written')
})

/** Section body of `## title` (up to the next `## `), or '' when absent. */
function section(text, title) {
  const head = `## ${title}`
  const start = text.indexOf(head)
  if (start === -1) return ''
  const rest = text.slice(start + head.length)
  const end = rest.indexOf('\n## ')
  return end === -1 ? rest : rest.slice(0, end)
}

await run('report: recommendation text survives the second session (durable reference)', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  const denial = ['pwsh', '[sandbox: file access denied under workspace-write mode]']
  await runSession(local, { id: 'sess-a', cwd: dir, events: [denial] })
  const first = readReport(dir)
  const text = 'Писать только в рабочую область сессии'
  assert(section(first, 'Новое в этой сессии').includes(`Рекомендация: ${text}`), `full block in session A:\n${first}`)
  assert(section(first, 'Все выданные рекомендации').includes(text), `reference in session A:\n${first}`)

  await runSession(local, { id: 'sess-b', cwd: dir, events: [denial] })
  const second = readReport(dir)
  const reference = section(second, 'Все выданные рекомендации')
  assert(reference.includes(text), `text still present after session B:\n${second}`)
  assert(/1\. \[high\] sandbox_denied · pwsh · «.+» — open, 2 раз/.test(reference), `reference counters:\n${reference}`)
  // "Открыто давно" carries the counter only, no recommendation text.
  const stale = section(second, 'Открыто давно (без повторов)')
  assert(/- \[high\] sandbox_denied · pwsh · «.+» — открыто 2 сессии/.test(stale), `counter line:\n${stale}`)
  assert(!stale.includes('Рекомендация:'), `no text in the counter section:\n${stale}`)
  assert(!stale.includes('### '), 'no full block in the counter section')
})

await run('report: "Новое в этой сессии" is empty after the second session', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  const denial = ['pwsh', '[sandbox: file access denied under workspace-write mode]']
  await runSession(local, { id: 'sess-a', cwd: dir, events: [denial] })
  await runSession(local, { id: 'sess-b', cwd: dir, events: [denial] })
  const fresh = section(readReport(dir), 'Новое в этой сессии')
  assert(fresh.includes('Новых проблем нет'), `nothing new after session B:\n${fresh}`)
  assert(!fresh.includes('Рекомендация:'), `no recommendation announced again:\n${fresh}`)
  assert(!fresh.includes('### '), `no full block again:\n${fresh}`)
})

await run('report: `recommendation` is persisted once and never changes', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  const denial = ['pwsh', '[sandbox: file access denied under workspace-write mode]']
  await runSession(local, { id: 'sess-a', cwd: dir, events: [denial] })
  const registryPath = reportPaths(path.join(dir, 'dsh-observations')).recommendations
  const first = loadRecommendations(path.join(dir, 'dsh-observations'))
  const itemA = Object.values(first.items)[0]
  assert(typeof itemA.recommendation === 'string' && itemA.recommendation.includes('Писать только в рабочую область'), 'recommendation stored')
  assert(Array.isArray(itemA.tools) && itemA.tools.includes('pwsh'), `tools stored, got ${itemA.tools}`)
  assert(typeof itemA.excerpt === 'string' && itemA.excerpt.length > 0 && itemA.excerpt.length <= 200, 'excerpt stored, <=200 chars')
  assert(itemA.firstSeenSession === 'sess-a', `firstSeenSession, got ${itemA.firstSeenSession}`)

  // A later run must not recompute the text, even if the registry was edited.
  const edited = JSON.parse(fs.readFileSync(registryPath, 'utf8'))
  const key = Object.keys(edited.items)[0]
  edited.items[key].recommendation = 'Ручная правка рекомендации.'
  fs.writeFileSync(registryPath, `${JSON.stringify(edited, null, 2)}\n`, 'utf8')
  await runSession(local, { id: 'sess-b', cwd: dir, events: [denial] })
  const second = loadRecommendations(path.join(dir, 'dsh-observations'))
  assert(second.items[key].recommendation === 'Ручная правка рекомендации.', `persisted text kept, got ${second.items[key].recommendation}`)
  assert(readReport(dir).includes('Рекомендация: Ручная правка рекомендации.'), 'report uses the persisted text')
})

await run('report: a resolved problem keeps its text in the reference with status resolved', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  await runSession(local, {
    id: 'sess-a',
    cwd: dir,
    ts: '2026-01-01T00:00:00.000Z',
    events: [['pwsh', '[sandbox: file access denied under workspace-write mode]']],
  })
  for (const [id, ts] of [['sess-b', '2026-01-02T00:00:00.000Z'], ['sess-c', '2026-01-02T00:30:00.000Z'], ['sess-d', '2026-01-02T01:00:00.000Z']]) {
    await runSession(local, { id, cwd: dir, ts, events: [['pwsh', 'CommandNotFoundException']] })
  }
  await runSession(local, { id: 'sess-e', cwd: dir, ts: '2026-01-02T02:00:00.000Z', events: [['pwsh', 'CommandNotFoundException']] })
  const text = readReport(dir)
  const reference = section(text, 'Все выданные рекомендации')
  const line = reference.split('\n').find((entry) => entry.includes('sandbox_denied'))
  assert(line && line.includes('— resolved,'), `resolved status in the reference, got: ${line}`)
  assert(reference.includes('Рекомендация: Писать только в рабочую область сессии'), 'text kept for the resolved one')
  assert(section(text, 'Похоже исправлено').includes('похоже исправлено'), 'resolved section still there')
})

await run('report: a re-render with no changes leaves the file and its mtime alone', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  await runSession(local, { id: 'sess-a', cwd: dir, events: [['pwsh', '[sandbox: file access denied under workspace-write mode]']] })
  const reportPath = reportPaths(path.join(dir, 'dsh-observations')).report
  const before = fs.readFileSync(reportPath, 'utf8')
  const mtimeBefore = fs.statSync(reportPath).mtimeMs
  await new Promise((resolve) => setTimeout(resolve, 20))
  await local.events.get('session/flush')[0](fakeSession('sess-a', dir))
  assert(fs.statSync(reportPath).mtimeMs === mtimeBefore, 'mtime unchanged')
  assert(fs.readFileSync(reportPath, 'utf8') === before, 'content unchanged')
})

/* --------------------------- resolution needs sessions AND real time (И) */

const DENIAL = ['pwsh', '[sandbox: file access denied under workspace-write mode]']
const MISSING = ['pwsh', 'CommandNotFoundException']

await run('report: 3 quiet sessions in 10 minutes do NOT resolve the problem', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  await runSession(local, { id: 'sess-a', cwd: dir, ts: '2026-01-01T00:00:00.000Z', events: [DENIAL] })
  for (const [id, ts] of [['sess-b', '2026-01-01T00:03:00.000Z'], ['sess-c', '2026-01-01T00:06:00.000Z'], ['sess-d', '2026-01-01T00:10:00.000Z']]) {
    await runSession(local, { id, cwd: dir, ts, events: [MISSING] })
  }
  const text = readReport(dir)
  assert(!section(text, 'Похоже исправлено').includes('sandbox_denied'), `not in the resolved section:\n${text}`)
  assert(section(text, 'Открыто давно (без повторов)').includes('sandbox_denied'), `still listed as open:\n${text}`)
  const registry = loadRecommendations(path.join(dir, 'dsh-observations'))
  const item = Object.values(registry.items).find((entry) => entry.category === 'sandbox_denied')
  assert(item && item.status === 'open', `status stays open, got ${item && item.status}`)
  assert(!item.resolvedAt, 'no resolvedAt')
})

await run('report: a resolved problem that appears again returns to open', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  await runSession(local, { id: 'sess-a', cwd: dir, ts: '2026-01-01T00:00:00.000Z', events: [DENIAL] })
  // Quiet run: the denied problem is absent while the command_missing one
  // keeps appearing in each of the three following sessions.
  for (const [id, ts] of [['sess-b', '2026-01-02T00:00:00.000Z'], ['sess-c', '2026-01-02T00:30:00.000Z'], ['sess-d', '2026-01-02T01:00:00.000Z']]) {
    await runSession(local, { id, cwd: dir, ts, events: [MISSING] })
  }
  let registry = loadRecommendations(path.join(dir, 'dsh-observations'))
  const key = Object.keys(registry.items).find((entry) => registry.items[entry].category === 'sandbox_denied')
  // Three quiet sessions AND more than a day have passed, so the denied
  // problem counts as resolved on this very flush.
  assert(registry.items[key].status === 'resolved', `resolved after 3 quiet sessions, got ${registry.items[key].status}`)
  await runSession(local, { id: 'sess-e', cwd: dir, ts: '2026-01-02T01:30:00.000Z', events: [DENIAL] })
  registry = loadRecommendations(path.join(dir, 'dsh-observations'))
  assert(registry.items[key].status === 'open', `back to open, got ${registry.items[key].status}`)
  assert(!registry.items[key].resolvedAt, 'resolvedAt cleared')
  const text = readReport(dir)
  assert(!section(text, 'Похоже исправлено').includes('sandbox_denied'), `not stuck in the resolved section:\n${text}`)
  assert(/1\. \[high\] sandbox_denied .* — open,/.test(section(text, 'Все выданные рекомендации')), 'reference says open')
})

await run('report: two problems of one category render as two distinguishable lines', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  const first = ['run_script', 'exit code: 1 --- stderr --- ValueError: first failure text']
  const second = ['run_script', 'exit code: 1 --- stderr --- KeyError: second, entirely different failure']
  await runSession(local, { id: 'sess-a', cwd: dir, events: [first, second] })
  await runSession(local, { id: 'sess-b', cwd: dir, events: [first, second] })
  const text = readReport(dir)
  const stale = section(text, 'Открыто давно (без повторов)')
    .split('\n')
    .filter((line) => line.includes('command_failed'))
  assert(stale.length === 2, `two compact lines:\n${stale.join('\n')}`)
  assert(stale[0] !== stale[1], 'the two lines differ')
  assert(stale[0].includes('run_script') && stale[0].includes('first failure'), stale[0])
  assert(stale[1].includes('run_script') && stale[1].includes('second'), stale[1])
  const reference = section(text, 'Все выданные рекомендации')
    .split('\n')
    .filter((line) => /^\d+\. \[/.test(line) && line.includes('command_failed'))
  assert(reference.length === 2, `two reference lines:\n${reference.join('\n')}`)
  assert(reference[0] !== reference[1], 'the two reference lines differ')
})

await run('report: an unknown or broken lastSeen blocks the resolution', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  await runSession(local, { id: 'sess-a', cwd: dir, ts: '2026-01-01T00:00:00.000Z', events: [DENIAL] })
  for (const [id, ts] of [['sess-b', '2026-01-02T00:00:00.000Z'], ['sess-c', '2026-01-02T00:30:00.000Z'], ['sess-d', '2026-01-02T01:00:00.000Z']]) {
    await runSession(local, { id, cwd: dir, ts, events: [MISSING] })
  }
  const journalDir = path.join(dir, 'dsh-observations')
  const registry = loadRecommendations(journalDir)
  const key = Object.keys(registry.items).find((entry) => registry.items[entry].category === 'sandbox_denied')
  for (const broken of [undefined, 'not-a-date', '', 42]) {
    const copy = JSON.parse(JSON.stringify(registry))
    copy.items[key].status = 'open'
    delete copy.items[key].resolvedAt
    delete copy.items[key].resolvedAfter
    copy.items[key].lastSeen = broken
    const merged = mergeRecommendations({ registry: copy, issues: [], sessionId: 'sess-z', now: '2026-01-03T01:00:00.000Z' })
    assert(merged.registry.items[key].status === 'open', `lastSeen=${JSON.stringify(broken)} must stay open`)
  }
})

await run('report: humanInterval says "2 дня", "5 часов", "40 минут"', () => {
  assert(humanInterval(2 * 86400000) === '2 дня', humanInterval(2 * 86400000))
  assert(humanInterval(5 * 3600000) === '5 часов', humanInterval(5 * 3600000))
  assert(humanInterval(40 * 60000) === '40 минут', humanInterval(40 * 60000))
  assert(humanInterval(1 * 86400000) === '1 день', humanInterval(86400000))
  assert(humanInterval(11 * 3600000) === '11 часов', humanInterval(11 * 3600000))
  assert(humanInterval(21 * 3600000) === '21 час', humanInterval(21 * 3600000))
  assert(RESOLVE_AFTER_HOURS === 24 && RESOLVE_AFTER_SESSIONS === 3, 'constants')
})

await run('report: real dump with one open and one resolved problem', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  const denial = ['pwsh', '[sandbox: file access denied under workspace-write mode]']
  const missing = ['pwsh', 'CommandNotFoundException']
  const failed = ['run_script', 'exit code: 1 --- stderr --- Traceback (most recent call last):\nValueError: script died']
  await runSession(local, { id: 'sess-a', cwd: dir, ts: '2026-01-01T00:00:00.000Z', events: [denial, missing] })
  await runSession(local, { id: 'sess-b', cwd: dir, ts: '2026-01-02T00:00:00.000Z', events: [failed] })
  for (const [id, ts] of [['sess-c', '2026-01-02T00:30:00.000Z'], ['sess-d', '2026-01-02T01:00:00.000Z']]) {
    await runSession(local, { id, cwd: dir, ts, events: [failed] })
  }
  const text = readReport(dir)
  const registry = loadRecommendations(path.join(dir, 'dsh-observations'))
  const statuses = Object.values(registry.items).map((item) => `${item.category}:${item.status}`).sort()
  assert(statuses.includes('sandbox_denied:resolved'), `one resolved, got ${statuses.join(',')}`)
  assert(statuses.includes('command_failed:open'), `one open, got ${statuses.join(',')}`)
  assert(section(text, 'Похоже исправлено').includes('похоже исправлено: не встречалось 3 сессии и 1 день'), text)
  assert(section(text, 'Открыто давно (без повторов)').includes('command_failed'), text)
  console.log('\n----- REPORT.md dump (real file from the test) -----')
  console.log(text)
  console.log('----- end of dump -----\n')
})

/* ------------------------------------------------------- chat notifications */

/**
 * Plugin instance whose ctx also carries the `agents` service (a chat delivery
 * target) and a `get(name)` lookup, exactly as the DSH context exposes them.
 */
function mountNotify(journalDir, { config = {}, followup = null } = {}) {
  resetJournalState()
  resetNotifyState()
  const registry = []
  const events = new Map()
  const delivered = []
  const agents = new Map()
  agents.set('root', {
    async followup(message) {
      if (followup) return followup(message, delivered)
      delivered.push(message)
    },
  })
  const services = { agents }
  const ctx = {
    on(event, handler) {
      const list = events.get(event) || []
      list.push(handler)
      events.set(event, list)
    },
    tools: { register: (definition) => registry.push(definition) },
    agents,
    get(name) {
      return services[name]
    },
  }
  apply(ctx, { ...(journalDir ? { journalDir } : {}), ...config })
  const tools = new Map(registry.map((definition) => [definition.name, definition]))
  return { tools, events, delivered, agents, services }
}

/** The root session is the one without `header.parentSession`. */
function fakeChildSession(id, cwd, parent) {
  return { id, header: { id, cwd, parentSession: parent }, seq: 0 }
}

await run('notify: buildNotice keeps the summary within 120 chars', () => {
  const notice = buildNotice({ type: 'issue', category: 'command_failed', severity: 'high', tool: 'run_script', excerpt: 'x'.repeat(400) })
  assert(notice.key === 'issue:command_failed', notice.key)
  assert(notice.summary.length <= 120, `summary ${notice.summary.length}`)
  assert(!notice.summary.includes('\n'), 'summary is one line')
  assert(notice.text.includes('Что делать:'), notice.text)
  const stuck = buildNotice({ type: 'stuck', sessionId: 's1', reason: 'too-many-calls', calls: 61, errors: 4 })
  assert(stuck.key === 'stuck:s1:too-many-calls', stuck.key)
  assert(stuck.text.includes('буксует') && stuck.text.includes('61'), stuck.text)
  assert(stuck.summary.length <= 120, 'stuck summary capped')
})

await run('notify: registry dedupes by key and survives a corrupt file', () => {
  const dir = tmpDir()
  const empty = emptyNotifications()
  assert(shouldNotify('issue:budget', empty, { now: Date.now() }), 'first time')
  const marked = markNotified(empty, 'issue:budget', Date.parse('2026-01-01T00:00:00.000Z'))
  assert(marked.sent['issue:budget'].at === '2026-01-01T00:00:00.000Z', 'at recorded')
  assert(!shouldNotify('issue:budget', marked, { now: Date.now() }), 'second time suppressed')
  saveNotifications(dir, marked)
  assert(shouldNotify('issue:budget', loadNotifications(dir), { now: Date.now() }) === false, 'persisted')
  fs.writeFileSync(notificationPaths(dir).notifications, '{ broken', 'utf8')
  assert(loadNotifications(dir).sent && Object.keys(loadNotifications(dir).sent).length === 0, 'corrupt -> empty')
})

await run('notify: a new category is delivered once, a repeat is not', async () => {
  const dir = tmpDir()
  const local = mountNotify(undefined)
  local.events.get('session/created')[0](fakeSession('root', dir))
  const result = local.events.get('tools/result')[0]
  const agent = fakeAgent('root', dir)
  await result(fakeExec('pwsh', agent), { isError: true, text: '[sandbox: file access denied under workspace-write mode]' })
  assert(local.delivered.length === 1, `one notice, got ${local.delivered.length}`)
  await result(fakeExec('pwsh', agent), { isError: true, text: '[sandbox: file access denied under workspace-write mode]' })
  assert(local.delivered.length === 1, `no second notice, got ${local.delivered.length}`)
  const sent = loadNotifications(path.join(dir, 'dsh-observations')).sent
  assert(Object.keys(sent).includes('issue:sandbox_denied'), `registry key, got ${Object.keys(sent).join(',')}`)
})

await run('notify: followup receives a schedule/notice message with a short summary', async () => {
  const dir = tmpDir()
  const local = mountNotify(undefined)
  local.events.get('session/created')[0](fakeSession('root', dir))
  await local.events.get('tools/result')[0](
    fakeExec('pwsh', fakeAgent('root', dir)),
    { isError: true, text: 'CommandNotFoundException: pnpm' },
  )
  const message = local.delivered[0]
  assert(message && message.role === 'user', 'user role')
  assert(message.source.kind === 'schedule' && message.source.form === 'notice', `source ${JSON.stringify(message.source)}`)
  assert(typeof message.source.summary === 'string' && message.source.summary.length <= 120, 'summary length')
  assert(Array.isArray(message.content) && message.content[0].type === 'text', 'text content')
  assert(message.content[0].text.includes('command_missing'), message.content[0].text)
  assert(typeof message.id === 'string' && message.id !== '', 'id')
})

await run('notify: deliverNotice returns false and never throws without an agent', async () => {
  const ctx = { get: () => ({ get: () => undefined }) }
  assert((await deliverNotice(ctx, 'ghost', { text: 'x', summary: 'x' })) === false, 'undefined agent')
  const throwing = { get: () => ({ get: () => ({ followup: async () => { throw new Error('boom') } }) }) }
  assert((await deliverNotice(throwing, 'root', { text: 'x', summary: 'x' })) === false, 'throwing followup')
  assert((await deliverNotice({}, 'root', { text: 'x', summary: 'x' })) === false, 'no service at all')
  assert((await deliverNotice({ get: () => ({ get: () => ({ followup: async () => {} }) }) }, null, { text: 'x' })) === false, 'no session')
})

await run('notify: no createUserMessage factory -> message is built by hand and still delivered', async () => {
  const ctx = { get: () => ({ get: () => ({ followup: async () => {} }) }) }
  let seen = null
  const withFollowup = {
    get: () => ({ get: () => ({ followup: async (message) => { seen = message } }) }),
  }
  assert((await deliverNotice(ctx, 'root', { text: 'ручной', summary: 'ручной' })) === true, 'delivered')
  assert((await deliverNotice(withFollowup, 'root', { text: 'ручной', summary: 'ручной' })) === true, 'delivered 2')
  assert(seen.source.kind === 'schedule' && seen.source.form === 'notice', 'manual source')
  assert(seen.content[0].text === 'ручной', 'manual text')
})

await run('notify: a notice without a known root session is not sent', async () => {
  const dir = tmpDir()
  const local = mountNotify(undefined)
  // No session/created: the root session is unknown.
  await local.events.get('tools/result')[0](fakeExec('pwsh', fakeAgent('s1', dir)), { isError: true, text: 'CommandNotFoundException' })
  assert(local.delivered.length === 0, `nothing delivered, got ${local.delivered.length}`)
  assert(loadIssues(path.join(dir, 'dsh-observations')).issues.length === 1, 'journal still written')
})

await run('notify: notify=false disables every notice', async () => {
  const dir = tmpDir()
  const local = mountNotify(undefined, { config: { notify: false } })
  local.events.get('session/created')[0](fakeSession('root', dir))
  const agent = fakeAgent('root', dir)
  const result = local.events.get('tools/result')[0]
  await result(fakeExec('pwsh', agent), { isError: true, text: 'CommandNotFoundException' })
  for (let i = 0; i < 70; i += 1) await result(fakeExec('read', agent), { text: 'ok' })
  assert(local.delivered.length === 0, `no notices, got ${local.delivered.length}`)
  assert(!fs.existsSync(notificationPaths(path.join(dir, 'dsh-observations')).notifications), 'no registry written')
})

await run('notify: a child session reports into the root session chat', async () => {
  const dir = tmpDir()
  const local = mountNotify(undefined)
  local.events.get('session/created')[0](fakeSession('root', dir))
  local.events.get('session/created')[0](fakeChildSession('child', dir, 'root'))
  await local.events.get('tools/result')[0](fakeExec('pwsh', fakeAgent('child', dir)), { isError: true, text: 'CommandNotFoundException' })
  assert(local.delivered.length === 1, 'delivered')
  assert(rootSession() === 'root', `root kept, got ${rootSession()}`)
})

await run('notify: stuck too-many-calls fires once at 60 calls, the 61st adds nothing', async () => {
  const dir = tmpDir()
  const local = mountNotify(undefined)
  local.events.get('session/created')[0](fakeSession('root', dir))
  const agent = fakeAgent('root', dir)
  const result = local.events.get('tools/result')[0]
  for (let i = 0; i < 60; i += 1) await result(fakeExec('read', agent), { text: 'ok' })
  assert(local.delivered.length === 0, `60 calls is not yet too many, got ${local.delivered.length}`)
  await result(fakeExec('read', agent), { text: 'ok' })
  const stuck = local.delivered.filter((message) => message.source.summary.includes('буксует'))
  assert(stuck.length === 1, `one stuck notice, got ${stuck.length}`)
  assert(loadNotifications(path.join(dir, 'dsh-observations')).sent['stuck:root:too-many-calls'], 'registry key')
  await result(fakeExec('read', agent), { text: 'ok' })
  const again = local.delivered.filter((message) => message.source.summary.includes('буксует'))
  assert(again.length === 1, `61st call adds nothing, got ${again.length}`)
})

await run('notify: stuck retry-loop after three identical failing calls', async () => {
  const dir = tmpDir()
  const local = mountNotify(undefined)
  local.events.get('session/created')[0](fakeSession('root', dir))
  const agent = fakeAgent('root', dir)
  const exec = { ...fakeExec('pwsh', agent), arguments: { command: 'pnpm build' } }
  const result = local.events.get('tools/result')[0]
  await result(exec, { isError: true, text: 'CommandNotFoundException: pnpm' })
  await result(exec, { isError: true, text: 'CommandNotFoundException: pnpm' })
  assert(!loadNotifications(path.join(dir, 'dsh-observations')).sent['stuck:root:retry-loop'], 'two is not enough')
  await result(exec, { isError: true, text: 'CommandNotFoundException: pnpm' })
  assert(loadNotifications(path.join(dir, 'dsh-observations')).sent['stuck:root:retry-loop'], 'third fires')
})

await run('notify: stuck too-long after 21 minutes from the first call', async () => {
  const dir = tmpDir()
  const local = mountNotify(undefined)
  local.events.get('session/created')[0](fakeSession('root', dir))
  const tracker = createStuckTracker()
  const start = Date.parse('2026-01-01T00:00:00.000Z')
  const state = tracker.record({ sessionId: 'root', tool: 'read', args: {}, isError: false, now: start })
  assert(stuckReasons(state, { now: start + 20 * 60000 }).length === 0, '20 minutes is not yet too long')
  const later = tracker.record({ sessionId: 'root', tool: 'read', args: {}, isError: false, now: start + 21 * 60000 })
  const reasons = stuckReasons(later, { now: start + 21 * 60000 })
  assert(reasons.some((entry) => entry.reason === 'too-long'), `too-long expected, got ${JSON.stringify(reasons)}`)
  const notice = buildNotice({ type: 'stuck', sessionId: 'root', ...reasons.find((entry) => entry.reason === 'too-long') })
  assert(notice.key === 'stuck:root:too-long' && notice.text.includes('21'), notice.text)
  tracker.forget('root')
  assert(tracker.size() === 0, 'state cleared on flush')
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
