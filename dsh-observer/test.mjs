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
  registerFixCommand,
  resetJournalState,
  resetNotifyState,
  resolveJournalDir,
  resultText,
  rootSession,
  stuckReasons,
} from './index.js'
import { DEFAULT_TARGET_TITLE, createTargetResolver, findTargetSession, normalizeTitle } from './target.js'
import {
  buildNotice,
  clip,
  deliverNotice,
  emptyNotifications,
  highIssueKey,
  isNoiseIssue,
  loadNotifications,
  markNotified,
  notificationPaths,
  saveNotifications,
  shouldNotify,
  toSummary,
} from './notify.js'
import {
  classify,
  loadSolutions,
  looksLikeMojibake,
  matchSolution,
  readableExcerpt,
  repairMojibake,
  resetSolutionsCache,
  solutionsFile,
} from './classifier.js'
import {
  JOURNAL_MAX_BYTES,
  dedupeKey,
  journalPaths,
  loadIssues,
  normalizeForDedupe,
  recordEvent,
  resolveIssue,
  resolveIssueByKey,
} from './store.js'
import {
  RESOLVE_AFTER_HOURS,
  RESOLVE_AFTER_SESSIONS,
  humanInterval,
  loadRecommendations,
  mergeRecommendations,
  recommendationFor,
  renderReport,
  reportPaths,
  sortOpenIssues,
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

await run('regression: a clean wait_agent poll answer is not a stall', () => {
  // wait_agent answers `{"timedOut":true}` when its timeout expired — that is a
  // NORMAL poll result (the lead is expected to poll a sub-agent), not evidence
  // that anything is stuck. The real stall evidence is `isError`, a text saying
  // the sub-agent did not finish, or an observer_log report.
  const poll = classify({ toolName: 'wait_agent', text: '{"timedOut":true}', isError: false })
  assert(poll === null, `timedOut:true is a plain poll, got ${poll && poll.category}`)

  const clean = classify({ toolName: 'wait_agent', text: '{"timedOut":false}', isError: false })
  assert(clean === null, `timedOut:false is a clean wait, got ${clean && clean.category}`)

  const spaced = classify({ toolName: 'wait_agent', text: '{"timedOut": true}', isError: false })
  assert(spaced === null, `spaced json form is a poll too, got ${spaced && spaced.category}`)

  const stillRunning = classify({ toolName: 'wait_agent', text: '{"timedOut":false,"note":"still running"}', isError: false })
  assert(stillRunning !== null && stillRunning.category === 'subagent_stall', 'still running is a stall')
})

await run('regression: job waits are watched, plain job output is not', () => {
  const stalled = classify({ toolName: 'job_output', text: '{"timedOut":true}', isError: false })
  assert(stalled === null, `a job poll answer is not a stall, got ${stalled && stalled.category}`)

  const flagged = classify({ toolName: 'job_output', text: '{"timedOut":true}', isError: true })
  assert(flagged !== null && flagged.category === 'subagent_stall', `a flagged job wait is a stall, got ${flagged && flagged.category}`)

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
  // The solution registry answers by symptom (its wording is the fix for this exact
  // text); without it the category table is the fallback. Both stay concrete.
  const concrete = text.includes('писать только в рабочую область') || text.includes('Писать только в рабочую область')
  assert(concrete || /\[sandbox: file access denied/.test(text), `concrete recommendation:\n${text.slice(0, 600)}`)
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
  const concrete = text.includes('Рекомендация: Писать только в рабочую область сессии')
  assert(concrete || /Рекомендация: Писать только внутри рабочей области сессии/.test(text), 'text kept in the reference')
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
  // The registry answers this symptom with its own wording; the category table
  // (fallback) says "Писать только в рабочую область сессии". Either way the
  // text is the SAME one in both sections and survives the next session.
  const match = section(first, 'Новое в этой сессии').match(/Рекомендация: (.+)/)
  assert(match !== null, `full block in session A:\n${first}`)
  const text = match[1].trim()
  assert(/рабоч\S* (?:область|области)/.test(text), `concrete recommendation in session A: ${text}`)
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
  // Concrete text, whichever source it came from: the solution registry (by
  // symptom) or the per-category table (fallback).
  const concrete = typeof itemA.recommendation === 'string'
    && (/рабоч\S* (?:область|области)/.test(itemA.recommendation) || /file access denied/.test(itemA.recommendation))
  assert(concrete, `recommendation stored, got ${itemA.recommendation}`)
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
  const concrete = reference.includes('Рекомендация: Писать только в рабочую область сессии')
  assert(concrete || /Рекомендация: Писать только внутри рабочей области сессии/.test(reference), 'text kept for the resolved one')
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
  // A refusal of the DSH profile is noise: it is journalled but never announced,
  // so the count below is the category notice alone.
  const denial = `[sandbox: file access denied under workspace-write mode] C:\\Users\\u\\.dsh\\profiles\\desktop\\cordis.patch.yml`
  await result(fakeExec('pwsh', agent), { isError: true, text: denial })
  assert(local.delivered.length === 0, `noise is not announced, got ${local.delivered.length}`)
  await result(fakeExec('pwsh', agent), { isError: true, text: 'CommandNotFoundException: pnpm' })
  assert(local.delivered.length === 1, `one notice, got ${local.delivered.length}`)
  // Different arguments AND excerpt: three identical failing calls in a row
  // would also trip the (unrelated) retry-loop detector.
  const other = { ...fakeExec('pwsh', agent), arguments: { command: 'tsc --noEmit' } }
  await result(other, { isError: true, text: 'CommandNotFoundException: tsc' })
  assert(local.delivered.length === 1, `no second notice, got ${local.delivered.length}`)
  const sent = loadNotifications(path.join(dir, 'dsh-observations')).sent
  assert(Object.keys(sent).includes('issue:command_missing'), `registry key, got ${Object.keys(sent).join(',')}`)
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

/* ------------------------------------------- delivery: inject, not followup */

/** Plugin instance whose agent records which delivery method was used. */
function mountDelivery(journalDir, { inject = true, followup = true } = {}) {
  resetJournalState()
  resetNotifyState()
  const calls = []
  const events = new Map()
  const agents = new Map()
  const agent = {}
  if (inject) agent.inject = async (message) => { calls.push({ method: 'inject', message }) }
  if (followup) agent.followup = async (message) => { calls.push({ method: 'followup', message }) }
  agents.set('root', agent)
  const ctx = {
    on(event, handler) {
      const list = events.get(event) || []
      list.push(handler)
      events.set(event, list)
    },
    tools: { register() {} },
    agents,
    get: (name) => (name === 'agents' ? agents : undefined),
  }
  apply(ctx, { ...(journalDir ? { journalDir } : {}) })
  return { calls, events }
}

await run('deliverNotice: uses inject when available (a report must not start a turn)', async () => {
  const dir = tmpDir()
  const local = mountDelivery(undefined)
  local.events.get('session/created')[0](fakeSession('root', dir))
  await local.events.get('tools/result')[0](
    fakeExec('pwsh', fakeAgent('root', dir)),
    { isError: true, text: 'CommandNotFoundException: pnpm' },
  )
  assert(local.calls.length === 1, `one delivery, got ${local.calls.length}`)
  assert(local.calls[0].method === 'inject', `inject expected, got ${local.calls[0].method}`)
  const message = local.calls[0].message
  assert(message.role === 'user' && message.source.kind === 'schedule', 'same message shape as before')
  assert(message.source.summary.length <= 120, `summary ${message.source.summary.length}`)
  assert(message.content[0].text.includes('Почини'), 'the notice itself says what to do next')
})

await run('deliverNotice: falls back to followup when the agent has no inject', async () => {
  const dir = tmpDir()
  const local = mountDelivery(undefined, { inject: false })
  local.events.get('session/created')[0](fakeSession('root', dir))
  await local.events.get('tools/result')[0](
    fakeExec('pwsh', fakeAgent('root', dir)),
    { isError: true, text: 'CommandNotFoundException: pnpm' },
  )
  assert(local.calls.length === 1, `one delivery, got ${local.calls.length}`)
  assert(local.calls[0].method === 'followup', `followup expected, got ${local.calls[0].method}`)
  assert(local.calls[0].message.source.summary.length <= 120, 'summary capped in the fallback too')
})

await run('deliverNotice: a throwing inject is contained and never breaks the turn', async () => {
  const dir = tmpDir()
  resetJournalState()
  resetNotifyState()
  const events = new Map()
  const agents = new Map([['root', { async inject() { throw new Error('boom') } }]])
  apply(
    {
      on(event, handler) {
        const list = events.get(event) || []
        list.push(handler)
        events.set(event, list)
      },
      tools: { register() {} },
      agents,
      get: (name) => (name === 'agents' ? agents : undefined),
    },
    { journalDir: path.join(dir, 'dsh-observations') },
  )
  events.get('session/created')[0](fakeSession('root', dir))
  await events.get('tools/result')[0](
    fakeExec('pwsh', fakeAgent('root', dir)),
    { isError: true, text: 'CommandNotFoundException: pnpm' },
  )
  // The journal write happened anyway: a delivery failure costs a notice, not data.
  assert(loadIssues(path.join(dir, 'dsh-observations')).issues.length === 1, 'journal still written')
})

/* ----------------------------------------------- report of NEW high problems */

await run('report: one new high problem is announced once, a repeat adds nothing', async () => {
  const dir = tmpDir()
  const local = mountNotify(undefined)
  local.events.get('session/created')[0](fakeSession('root', dir))
  const agent = fakeAgent('root', dir)
  const result = local.events.get('tools/result')[0]
  // The high problems of a pass are announced at its end, not per event.
  const endOfPass = local.events.get('agent/turn-stopping')[0]
  await result(fakeExec('pwsh', agent), { isError: true, text: 'Duplicate agent preset "coder"' })
  await endOfPass()
  const reports = () => local.delivered.filter((message) => message.source.summary.includes('серьёзн'))
  assert(reports().length === 1, `one report, got ${reports().length}`)
  const text = reports()[0].content[0].text
  assert(text.includes('config_error'), text)
  assert(text.includes('Почини'), 'call to action present')
  assert(reports()[0].source.summary.length <= 120, 'summary capped')
  // A second pass over the same problem announces nothing new.
  const again = { ...fakeExec('pwsh', agent), arguments: { command: 'other' } }
  await result(again, { isError: true, text: 'Duplicate agent preset "coder"' })
  await endOfPass()
  assert(reports().length === 1, `no second report, got ${reports().length}`)
})

await run('report: several new high problems in one pass -> ONE summary notice', async () => {
  const dir = tmpDir()
  const local = mountNotify(undefined)
  local.events.get('session/created')[0](fakeSession('root', dir))
  const result = local.events.get('tools/result')[0]
  const endOfPass = local.events.get('agent/turn-stopping')[0]
  // Three distinct high problems (different categories and excerpts).
  await result(fakeExec('pwsh', fakeAgent('root', dir)), { isError: true, text: 'Duplicate agent preset "coder"' })
  await result(fakeExec('pwsh', fakeAgent('root', dir)), { isError: true, text: 'Unknown model deepseek-x' })
  await result(fakeExec('closerouter_billing', fakeAgent('root', dir)), { isError: true, text: 'insufficient balance: 0.02 USD' })
  // One pass, one flush: three findings must not become three messages.
  await endOfPass()
  const reports = local.delivered.filter((message) => message.source.summary.includes('серьёзн'))
  assert(reports.length === 1, `ONE batch notice, got ${reports.length}`)
  const text = reports[0].content[0].text
  assert(text.includes('3 новые серьёзные проблемы'), `count in the text:\n${text}`)
  for (const category of ['config_error', 'budget']) assert(text.includes(category), `category ${category}:\n${text}`)
  assert(reports[0].source.summary.length <= 120, 'batch summary capped')
  // Each issue is marked, so a later pass does not repeat them.
  const sent = loadNotifications(path.join(dir, 'dsh-observations')).sent
  const highKeys = Object.keys(sent).filter((key) => key.startsWith('high:'))
  assert(highKeys.length === 3, `three high keys, got ${highKeys.join(',')}`)
  assert(Object.keys(sent).some((key) => key.startsWith('high-batch:')), 'batch key marked')
})

await run('isNoiseIssue: three noise kinds are recognised, a real problem is not', () => {
  const noise = [
    { category: 'sandbox_denied', severity: 'high', excerpt: '[sandbox: file access denied under workspace-write mode] C:\\Users\\u\\.dsh\\profiles\\desktop\\cordis.patch.yml' },
    { category: 'sandbox_denied', severity: 'high', excerpt: 'Error: EPERM: operation not permitted, open ...app.asar\\dsh\\node_modules' },
    { category: 'command_failed', severity: 'medium', excerpt: 'exit code: 1 --- stderr --- file:///C:/Users/843E~1/AppData/Local/Temp/dsh-run-23564-mxlszq29-1n9zea.mjs:3 console.log' },
    { category: 'tool_error', severity: 'low', excerpt: 'Error: web fetch failed: the connection timed out (UND_ERR_CONNECT_TIMEOUT): Connect Timeout Error' },
  ]
  for (const issue of noise) assert(isNoiseIssue(issue), `noise expected: ${issue.excerpt.slice(0, 60)}`)
  const real = { category: 'config_error', severity: 'high', excerpt: 'Duplicate agent preset "coder"' }
  assert(!isNoiseIssue(real), 'a broken preset is a real problem')
  assert(!isNoiseIssue({ category: 'command_missing', severity: 'medium', excerpt: 'CommandNotFoundException: pnpm' }), 'a missing command is real')
  assert(!isNoiseIssue(null) && !isNoiseIssue({}), 'garbage is not noise')
})

await run('noise: stays in the journal and in the report, but is never reported in chat', async () => {
  const dir = tmpDir()
  const local = mountNotify(undefined)
  local.events.get('session/created')[0](fakeSession('root', dir))
  const agent = fakeAgent('root', dir)
  const result = local.events.get('tools/result')[0]
  const denial = '[sandbox: file access denied under workspace-write mode] C:\\Users\\u\\.dsh\\profiles\\desktop\\cordis.patch.yml'
  await result(fakeExec('pwsh', agent), { isError: true, text: denial })
  // The journal keeps it...
  const journalDir = path.join(dir, 'dsh-observations')
  assert(loadIssues(journalDir).issues.length === 1, 'issue recorded')
  // ...and no notice of any kind was sent for it.
  assert(local.delivered.length === 0, `no chat notice for noise, got ${local.delivered.length}`)
  // The end-of-session report still contains it.
  writeSessionReport(journalDir, { sessionId: 'root', cwd: dir })
  const report = fs.readFileSync(reportPaths(journalDir).report, 'utf8')
  assert(report.includes('sandbox_denied'), 'noise is still in REPORT.md')
})

await run('observer_report: header counters, recommendation text and the "Почини" hint', async () => {
  const dir = tmpDir()
  const local = mount(dir).tools
  // `mount(dir)` pins the journal to `dir` itself (config.journalDir), so the
  // fixture must write into the same directory the tool reads.
  recordEvent(dir, { category: 'config_error', severity: 'high', tool: 'pwsh', excerpt: 'Duplicate agent preset "coder"' })
  recordEvent(dir, { category: 'command_missing', severity: 'medium', tool: 'pwsh', excerpt: 'CommandNotFoundException: pnpm' })
  recordEvent(dir, { category: 'tool_error', severity: 'low', tool: 'read', excerpt: 'Error: web fetch failed: the connection timed out (UND_ERR_CONNECT_TIMEOUT)' })
  const out = await local.get('observer_report').execute({ days: 0 }, exec(dir))
  assert(/Всего: 3 · открыто: 3 · решено: 0 · новых high: 1\./.test(out.text), `header:\n${out.text}`)
  // Sorted by severity: high first, then medium. The low network timeout is
  // filtered as noise, so it is NOT in the list — it is counted on its own line.
  const order = ['config_error', 'command_missing'].map((category) => out.text.indexOf(category))
  assert(order.every((at) => at !== -1), `real categories listed:\n${out.text}`)
  assert(order[0] < order[1], `sorted by severity:\n${out.text}`)
  assert(!/\[low\]/.test(out.text), `noise is not in the list:\n${out.text}`)
  assert(out.text.includes('Рекомендация: Проверить пресеты агентов'), 'recommendation text present')
  assert(/1 проблема скрыта/.test(out.text), `noise line:\n${out.text}`)
  assert(out.text.trimEnd().includes('Напишите «Почини», чтобы исправить открытые проблемы.'), 'hint last')
})

await run('observer_report: an empty journal says there are no problems', async () => {
  const dir = tmpDir()
  // `mount(dir)` pins the journal to `dir`; an empty journal must be a real
  // file there (issues.json), not a missing directory.
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(journalPaths(dir).issues, `${JSON.stringify({ version: 1, issues: [] }, null, 2)}\n`, 'utf8')
  const out = await mount(dir).tools.get('observer_report').execute({ days: 0 }, exec(dir))
  assert(out.text.includes('Проблем нет'), out.text)
  assert(!out.text.includes('Напишите'), 'no call to action when there is nothing to fix')
})

await run('clip/toSummary: a long text is cut to 120 characters', () => {
  const long = 'x'.repeat(400)
  assert(clip(long).length === 120, `clip ${clip(long).length}`)
  assert(clip(long).endsWith('…'), 'ellipsis')
  assert(clip('short') === 'short', 'short text untouched')
  const summary = toSummary(`${long}\nsecond line`)
  assert(summary.length <= 120, `toSummary ${summary.length}`)
  assert(!summary.includes('\n'), 'one line')
})

/* -------------------------------------------------------------- fix command */

await run('fix command: registers under the validator name and returns a short task', () => {
  const dir = tmpDir()
  resetJournalState()
  resetNotifyState()
  const registered = []
  const ctx = {
    on() {},
    tools: { register() {} },
    commands: { register: (definition) => registered.push(definition) },
  }
  apply(ctx, { journalDir: path.join(dir, 'dsh-observations') })
  assert(registered.length === 1, `one command, got ${registered.length}`)
  const definition = registered[0]
  assert(/^[a-z][a-z0-9_-]*$/.test(definition.name), `validator name, got ${definition.name}`)
  assert(definition.name === 'fix', definition.name)
  assert(typeof definition.description === 'string' && definition.description.trim() !== '', 'description')
  recordEvent(path.join(dir, 'dsh-observations'), { category: 'config_error', severity: 'high', excerpt: 'Duplicate agent preset' })
  const result = definition.handler({ rawInput: '', agent: null, signal: new AbortController().signal })
  assert(result.kind === 'success', `kind ${result.kind}`)
  assert(result.text.includes('observer_report'), 'the task starts from the report')
  assert(result.text.includes('observer_resolve'), 'each issue is closed through the tool')
  assert(result.text.includes('по ОДНОЙ'), 'one problem at a time')
})

await run('fix command: a composition without ctx.commands is not an error', () => {
  assert(registerFixCommand({ on() {}, tools: { register() {} } }) === false, 'missing registry')
  assert(registerFixCommand({ commands: { register() { throw new Error('duplicate') } } }) === false, 'a rejecting registry never throws')
  assert(registerFixCommand(null) === false, 'no ctx at all')
})

/* -------------------------------- false failures: exec output is DATA, not a failure */

await run('classify: exec output with marker words and exit 0 is NOT a failure', () => {
  // The real incident: a printed test log and a file listing were reported as
  // two high `sandbox_denied` problems, because their text merely contained
  // "FAIL" / "sandbox_denied" / "access denied".
  const dumps = [
    '=== строки, начинающиеся с FAIL ===\n211: FAIL report: one new high problem is announced once',
    'Name             Length\n----             ------\nclassifier.js    11480\ncordis.patch.yml   691',
    'PASS noise: sandbox_denied stays in the journal and in the report',
    'notify.js:126:const DENIAL_TEXT = /sandbox: file access denied|access denied under/i',
    'commit: fix access denied under workspace-write mode',
    'error: 0 problems found',
  ]
  for (const text of dumps) {
    assert(classify({ toolName: 'pwsh', text, isError: false }) === null, `zero exit, got ${classify({ toolName: 'pwsh', text, isError: false })?.category}: ${text.slice(0, 40)}`)
    // A reported exit status of 0 is authoritative too.
    assert(classify({ toolName: 'pwsh', text, isError: false, exitCode: 0 }) === null, `exitCode 0: ${text.slice(0, 40)}`)
  }
})

await run('classify: a real exec failure is still caught', () => {
  const cases = [
    ['exit code + payload', { toolName: 'pwsh', text: 'exit code: 1\nError: EPERM: operation not permitted, open app.asar', isError: false }, 'sandbox_denied'],
    ['reported exitCode 1 + payload', { toolName: 'pwsh', text: 'Error: build failed', isError: false, exitCode: 1 }, 'command_failed'],
    ['harness flagged', { toolName: 'pwsh', text: 'CommandNotFoundException: pnpm', isError: true }, 'command_missing'],
    ['bare refusal banner', { toolName: 'pwsh', text: '[sandbox: file access denied under workspace-write mode]', isError: false }, 'sandbox_denied'],
    ['bare ru cmdlet banner', { toolName: 'pwsh', text: 'pnpm : не распознано как имя командлета', isError: false }, 'command_missing'],
  ]
  for (const [label, input, expected] of cases) {
    const verdict = classify(input)
    assert(verdict !== null && verdict.category === expected, `${label}: expected ${expected}, got ${verdict && verdict.category}`)
  }
})

/* ------------------------------------------- excerpt: one readable line, no dump */

await run('readableExcerpt: drops table headers and separators, keeps the point', () => {
  const listing = 'Name             Length\n----             ------\nclassifier.js    11480\ncordis.patch.yml   691'
  const fromListing = readableExcerpt(listing)
  assert(!/----/.test(fromListing), `no separator rule: ${fromListing}`)
  assert(!/^Name Length$/.test(fromListing), `no table header: ${fromListing}`)
  const log = '=== строки, начинающиеся с FAIL ===\n211: FAIL report: one new high problem is announced once'
  const fromLog = readableExcerpt(log)
  assert(!fromLog.startsWith('==='), `no section banner: ${fromLog}`)
  assert(fromLog.includes('FAIL report'), `the informative line survives: ${fromLog}`)
  assert(!fromLog.includes('\n'), 'one line only')
})

await run('readableExcerpt: cut on a word boundary, never mid-word', () => {
  const long = 'Error: ' + 'word '.repeat(80)
  const out = readableExcerpt(long)
  assert(out.length <= 160, `length ${out.length}`)
  assert(out.endsWith('…'), 'ellipsis marks the cut')
  // The character before the ellipsis must end a word, not slice one.
  const body = out.slice(0, -1)
  assert(!/word$/.test(body.slice(-4)) || body.endsWith('word'), 'cut after a whole word')
  assert(/word$/.test(body), `cut on a boundary: ${JSON.stringify(body.slice(-12))}`)
})

/* ------------------------------------- encoding: Russian stays UTF-8 end to end */

await run('encoding: mojibake excerpt is repaired, Russian round-trips byte-for-byte', () => {
  const clean = '=== строки, начинающиеся с fail ==='
  // The exact corruption: UTF-8 bytes read through windows-1251.
  const misread = new TextDecoder('windows-1251').decode(Buffer.from(clean, 'utf8'))
  assert(misread !== clean, 'the fixture really is mojibake')
  assert(/СЃ|РЅ|Рѕ/.test(misread), `fixture looks broken: ${misread}`)
  assert(looksLikeMojibake(misread), 'detected as mojibake')
  assert(repairMojibake(misread) === clean, `repaired: ${repairMojibake(misread)}`)
  // The key built from the broken text equals the key built from clean text.
  const brokenKey = highIssueKey({ category: 'sandbox_denied', excerpt: misread })
  const cleanKey = highIssueKey({ category: 'sandbox_denied', excerpt: clean })
  assert(brokenKey === cleanKey, `key repaired:\n${brokenKey}\n${cleanKey}`)
  assert(!/СЃ|РЅ|РІ|Рѕ/.test(brokenKey), `no mojibake in the key: ${brokenKey}`)
  // JSON round-trip is byte-identical.
  const back = JSON.parse(JSON.stringify({ key: cleanKey, excerpt: readableExcerpt(misread) }))
  assert(back.key === cleanKey, 'key round-trips')
  assert(back.excerpt === clean, `excerpt round-trips: ${back.excerpt}`)
  assert(Buffer.from(back.excerpt, 'utf8').equals(Buffer.from(clean, 'utf8')), 'same UTF-8 bytes')
})

await run('encoding: real Russian is never touched by the guard', () => {
  const texts = [
    'Ошибка: файл не найден',
    'Проверить пресеты агентов и модели в cordis.patch.yml',
    'Наблюдатель DSH: новая проблема — config_error (high).',
    'Рекомендация: читать stderr перед повтором',
  ]
  for (const text of texts) {
    assert(!looksLikeMojibake(text), `not mojibake: ${text}`)
    assert(repairMojibake(text) === text, `untouched: ${text}`)
  }
})

await run('encoding: a delivered notice carries clean Russian', async () => {
  const dir = tmpDir()
  const local = mountNotify(undefined)
  local.events.get('session/created')[0](fakeSession('root', dir))
  const misread = new TextDecoder('windows-1251').decode(Buffer.from('=== строки, начинающиеся с fail ===', 'utf8'))
  await local.events.get('tools/result')[0](
    fakeExec('pwsh', fakeAgent('root', dir)),
    { isError: true, text: `[sandbox: file access denied] ${misread}` },
  )
  await local.events.get('agent/turn-stopping')[0]()
  for (const message of local.delivered) {
    const text = message.content[0].text
    assert(!/СЃ|РЅ|Рѕ/.test(text), `no mojibake in the notice:\n${text}`)
    assert(!/СЃ|РЅ|Рѕ/.test(message.source.summary), `no mojibake in the summary: ${message.source.summary}`)
  }
})

/* --------------------------------------- dedicated session «Проблемы DSH» */

const WS = 'C:/Users/Никита/Documents/deepseek-harness/default-workspace'
const OTHER_WS = 'C:/Users/Никита/Documents/other-project'

/** A session record as `sessionQuery.filterSessions` returns it. */
function sessionRecord(id, cwd, title, createdAt = 1000) {
  return { header: { id, cwd, createdAt, title }, live: true, persisted: true }
}

await run('target: finds «Проблемы DSH» in the requested workspace', () => {
  assert(DEFAULT_TARGET_TITLE === 'Проблемы DSH', `default title ${DEFAULT_TARGET_TITLE}`)
  const sessions = [
    sessionRecord('sess-a', WS, 'Проблемы DSH', 2000),
    sessionRecord('sess-b', WS, 'Рефакторинг плагина', 3000),
  ]
  assert(findTargetSession(sessions, 'Проблемы DSH', { workspace: WS }) === 'sess-a', 'exact match')
  // The workspace comparison must survive a different slash and case spelling.
  const slashed = WS.replace(/\//g, '\\')
  assert(findTargetSession(sessions, 'Проблемы DSH', { workspace: slashed }) === 'sess-a', 'backslashes')
})

await run('target: title match ignores case and extra spaces', () => {
  const sessions = [
    sessionRecord('sess-a', WS, 'Проблемы DSH', 2000),
    sessionRecord('sess-b', WS, 'Рефакторинг', 3000),
  ]
  assert(normalizeTitle('  проблемы   dsh  ') === 'проблемы dsh', 'normalized')
  assert(findTargetSession(sessions, '  проблемы dsh  ', { workspace: WS }) === 'sess-a', 'lower case')
  assert(findTargetSession(sessions, 'ПРОБЛЕМЫ    DSH', { workspace: WS }) === 'sess-a', 'upper case + spaces')
  assert(findTargetSession([sessionRecord('sess-c', WS, '  проблемы   dsh ')],
    'Проблемы DSH', { workspace: WS }) === 'sess-c', 'title itself untidy')
})

await run('target: a look-alike title in another workspace is never picked', () => {
  const sessions = [
    sessionRecord('sess-other', OTHER_WS, 'Проблемы DSH', 9000),
    sessionRecord('sess-mine', WS, 'Проблемы DSH', 1000),
  ]
  assert(findTargetSession(sessions, 'Проблемы DSH', { workspace: WS }) === 'sess-mine', 'workspace wins over age')
  assert(findTargetSession([sessionRecord('sess-other', OTHER_WS, 'Проблемы DSH')],
    'Проблемы DSH', { workspace: WS }) === null, 'other workspace only -> null')
  assert(findTargetSession([sessionRecord('sess-x', WS, 'Проблемы DSH (старая)')],
    'Проблемы DSH', { workspace: WS }) === null, 'a longer title is not a match')
})

await run('target: DSH own title generation still matches the wanted session', () => {
  // Live defect: the user asked for «Проблемы DSH», but DSH titled the session
  // itself as «Проблемы с DSH». Strict equality missed it and every notice fell
  // back to the root session. Service words must not decide the match.
  const ws = WS
  assert(findTargetSession([sessionRecord('sess-live', ws, 'Проблемы с DSH')],
    'Проблемы DSH', { workspace: ws }) === 'sess-live', 'service word «с» is ignored')
  assert(findTargetSession([sessionRecord('sess-live', ws, 'Проблемы DSH')],
    'Проблемы с DSH', { workspace: ws }) === 'sess-live', 'and the other way round')
  assert(findTargetSession([sessionRecord('sess-live', ws, '  проблемы   С dsh ')],
    'Проблемы DSH', { workspace: ws }) === 'sess-live', 'case and spacing too')
  // A title that carries EXTRA significant words is still a different session.
  assert(findTargetSession([sessionRecord('sess-live', ws, 'Доклады в сессию Проблемы DSH')],
    'Проблемы DSH', { workspace: ws }) === null, 'extra significant words -> no match')
  assert(findTargetSession([sessionRecord('sess-live', ws, 'Загрузка улучшений DSH в GitHub')],
    'Проблемы DSH', { workspace: ws }) === null, 'unrelated title -> no match')
  // Dropping a significant word must not match either.
  assert(findTargetSession([sessionRecord('sess-live', ws, 'Проблемы')],
    'Проблемы DSH', { workspace: ws }) === null, 'missing token -> no match')
})

await run('target: several matches -> the freshest one', () => {
  const sessions = [
    sessionRecord('sess-old', WS, 'Проблемы DSH', 1000),
    sessionRecord('sess-new', WS, 'Проблемы DSH', 5000),
    sessionRecord('sess-mid', WS, 'Проблемы DSH', 3000),
  ]
  assert(findTargetSession(sessions, 'Проблемы DSH', { workspace: WS }) === 'sess-new', 'newest createdAt')
  // Equal creation time: the later human prompt wins.
  const sameAge = [
    { ...sessionRecord('sess-p1', WS, 'Проблемы DSH', 1000), lastPromptAt: 10 },
    { ...sessionRecord('sess-p2', WS, 'Проблемы DSH', 1000), lastPromptAt: 20 },
  ]
  assert(findTargetSession(sameAge, 'Проблемы DSH', { workspace: WS }) === 'sess-p2', 'lastPromptAt tie-break')
})

await run('target: no match is a plain null, not an error', () => {
  assert(findTargetSession([], 'Проблемы DSH', { workspace: WS }) === null, 'empty list')
  assert(findTargetSession(null, 'Проблемы DSH', { workspace: WS }) === null, 'no list at all')
  assert(findTargetSession([sessionRecord('sess-a', WS, 'Другая сессия')],
    'Проблемы DSH', { workspace: WS }) === null, 'nothing matches')
  assert(findTargetSession([sessionRecord('sess-a', WS, 'Проблемы DSH')], '   ') === null, 'empty title never matches')
})

/**
 * Plugin instance with two agents: the root session the user works in and the
 * dedicated target session. `agents.get` is the live-agent lookup, `inject`
 * records who received what.
 */
function mountTarget(journalDir, {
  config = {},
  sessions = [],
  withTargetAgent = true,
  withQuery = true,
} = {}) {
  resetJournalState()
  resetNotifyState()
  const calls = []
  const events = new Map()
  const agents = new Map()
  agents.set('root', { inject: async (message) => { calls.push({ to: 'root', message }) } })
  if (withTargetAgent) {
    agents.set('sess-target', { inject: async (message) => { calls.push({ to: 'sess-target', message }) } })
  }
  const query = {
    async filterSessions(filters) {
      const cwdFilter = filters.find((filter) => filter.kind === 'cwd')
      if (!cwdFilter) return sessions
      return sessions.filter((record) => cwdFilter.values.includes(record.header.cwd))
    },
    async listSessions() {
      return sessions
    },
  }
  const services = { agents, sessionTitle: null, sessions: null }
  if (withQuery) services.sessionQuery = query
  const ctx = {
    on(event, handler) {
      const list = events.get(event) || []
      list.push(handler)
      events.set(event, list)
    },
    tools: { register() {} },
    agents,
    get: (name) => services[name],
  }
  apply(ctx, {
    ...(journalDir ? { journalDir } : {}),
    targetSessionTitle: 'Проблемы DSH',
    targetSessionWorkspace: WS,
    ...config,
  })
  return { calls, events, agents, query }
}

await run('target delivery: no target session -> the notice goes to the root session', async () => {
  const dir = tmpDir()
  const local = mountTarget(undefined, { sessions: [sessionRecord('sess-other', OTHER_WS, 'Проблемы DSH')] })
  local.events.get('session/created')[0](fakeSession('root', dir))
  await local.events.get('tools/result')[0](
    fakeExec('pwsh', fakeAgent('root', dir)),
    { isError: true, text: 'CommandNotFoundException: pnpm' },
  )
  assert(local.calls.length === 1, `one delivery, got ${local.calls.length}`)
  assert(local.calls[0].to === 'root', `root expected, got ${local.calls[0].to}`)
  assert(local.calls[0].message.source.summary.length <= 120, 'summary capped')
  // The report is never lost silently: the registry still records the key.
  const sent = loadNotifications(path.join(dir, 'dsh-observations')).sent
  assert(Object.keys(sent).includes('issue:command_missing'), `registry key, got ${Object.keys(sent).join(',')}`)
})

await run('target delivery: the notice is injected into the dedicated session, not the root', async () => {
  const dir = tmpDir()
  const local = mountTarget(undefined, {
    sessions: [
      sessionRecord('sess-target', WS, 'Проблемы DSH', 2000),
      sessionRecord('sess-root', WS, 'Текущая работа', 3000),
    ],
  })
  local.events.get('session/created')[0](fakeSession('root', dir))
  await local.events.get('tools/result')[0](
    fakeExec('pwsh', fakeAgent('root', dir)),
    { isError: true, text: 'CommandNotFoundException: pnpm' },
  )
  assert(local.calls.length === 1, `one delivery, got ${local.calls.length}`)
  assert(local.calls[0].to === 'sess-target', `target expected, got ${local.calls[0].to}`)
  assert(local.calls[0].message.content[0].text.includes('command_missing'), 'the report itself arrived')
  // The batch report of new high problems takes the same route.
  await local.events.get('tools/result')[0](
    fakeExec('pwsh', fakeAgent('root', dir)),
    { isError: true, text: 'Duplicate agent preset "coder"' },
  )
  await local.events.get('agent/turn-stopping')[0]()
  const reports = local.calls.filter((call) => call.message.source.summary.includes('серьёзн'))
  assert(reports.length === 1, `one batch report, got ${reports.length}`)
  assert(reports[0].to === 'sess-target', `batch goes to the target too, got ${reports[0].to}`)
  assert(!local.calls.some((call) => call.to === 'root'), 'the root session received nothing')
})

/* -------------------------- titles of sessions that are not loaded (log read) */

/**
 * Plugin instance whose `sessionQuery` can fold a title from the LOG, like the
 * real service does: it works for sessions that are not live at all (closed,
 * archived, or left over from a previous DSH process). `sessions.get` returns
 * undefined for every id, so nothing can come from a live session object.
 */
function mountLogTitles(journalDir, {
  sessions = [],
  logTitles = {},
  readTitle = 'plain',
  headerTitles = {},
  throwFor = [],
} = {}) {
  resetJournalState()
  resetNotifyState()
  const calls = []
  const events = new Map()
  const agents = new Map()
  agents.set('root', { inject: async (message) => { calls.push({ to: 'root', message }) } })
  agents.set('sess-target', { inject: async (message) => { calls.push({ to: 'sess-target', message }) } })
  const reads = []
  const records = sessions.map((record) => ({
    ...record,
    header: { ...record.header, ...(headerTitles[record.header.id] ? { title: headerTitles[record.header.id] } : {}) },
  }))
  const query = {
    async filterSessions(filters) {
      const cwdFilter = filters.find((filter) => filter.kind === 'cwd')
      if (!cwdFilter) return records
      return records.filter((record) => cwdFilter.values.includes(record.header.cwd))
    },
    async listSessions() {
      return records
    },
    async readTitle(id) {
      reads.push(id)
      if (throwFor.includes(id)) throw new Error(`log of ${id} is unreadable`)
      const value = logTitles[id]
      if (value === undefined) return undefined
      if (readTitle === 'object') return { title: { title: value }, source: { kind: 'user' } }
      if (readTitle === 'snapshot') return { title: { title: value }, messageSeqs: [1], updatedAt: 1 }
      return { title: value, messageSeqs: [1], updatedAt: 1 }
    },
  }
  const services = {
    agents,
    sessionQuery: query,
    // No live sessions at all: the live `sessionTitle` path cannot help here.
    sessions: { get: () => undefined },
    sessionTitle: null,
  }
  apply(
    {
      on(event, handler) {
        const list = events.get(event) || []
        list.push(handler)
        events.set(event, list)
      },
      tools: { register() {} },
      agents,
      get: (name) => services[name],
    },
    {
      ...(journalDir ? { journalDir } : {}),
      targetSessionTitle: 'Проблемы DSH',
      targetSessionWorkspace: WS,
    },
  )
  return { calls, events, reads }
}

/** Deliver one real notice through the plugin and report where it landed. */
async function deliverOnce(local, dir) {
  local.events.get('session/created')[0](fakeSession('root', dir))
  await local.events.get('tools/result')[0](
    fakeExec('pwsh', fakeAgent('root', dir)),
    { isError: true, text: 'CommandNotFoundException: pnpm' },
  )
  return local.calls.map((call) => call.to)
}

await run('target title: readTitle resolves a session that is NOT loaded', async () => {
  const dir = tmpDir()
  // `header.title` is absent and `sessions.get` returns undefined: the only
  // place the title exists is the session log.
  const local = mountLogTitles(undefined, {
    sessions: [
      { header: { id: 'sess-target', cwd: WS, createdAt: 2000 }, live: false, persisted: true },
      { header: { id: 'sess-root', cwd: WS, createdAt: 3000 }, live: false, persisted: true },
    ],
    logTitles: { 'sess-target': 'Проблемы DSH', 'sess-root': 'Текущая работа' },
  })
  assert((await deliverOnce(local, dir)).join(',') === 'sess-target', 'the closed session is the target')
  assert(local.reads.includes('sess-target'), 'its title came from readTitle')
})

await run('target title: a throwing readTitle for one session leaves the others intact', async () => {
  const dir = tmpDir()
  const local = mountLogTitles(undefined, {
    sessions: [
      { header: { id: 'sess-broken', cwd: WS, createdAt: 9000 }, live: false, persisted: true },
      { header: { id: 'sess-target', cwd: WS, createdAt: 2000 }, live: false, persisted: true },
    ],
    logTitles: { 'sess-target': 'Проблемы DSH' },
    throwFor: ['sess-broken'],
  })
  const sent = await deliverOnce(local, dir)
  assert(sent.join(',') === 'sess-target', `broken session skipped, delivered to ${sent.join(',')}`)
  assert(local.reads.includes('sess-broken'), 'the broken one was attempted')
})

await run('target title: readTitle outranks header.title', async () => {
  const dir = tmpDir()
  // The header says one thing, the log (the source of truth) another: the
  // session whose LOG title matches must win over the one whose header matches.
  const stale = mountLogTitles(undefined, {
    sessions: [
      { header: { id: 'sess-target', cwd: WS, createdAt: 2000 }, live: false, persisted: true },
      { header: { id: 'sess-other', cwd: WS, createdAt: 3000 }, live: false, persisted: true },
    ],
    headerTitles: { 'sess-target': 'Старое имя', 'sess-other': 'Проблемы DSH' },
    logTitles: { 'sess-target': 'Проблемы DSH', 'sess-other': 'Переименована' },
  })
  assert((await deliverOnce(stale, dir)).join(',') === 'sess-target', 'the log wins over a stale header')
  // And a title that exists only in the header is still usable as a fallback.
  const headerOnly = mountLogTitles(undefined, {
    sessions: [{ header: { id: 'sess-target', cwd: WS, createdAt: 2000 }, live: false, persisted: true }],
    headerTitles: { 'sess-target': 'Проблемы DSH' },
  })
  assert((await deliverOnce(headerOnly, tmpDir())).join(',') === 'sess-target', 'header.title is the last resort')
})

await run('target title: snapshot.title given as an object is understood', async () => {
  for (const readTitle of ['object', 'snapshot']) {
    const dir = tmpDir()
    const local = mountLogTitles(undefined, {
      sessions: [{ header: { id: 'sess-target', cwd: WS, createdAt: 2000 }, live: false, persisted: true }],
      logTitles: { 'sess-target': 'Проблемы DSH' },
      readTitle,
    })
    assert((await deliverOnce(local, dir)).join(',') === 'sess-target', `${readTitle}: target found`)
  }
})

await run('target resolver: caches the id and re-searches once when the agent is gone', async () => {
  let lookups = 0
  let alive = true
  const resolver = createTargetResolver({
    title: 'Проблемы DSH',
    workspace: WS,
    lookup: async () => {
      lookups += 1
      return [sessionRecord('sess-target', WS, 'Проблемы DSH')]
    },
    isLive: () => alive,
  })
  assert((await resolver.resolve()) === 'sess-target', 'first resolve')
  assert(lookups === 1, `one lookup, got ${lookups}`)
  assert((await resolver.resolve()) === 'sess-target', 'cached')
  assert(lookups === 1, `still one lookup, got ${lookups}`)
  // The session closed: the cached id is dropped and searched for once more.
  alive = false
  assert((await resolver.resolve()) === null, 'dead target -> null')
  assert(lookups === 2, `one re-search, got ${lookups}`)
  // Nothing found twice in a row: no third search, the caller falls back.
  assert((await resolver.resolve()) === null, 'still null')
  assert(lookups === 2, `no further lookup, got ${lookups}`)
})

/* -------------------------------------- journal regressions (live incidents) */

await run('stall: a plain wait_agent poll answer is not a stall, real evidence is', () => {
  // The live journal carried 5 false `subagent_stall` events whose whole text
  // was `{"timedOut":true}`: the normal answer of a polling lead.
  assert(classify({ toolName: 'wait_agent', text: '{"timedOut":true}' }) === null, 'timedOut:true is a poll')
  const still = classify({ toolName: 'wait_agent', text: 'still running' })
  assert(still !== null && still.category === 'subagent_stall', `still running, got ${still && still.category}`)
  const flagged = classify({ toolName: 'wait_agent', text: '{"timedOut":true}', isError: true })
  assert(flagged !== null && flagged.category === 'subagent_stall', `isError is a stall, got ${flagged && flagged.category}`)
  // The agent_reported form of a real stall must keep working.
  const reported = classify({ toolName: 'wait_agent', text: 'Субагент guard-tuning был остановлен до завершения, не сделав работу' })
  assert(reported !== null && reported.category === 'subagent_stall', `reported stall, got ${reported && reported.category}`)
})

await run('excerpt: a "PASS ... not an error" line never hides the real error below', () => {
  const text = [
    '=== tests ===',
    'PASS target: no match is a plain null, not an error',
    'PASS report: 0 errors in the digest',
    'ok 12 target resolver',
    "Error: ENOENT: no such file or directory, open 'C:\\ws\\issues.json'",
  ].join('\n')
  const out = readableExcerpt(text)
  assert(!out.startsWith('PASS'), `PASS line chosen: ${out}`)
  assert(out.includes('ENOENT') || out.includes('no such file'), `the real error wins: ${out}`)
  // Nothing but success lines: the first non-PASS line is shown, not a PASS one.
  const clean = readableExcerpt('PASS a\nPASS b\n=== summary ===\n130 passed, 0 failed')
  assert(!clean.startsWith('PASS'), `no PASS fallback: ${clean}`)
})

await run('command_missing: a crashed node script is not a missing command', () => {
  // The exact output of the live incident: a combined test run plus a crashed
  // node script. `no such file or directory ... \b(?:sh|exe)` used to match the
  // "sh" of "dsh-observations" and the "exe" of "process/execution:451".
  const text = [
    '=== tests ===',
    'PASS target: no match is a plain null, not an error',
    '130 passed, 0 failed',
    '[stderr]',
    "Error: ENOENT: no such file or directory, open 'C:\\ws\\UsersНикитаDocumentsdeepseek-harnessdefault-workspace\\dsh-observations\\issues.json'",
    '    at Object.readFileSync (node:fs:439:20)',
    '    at [eval]:1:167',
    '    at runScriptInThisContext (node:internal/process/execution:451:12)',
    '[exit code: 1]',
  ].join('\n')
  const verdict = classify({ toolName: 'pwsh', text, isError: false })
  assert(verdict === null || verdict.category !== 'command_missing', `no command_missing, got ${verdict && verdict.category}`)
  // A real missing command is still recognised, in both spellings.
  const real = classify({ toolName: 'pwsh', text: "Error: ENOENT: no such file or directory, open 'C:\\tools\\pnpm.exe'", isError: true })
  assert(real !== null && real.category === 'command_missing', `real missing exe, got ${real && real.category}`)
  const shell = classify({ toolName: 'pwsh', text: "Error: no such file or directory, open 'C:\\tools\\run.sh'", isError: true })
  assert(shell !== null && shell.category === 'command_missing', `real missing script, got ${shell && shell.category}`)
})

await run('report: automatic resolution is written back to issues.json', async () => {
  const dir = tmpDir()
  const local = mountWithService(undefined, null)
  const denial = ['pwsh', '[sandbox: file access denied under workspace-write mode]']
  const missing = ['pwsh', 'CommandNotFoundException']
  const journalDir = path.join(dir, 'dsh-observations')
  await runSession(local, { id: 'sess-a', cwd: dir, ts: '2026-01-01T00:00:00.000Z', events: [denial] })
  // The denied problem goes quiet; the command_missing one keeps appearing, so
  // the aggregate stays non-empty and the session counters keep moving.
  for (const [id, ts] of [['sess-b', '2026-01-02T00:00:00.000Z'], ['sess-c', '2026-01-02T00:30:00.000Z'], ['sess-d', '2026-01-02T01:00:00.000Z'], ['sess-e', '2026-01-02T02:00:00.000Z']]) {
    await runSession(local, { id, cwd: dir, ts, events: [missing] })
  }
  const registry = loadRecommendations(journalDir)
  const key = Object.keys(registry.items).find((entry) => registry.items[entry].category === 'sandbox_denied')
  assert(registry.items[key].status === 'resolved', `registry resolved, got ${registry.items[key].status}`)
  const issues = loadIssues(journalDir).issues
  const row = issues.find((issue) => issue.key === key)
  assert(row && row.status === 'resolved', `issues.json row resolved, got ${row && row.status}`)
  assert(typeof row.resolvedAt === 'string' && row.resolvedAt !== '', 'resolvedAt written to issues.json')
  assert(typeof row.resolvedReason === 'string' && row.resolvedReason.includes('auto'), `auto reason, got ${row && row.resolvedReason}`)
  // The counters the digest reads now agree with the registry.
  const open = sortOpenIssues(issues)
  assert(open.every((issue) => issue.category !== 'sandbox_denied'), 'the denied row is no longer open')
  assert(open.some((issue) => issue.category === 'command_missing'), 'the live problem is still open')
  // Idempotent: a replayed flush neither duplicates rows nor rewrites history.
  const before = fs.readFileSync(journalPaths(journalDir).issues, 'utf8')
  const resolvedAt = row.resolvedAt
  writeSessionReport(journalDir, { sessionId: 'sess-e', cwd: dir, now: '2026-01-02T02:00:00.000Z' })
  const after = loadIssues(journalDir).issues
  assert(after.length === issues.length, 'no duplicate rows')
  assert(after.find((issue) => issue.key === key).resolvedAt === resolvedAt, 'resolvedAt kept')
  assert(before === fs.readFileSync(journalPaths(journalDir).issues, 'utf8'), 'a replayed flush changes nothing')
})

await run('store: resolveIssueByKey tolerates a missing aggregate and repeats safely', () => {
  const dir = tmpDir()
  // No issues.json at all: nothing to sync, no exception.
  const absent = resolveIssueByKey(path.join(dir, 'dsh-observations'), 'deadbeef')
  assert(absent.ok === false && /not found/.test(absent.error), `missing aggregate: ${absent.error}`)
  const journalDir = path.join(dir, 'dsh-observations')
  recordEvent(journalDir, { category: 'command_missing', severity: 'medium', tool: 'pwsh', excerpt: 'CommandNotFoundException: pnpm' })
  const key = loadIssues(journalDir).issues[0].key
  const first = resolveIssueByKey(journalDir, key, { reason: 'auto: quiet run', at: '2026-01-02T00:00:00.000Z' })
  assert(first.ok && first.changed, 'first call resolves')
  const second = resolveIssueByKey(journalDir, key, { reason: 'auto: quiet run', at: '2026-01-03T00:00:00.000Z' })
  assert(second.ok && second.changed === false, 'second call is a no-op')
  const rows = loadIssues(journalDir).issues
  assert(rows.length === 1, `one row, got ${rows.length}`)
  assert(rows[0].status === 'resolved' && rows[0].resolvedAt === '2026-01-02T00:00:00.000Z', 'history kept')
  // The manual tool keeps working: exact key, prefix, unknown key.
  const manual = resolveIssue(journalDir, key.slice(0, 12))
  assert(manual.ok === true, 'manual resolve by prefix still works')
  const unknown = resolveIssue(journalDir, 'nope')
  assert(unknown.ok === false && /not found/.test(unknown.error), 'unknown key reports an error')
})

/* ------------------------------------------------- solutions registry (fixes) */

/** Point the registry at one file for the duration of `fn`, then restore it. */
async function withSolutions(file, fn) {
  const saved = process.env.DSH_SOLUTIONS_FILE
  process.env.DSH_SOLUTIONS_FILE = file
  resetSolutionsCache()
  try {
    await fn()
  } finally {
    if (saved === undefined) delete process.env.DSH_SOLUTIONS_FILE
    else process.env.DSH_SOLUTIONS_FILE = saved
    resetSolutionsCache()
  }
}

/** One temp registry with the two confirmed fixes of the real one. */
function writeSolutions(entries) {
  const dir = tmpDir()
  const file = path.join(dir, 'solutions.json')
  fs.writeFileSync(file, `${JSON.stringify(entries, null, 2)}\n`, 'utf8')
  return file
}

const ESM_SYMPTOM = 'ReferenceError: require is not defined in ES module scope, you can use import instead'
const PIPE_SYMPTOM = "git : 0 [main] sh (24888) sh.exe: *** fatal error - couldn't create signal pipe, Win32 error 5"

await run('solutions: the shipped registry is valid JSON with the two confirmed fixes', () => {
  const file = solutionsFile()
  assert(typeof file === 'string' && path.basename(file) === 'solutions.json', `path, got ${file}`)
  assert(fs.existsSync(file), `registry exists: ${file}`)
  const entries = loadSolutions()
  assert(entries.length >= 2, `at least two entries, got ${entries.length}`)
  const ids = entries.map((entry) => entry.id)
  assert(ids.includes('run-script-esm-require'), 'require/ESM entry')
  assert(ids.includes('msys-signal-pipe-sandbox'), 'signal pipe entry')
  for (const entry of entries) {
    assert(entry.solution !== '' && entry.symptom !== '', `${entry.id}: symptom and solution`)
    assert(entry.confirmedAt !== '' && entry.source !== '', `${entry.id}: provenance`)
  }
})

await run('solutions: require is not defined on run_script resolves to the ESM fix', () => {
  const text = recommendationFor('command_failed', ESM_SYMPTOM, 'run_script')
  assert(/ES-модул|ESM|import/.test(text), text)
  assert(/import/.test(text), `names import: ${text}`)
  assert(!text.includes('Читать stderr'), 'not the generic template')
  // The registry is keyed by symptom AND tool: another tool keeps the fallback.
  const other = recommendationFor('command_failed', ESM_SYMPTOM, 'pwsh')
  assert(other.includes('ESM'), `falls back to the category text: ${other}`)
})

await run('solutions: signal pipe / Win32 error 5 resolves to the sandbox-permission fix', () => {
  const text = recommendationFor('command_failed', PIPE_SYMPTOM, 'pwsh')
  assert(/песочниц|sandbox_permissions|расширением прав/.test(text), text)
  assert(!text.includes('Читать stderr'), 'not the generic template')
  // `tools: []` means any tool.
  const anyTool = recommendationFor('command_failed', PIPE_SYMPTOM, null)
  assert(anyTool === text, 'matches without a tool name too')
  const viaPwsh = matchSolution(PIPE_SYMPTOM, 'pwsh')
  assert(viaPwsh && viaPwsh.id === 'msys-signal-pipe-sandbox', 'matched by id')
})

await run('solutions: a missing or corrupt registry falls back to the category table', async () => {
  const missing = path.join(tmpDir(), 'nope', 'solutions.json')
  await withSolutions(missing, () => {
    assert(loadSolutions().length === 0, 'no entries')
    assert(matchSolution(ESM_SYMPTOM, 'run_script') === null, 'no match')
    const text = recommendationFor('command_failed', ESM_SYMPTOM, 'run_script')
    assert(text.includes('ESM') && text.includes('import'), `category fallback, got ${text}`)
  })
  const corruptFile = path.join(tmpDir(), 'solutions.json')
  fs.writeFileSync(corruptFile, '{not json at all', 'utf8')
  await withSolutions(corruptFile, () => {
    assert(loadSolutions().length === 0, 'corrupt file yields no entries')
    const text = recommendationFor('sandbox_denied', 'anything', 'pwsh')
    assert(text.includes('рабочую область'), `category fallback, got ${text}`)
  })
  // No text at all: the old single-argument call keeps working.
  await withSolutions(missing, () => {
    assert(recommendationFor('budget').includes('пополнении'), 'category only')
    assert(recommendationFor('unknown-category').includes('observer_resolve'), 'unknown category fallback')
  })
})

await run('solutions: a broken regex in the registry is skipped, not thrown', async () => {
  const file = writeSolutions([{ id: 'broken', match: '([', tools: [], solution: 'nope' }])
  await withSolutions(file, () => {
    assert(loadSolutions().length === 0, 'invalid regex dropped')
    assert(recommendationFor('command_failed', ESM_SYMPTOM, 'run_script').includes('ESM'), 'fallback kept')
  })
})

await run('observer_resolve: reason lands in resolvedReason, absent reason keeps old behaviour', async () => {
  const dir = tmpDir()
  const local = mount(dir).tools
  const withReason = await local.get('observer_log').execute(
    { category: 'command_failed', summary: 'require is not defined in ES module scope', severity: 'medium' },
    exec(dir),
  )
  const resolved = await local.get('observer_resolve').execute(
    { key: withReason.key.slice(0, 12), reason: 'run_script исполняет ESM: заменить require на import' },
    exec(dir),
  )
  assert(resolved.status === 'resolved', 'resolved')
  assert(resolved.resolvedReason.includes('ESM'), `returned reason: ${resolved.resolvedReason}`)
  const stored = loadIssues(dir).issues.find((issue) => issue.key === withReason.key)
  assert(stored.resolvedReason === 'run_script исполняет ESM: заменить require на import', `stored: ${stored.resolvedReason}`)
  // Without a reason: the same call shape as before, no resolvedReason field.
  const plain = await local.get('observer_log').execute(
    { category: 'tool_error', summary: 'не хватает аргумента инструмента', severity: 'low' },
    exec(dir),
  )
  const old = await local.get('observer_resolve').execute({ key: plain.key.slice(0, 12) }, exec(dir))
  assert(old.status === 'resolved' && old.resolvedReason === '', 'no reason, no field')
  const plainStored = loadIssues(dir).issues.find((issue) => issue.key === plain.key)
  assert(plainStored.status === 'resolved' && plainStored.resolvedReason === undefined, 'resolvedReason absent')
})

/**
 * DSH validates a tool result against the declared output schema with
 * `additionalProperties: false`. A field the handler returns but the schema
 * does not declare kills the whole call ("invalid output"), so the test
 * checks every registered tool: same fields, same types, same required list.
 */
function schemaErrors(definition, value, where = 'value') {
  const schema = definition && definition.output && definition.output.schema
  if (!schema) return [`${where}: no declared output schema`]
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [`${where}: not an object`]
  const properties = schema.properties || {}
  const errors = []
  for (const key of Object.keys(value)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) {
      errors.push(`${where}.${key} is not a declared property`)
    }
  }
  for (const key of schema.required || []) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) errors.push(`${where}.${key} is required`)
  }
  for (const [key, rule] of Object.entries(properties)) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue
    const actual = value[key]
    const expected = rule && rule.type
    if (!expected) continue
    const ok = expected === 'integer'
      ? Number.isInteger(actual)
      : expected === 'null'
        ? actual === null
        : expected === 'array'
          ? Array.isArray(actual)
          : typeof actual === expected
    if (!ok) errors.push(`${where}.${key} must be ${expected}, got ${actual === null ? 'null' : typeof actual}`)
  }
  return errors
}

await run('tool output schemas: every declared tool result matches its output schema', async () => {
  const dir = tmpDir()
  const local = mount(dir).tools
  const results = []
  const logged = await local.get('observer_log').execute(
    { category: 'command_failed', summary: 'require is not defined in ES module scope', severity: 'medium' },
    exec(dir),
  )
  results.push(['observer_log', logged])
  results.push(['observer_report', await local.get('observer_report').execute({ days: 7, limit: 5 }, exec(dir))])
  results.push([
    'observer_resolve',
    await local.get('observer_resolve').execute({ key: logged.key.slice(0, 12), reason: 'ESM: import вместо require' }, exec(dir)),
  ])
  const plain = await local.get('observer_log').execute(
    { category: 'tool_error', summary: 'не хватает аргумента инструмента', severity: 'low' },
    exec(dir),
  )
  results.push(['observer_resolve', await local.get('observer_resolve').execute({ key: plain.key.slice(0, 12) }, exec(dir))])
  // Failure path: a missing key must also fit the same schema.
  results.push(['observer_resolve', await local.get('observer_resolve').execute({ key: '' }, exec(dir))])
  for (const [name, value] of results) {
    const errors = schemaErrors(local.get(name), value)
    assert(errors.length === 0, `${name}: ${errors.join('; ')}`)
  }
  // The resolve result really carries the declared reason field.
  const resolved = results[2][1]
  assert(resolved.resolvedReason === 'ESM: import вместо require', `resolvedReason: ${resolved.resolvedReason}`)
  assert(results[3][1].resolvedReason === '', 'empty reason stays a declared string')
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
