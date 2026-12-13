import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { register as registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { apply, inject, name as pluginName, regexDiagnostics } from './index.js'

const stats = { pass: 0, fail: 0, skip: 0 }
const registry = []
const fakeCtx = { tools: { register: (definition) => registry.push(definition) } }
apply(fakeCtx, {})

const tools = new Map(registry.map((definition) => [definition.name, definition]))
const tool = (toolName) => tools.get(toolName)
const here = path.dirname(fileURLToPath(import.meta.url))

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function assertThrows(fn, message) {
  let threw = false
  try {
    fn()
  } catch {
    threw = true
  }
  assert(threw, message)
}

const SKIP = (reason) => ({ skip: true, reason })

async function run(label, fn) {
  try {
    const outcome = await fn()
    if (outcome && outcome.skip) {
      stats.skip += 1
      console.log(outcome.reason ? `SKIP ${label} (${outcome.reason})` : `SKIP ${label}`)
      return
    }
    stats.pass += 1
    console.log(`PASS ${label}`)
  } catch (error) {
    stats.fail += 1
    console.log(`FAIL ${label}: ${error && error.message ? error.message : String(error)}`)
  }
}

/* ------------------------------------- harness JSON-schema subset validation */
/*
 * The enforced subset lives in the host bundle at
 * @deepseek-ai/dsh-tools/lib/types/json-schema.js. An extraction under %TEMP%
 * usually cannot resolve its workspace dependencies, so a resolve hook stubs
 * only those two imports; the validator logic itself stays the real one. No
 * local replica is allowed to stand in: without the real module this test is
 * SKIPPED, never passed.
 */
const VALIDATOR_FILE_NAMES = ['json-schema.js', 'shared-DGx6D7zk.js']

function validatorCandidates() {
  const out = []
  const seen = new Set()
  const push = (file) => {
    if (!file || seen.has(file)) return
    seen.add(file)
    out.push(file)
  }
  push(path.join(here, '..', '_asar_probe', 'ex', '@deepseek-ai', 'dsh-tools', 'lib', 'shared-DGx6D7zk.js'))
  const temps = [process.env.TEMP, process.env.TMP, os.tmpdir(), path.join(os.homedir(), 'AppData', 'Local', 'Temp')]
  for (const base of temps) {
    if (!base) continue
    push(path.join(base, 'asar2', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'types', 'json-schema.js'))
  }
  const roots = []
  for (const base of temps) {
    if (!base) continue
    try {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (entry.isDirectory() && /^asar/i.test(entry.name)) roots.push(path.join(base, entry.name))
      }
    } catch {
      /* temp is not readable */
    }
  }
  const pnpm = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', '.pnpm')
  if (fs.existsSync(pnpm)) roots.push(pnpm)
  const walk = (dir, depth) => {
    if (depth > 6 || out.length > 40) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(abs, depth + 1)
      else if (entry.isFile() && VALIDATOR_FILE_NAMES.includes(entry.name)) push(abs)
    }
  }
  for (const root of roots) walk(root, 0)
  return out
}

const HARNESS_SCHEMA_HOOKS = `
export async function resolve(specifier, context, next) {
  if (specifier === '@deepseek-ai/dsh-llm') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent('export class HarnessError extends Error { constructor(violations) { super(Array.isArray(violations) ? violations.join("; ") : String(violations)); this.violations = Array.isArray(violations) ? violations : [] } }'),
      shortCircuit: true,
      format: 'module',
    }
  }
  if (specifier === '@deepseek-ai/dsh-util-values') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent('export function assertNever(value) { throw new Error("unexpected value") } export function isJsonValue(value) { return value !== undefined }'),
      shortCircuit: true,
      format: 'module',
    }
  }
  return next(specifier, context)
}
`

let harnessValidator = null
let harnessValidatorSource = ''
let harnessValidatorNote = ''
try {
  registerHooks('data:text/javascript,' + encodeURIComponent(HARNESS_SCHEMA_HOOKS))
} catch (error) {
  harnessValidatorNote = `resolve hook registration failed: ${error && error.message ? error.message : String(error)}`
}
for (const candidate of validatorCandidates()) {
  if (harnessValidator) break
  if (!fs.existsSync(candidate)) continue
  let source = ''
  try {
    source = fs.readFileSync(candidate, 'utf8')
  } catch {
    continue
  }
  if (!source.includes('assertSupportedJsonSchema')) continue
  // First try the module as-is; the query suffix dodges a cached failed import.
  for (const suffix of ['', '?dshValidator=1']) {
    try {
      const imported = await import(pathToFileURL(candidate).href + suffix)
      const fn =
        typeof imported.assertObjectJsonSchema === 'function'
          ? imported.assertObjectJsonSchema
          : typeof imported.assertSupportedJsonSchema === 'function'
            ? imported.assertSupportedJsonSchema
            : null
      if (fn) {
        harnessValidator = { assertSchema: fn, module: imported, file: candidate }
        harnessValidatorSource = candidate
        break
      }
      if (!harnessValidatorNote) harnessValidatorNote = 'module exports no JSON-schema assertion'
    } catch (error) {
      if (!harnessValidatorNote) {
        harnessValidatorNote = error && error.message ? error.message.split('\n')[0].slice(0, 120) : String(error)
      }
    }
  }
}
console.log(
  harnessValidator
    ? `  schema validator: real ${harnessValidatorSource}`
    : `  schema validator: not usable (${harnessValidatorNote || 'not found'})`,
)
/* ------------------------------------------------------------------ fixtures */

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-efficiency-test-'))
const fixtures = path.join(workDir, 'fixtures')
fs.mkdirSync(path.join(fixtures, 'src'), { recursive: true })
fs.writeFileSync(path.join(fixtures, 'a.txt'), 'alpha one\nalpha two\nalpha three\nalpha four\n', 'utf8')
fs.writeFileSync(path.join(fixtures, 'b.txt'), 'b1\r\nb2\r\nb3\r\nb4\r\nb5\r\n', 'utf8')
fs.writeFileSync(path.join(fixtures, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0x03]))
fs.writeFileSync(
  path.join(fixtures, 'src', 'index.ts'),
  'export function apply(ctx: unknown) {\n  return 1\n}\n\nexport class Store {}\n',
  'utf8',
)
fs.writeFileSync(
  path.join(fixtures, 'src', 'util.js'),
  'function helper() {}\nconst VALUE = 42\nconst CONFIG = { value: 1 }\n',
  'utf8',
)

const cwdExec = { cwd: fixtures }

/* --------------------------------------------------------------- registration */

await run('plugin exports', () => {
  assert(pluginName === 'efficiency-tools', `unexpected name ${pluginName}`)
  assert(Array.isArray(inject) && inject.includes('tools'), 'inject must include tools')
  assert(registry.length === 4, `expected 4 tools, got ${registry.length}`)
  const expected = ['batch_read', 'run_script', 'session_search', 'repo_map']
  for (const toolName of expected) assert(tools.has(toolName), `missing tool ${toolName}`)
  for (const definition of registry) {
    assert(typeof definition.description === 'string' && definition.description.length > 10, `${definition.name}: weak description`)
    assert(definition.parameters && definition.parameters.type === 'object', `${definition.name}: missing parameters`)
    assert(definition.parameters.properties && Object.keys(definition.parameters.properties).length > 0, `${definition.name}: empty properties`)
    assert(definition.output && definition.output.schema && definition.output.schema.type === 'object', `${definition.name}: missing output schema`)
    assert(typeof definition.output.render === 'function', `${definition.name}: missing render`)
    const rendered = definition.output.render({}, { text: 'ok' })
    assert(Array.isArray(rendered) && rendered[0] && rendered[0].type === 'text' && rendered[0].text === 'ok', `${definition.name}: render shape`)
  }
})

await run('harness schema subset', async () => {
  // No replica may stand in for the harness check: a missing validator is a skip.
  if (!harnessValidator) {
    console.log('WARN: harness output validation SKIPPED (real validator not found)')
    return SKIP('real validator not found')
  }
  const assertSchema = harnessValidator.assertSchema
  const validateValue = harnessValidator.module && harnessValidator.module.validateJsonSchemaValue
  assert(typeof validateValue === 'function', 'real validator exports no validateJsonSchemaValue')
  const problems = []
  const check = (definition, label, schema) => {
    try {
      assertSchema(schema)
    } catch (error) {
      problems.push(`${definition.name}.${label}: ${error && error.message ? error.message : String(error)}`)
    }
  }
  for (const definition of registry) {
    check(definition, 'parameters', definition.parameters)
    check(definition, 'output.schema', definition.output.schema)
    if (definition.output.schema.additionalProperties !== false) {
      problems.push(`${definition.name}.output.schema: additionalProperties must be false`)
    }
    // fail() answers with { text, error }: the field must be declared, never required.
    if (!Object.hasOwn(definition.output.schema.properties, 'error')) {
      problems.push(`${definition.name}.output.schema: 'error' is not declared (fail() returns it)`)
    }
    if ((definition.output.schema.required || []).includes('error')) {
      problems.push(`${definition.name}.output.schema: 'error' must not be required`)
    }
  }
  assert(problems.length === 0, problems.join(' | '))

  // Prove the real validator is not vacuous: the original blockers must throw.
  const badTypeArray = { type: 'object', properties: { x: { type: ['string', 'null'] } }, additionalProperties: false }
  const badKeyword = { type: 'object', properties: { x: { type: 'integer', minimum: 1 } }, additionalProperties: false }
  assertThrows(() => assertSchema(badTypeArray), 'real validator accepted a type array')
  assertThrows(() => assertSchema(badKeyword), 'real validator accepted the minimum keyword')
  // validateJsonSchemaValue returns violations instead of throwing: prove it bites.
  const probeSchema = { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false, required: ['text'] }
  assert(
    validateValue(probeSchema, { text: 'x', error: 'y' }).length > 0,
    'value validator accepted an undeclared field',
  )
  assert(validateValue(probeSchema, { error: 'y' }).length > 0, 'value validator accepted a missing required field')
  assert(validateValue(probeSchema, { text: 'x' }).length === 0, 'value validator rejected a valid value')

  console.log(`  schemas: real validator accepted ${registry.length} tools x 2 schemas (${harnessValidator.file})`)

  // Values, not only schemas: every reachable answer must satisfy its schema.
  const validationRoot = path.join(workDir, 'sessions-validation')
  writeSyntheticSession(validationRoot, 'validation', 'deploy finished: prefix abbbb suffix')
  const searchOk = sessionTools(validationRoot).get('session_search')
  const searchMissing = sessionTools('C:\\definitely-missing-path-xyz').get('session_search')
  const valueCases = [
    ['batch_read', 'success', () => tool('batch_read').execute({ files: [{ path: 'a.txt' }] }, cwdExec)],
    ['batch_read', 'files is a string', () => tool('batch_read').execute({ files: 'not-an-array' }, cwdExec)],
    ['batch_read', 'too many files', () => tool('batch_read').execute({ files: Array.from({ length: 26 }, () => ({ path: 'a.txt' })) }, cwdExec)],
    ['batch_read', 'entry errors', () => tool('batch_read').execute({ files: [{ path: 'missing.txt' }, {}] }, cwdExec)],
    ['repo_map', 'success', () => tool('repo_map').execute({ root: fixtures }, {})],
    ['repo_map', 'missing root', () => tool('repo_map').execute({ root: 'C:\\definitely-missing-path-xyz' }, {})],
    ['run_script', 'success', () => tool('run_script').execute({ language: 'js', code: "console.log('ok')" }, {})],
    ['run_script', 'unsupported language', () => tool('run_script').execute({ language: 'cobol', code: 'x' }, {})],
    ['session_search', 'success', () => searchOk.execute({ query: 'deploy', limit: 5 }, {})],
    ['session_search', 'missing root', () => searchMissing.execute({ query: 'deploy', limit: 5 }, {})],
    ['session_search', 'invalid since', () => searchOk.execute({ query: 'deploy', since: 'not-a-date' }, {})],
  ]
  const violations = []
  let errorPaths = 0
  for (const [name, label, make] of valueCases) {
    const definition = tools.get(name)
    const result = await make()
    const schemaViolations = validateValue(definition.output.schema, result)
    for (const violation of schemaViolations || []) violations.push(`${name} [${label}]: ${violation}`)
    const declared = Object.keys(definition.output.schema.properties)
    const undeclared = Object.keys(result).filter((key) => !declared.includes(key))
    if (undeclared.length > 0) violations.push(`${name} [${label}]: undeclared fields ${undeclared.join(', ')}`)
    const rendered = definition.output.render({}, result)
    if (!Array.isArray(rendered) || !rendered[0] || rendered[0].type !== 'text') {
      violations.push(`${name} [${label}]: render shape`)
    }
    if (label !== 'success' && label !== 'entry errors') {
      errorPaths += 1
      if (typeof result.error !== 'string' || !String(result.text).startsWith('ERROR:')) {
        violations.push(`${name} [${label}]: error path did not answer with { text: 'ERROR: …', error }`)
      }
    }
  }
  assert(violations.length === 0, violations.join(' | '))
  console.log(
    `  output validation: ${valueCases.length} actual results (${errorPaths} error paths) -> 0 violations`,
  )
})

/* ------------------------------------------------------------------ batch_read */

await run('batch_read', async () => {
  const result = await tool('batch_read').execute(
    {
      files: [
        { path: 'a.txt' },
        { path: 'b.txt', offset: 2, limit: 2 },
        { path: 'bin.dat' },
        { path: 'missing.txt' },
      ],
    },
    cwdExec,
  )
  assert(!result.error, `unexpected error: ${result.text}`)
  assert(result.files.length === 4, `expected 4 entries, got ${result.files.length}`)
  const [a, b, bin, missing] = result.files
  assert(a.ok === true && a.lines === 4, `a.txt: ${JSON.stringify(a)}`)
  assert(b.ok === true && b.lines === 2, `b.txt window: ${JSON.stringify(b)}`)
  assert(bin.ok === true && bin.lines === 0, `bin.dat: ${JSON.stringify(bin)}`)
  assert(missing.ok === false && String(missing.error).includes('ENOENT'), `missing.txt: ${JSON.stringify(missing)}`)
  assert(result.text.includes('=== a.txt (4 lines) ==='), 'a.txt header missing')
  assert(result.text.includes('alpha one'), 'a.txt body missing')
  assert(result.text.includes('showing 2-3'), `window header missing: ${result.text.slice(0, 200)}`)
  assert(result.text.includes('b2') && !result.text.includes('b1'), 'offset/limit window content wrong')
  assert(/\[binary, 6 bytes\]/.test(result.text), 'binary marker missing')
  assert(/=== missing\.txt \(ERROR: ENOENT/.test(result.text), 'error block missing')
  assert(!result.text.includes('\r'), 'CRLF was not normalised')

  const noNumbers = await tool('batch_read').execute({ files: [{ path: 'a.txt' }], withLineNumbers: false }, cwdExec)
  assert(!/^\d+  alpha one$/m.test(noNumbers.text), 'line numbers should be disabled')

  const tooMany = await tool('batch_read').execute(
    { files: Array.from({ length: 26 }, () => ({ path: 'a.txt' })) },
    cwdExec,
  )
  assert(String(tooMany.text).startsWith('ERROR: too many files'), `too-many guard: ${tooMany.text}`)

  const beyondSmall = await tool('batch_read').execute({ files: [{ path: 'a.txt', offset: 99 }] }, cwdExec)
  assert(beyondSmall.files[0].lines === 0, `small-file beyond EOF: ${JSON.stringify(beyondSmall.files[0])}`)
  assert(/beyond end/.test(beyondSmall.text), 'small-file beyond-EOF marker missing')
})

await run('batch_read large file window', async () => {
  const bigPath = path.join(fixtures, 'big.txt')
  const lines = []
  for (let i = 1; i <= 120000; i += 1) lines.push(`line ${i} ${'x'.repeat(40)}`)
  fs.writeFileSync(bigPath, `${lines.join('\n')}\n`, 'utf8')
  const size = fs.statSync(bigPath).size
  assert(size > 5000000, `fixture too small: ${size} bytes`)

  // Instrument fs so a full readFileSync of the 5 MB fixture cannot pass: the
  // windowed path may touch at most ~200 KB (head probe + byte cap).
  const counters = { bytes: 0 }
  const originalReadFileSync = fs.readFileSync
  const originalReadSync = fs.readSync
  fs.readFileSync = function instrumentedReadFileSync(...args) {
    const value = originalReadFileSync.apply(fs, args)
    counters.bytes += Buffer.isBuffer(value) ? value.length : Buffer.byteLength(String(value), 'utf8')
    return value
  }
  fs.readSync = function instrumentedReadSync(...args) {
    const read = originalReadSync.apply(fs, args)
    if (typeof read === 'number' && read > 0) counters.bytes += read
    return read
  }
  let result
  let elapsed = 0
  try {
    const started = Date.now()
    result = await tool('batch_read').execute({ files: [{ path: 'big.txt' }] }, cwdExec)
    elapsed = Date.now() - started
  } finally {
    fs.readFileSync = originalReadFileSync
    fs.readSync = originalReadSync
  }
  assert(result.files[0].ok === true, `entry: ${JSON.stringify(result.files[0])}`)
  assert(result.files[0].truncated === true, 'large file must be marked truncated')
  assert(result.text.includes('[truncated'), 'truncation marker missing')
  assert(elapsed < 3000, `large-file read took ${elapsed} ms (limit 3000)`)
  assert(result.text.length < 200000, `text too large: ${result.text.length}`)
  assert(counters.bytes <= 200 * 1024, `read ${counters.bytes} of ${size} bytes (cap 200 KB): not a windowed read`)
  console.log(`  large file: ${size} bytes on disk, ${counters.bytes} bytes read, ${elapsed} ms`)

  const beyond = await tool('batch_read').execute({ files: [{ path: 'big.txt', offset: 999999 }] }, cwdExec)
  assert(beyond.files[0].ok === true && beyond.files[0].lines === 0, `beyond EOF: ${JSON.stringify(beyond.files[0])}`)
  assert(/beyond/.test(beyond.text), 'beyond-EOF marker missing')
  fs.rmSync(bigPath, { force: true })
})

/* ------------------------------------------------------------------ run_script */

await run('run_script js stdout/stderr', async () => {
  const result = await tool('run_script').execute(
    { language: 'js', code: "console.log('hi'); console.error('warn')" },
    {},
  )
  assert(result.exitCode === 0, `exitCode ${result.exitCode}: ${result.text}`)
  assert(result.stdout.trim() === 'hi', `stdout ${JSON.stringify(result.stdout)}`)
  assert(result.stderr.trim() === 'warn', `stderr ${JSON.stringify(result.stderr)}`)
  assert(result.timedOut === false, 'timedOut should be false')
  assert(/^exit code: 0/.test(result.text), 'text header wrong')
  assert(result.text.includes('--- stdout ---') && result.text.includes('--- stderr ---'), 'text sections missing')
})

await run('run_script exit code', async () => {
  const result = await tool('run_script').execute({ language: 'node', code: 'process.exit(3)' }, {})
  assert(result.exitCode === 3, `exitCode ${result.exitCode}: ${result.text}`)
})

await run('run_script python', async () => {
  const result = await tool('run_script').execute({ language: 'python', code: 'print(1+1)' }, {})
  if (result.exitCode === null || /spawn error/i.test(result.text)) {
    return SKIP('python runtime not available')
  }
  assert(result.exitCode === 0, `exitCode ${result.exitCode}: ${result.text}`)
  assert(result.stdout.trim() === '2', `stdout ${JSON.stringify(result.stdout)}`)
})

await run('run_script timeout', async () => {
  const result = await tool('run_script').execute(
    { language: 'js', code: 'while(true){}', timeoutMs: 1500 },
    {},
  )
  assert(result.timedOut === true, `timedOut not set: ${result.text}`)
  assert(String(result.text).includes('[timeout after 1500 ms]'), 'timeout marker missing')
  assert(result.durationMs < 15000, `kill took too long: ${result.durationMs} ms`)
})

await run('run_script kills child process', async () => {
  const result = await tool('run_script').execute(
    { language: 'js', code: "console.log('started'); setTimeout(() => {}, 60000)", timeoutMs: 1200 },
    {},
  )
  assert(result.timedOut === true, `timedOut not set: ${result.text}`)
  assert(typeof result.pid === 'number' && result.pid > 0, `pid not reported: ${result.pid}`)
  const alive = () => {
    try {
      process.kill(result.pid, 0)
      return true
    } catch (error) {
      return Boolean(error && error.code === 'EPERM')
    }
  }
  let running = alive()
  for (let i = 0; i < 20 && running; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    running = alive()
  }
  assert(running === false, `pid ${result.pid} still alive after timeout`)
  const leftovers = fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith('dsh-run-'))
  assert(leftovers.length === 0, `temp files left behind: ${leftovers.join(', ')}`)
})

await run('run_script kills grandchild process', async () => {
  // The child spawns a grandchild of its own: a timeout must reap the whole tree,
  // not only the direct child (taskkill /T covers this on Windows).
  const code = [
    "import { spawn } from 'node:child_process'",
    "const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })",
    "console.log('grandchild ' + grandchild.pid)",
    'setTimeout(() => {}, 60000)',
  ].join('\n')
  const result = await tool('run_script').execute({ language: 'js', code, timeoutMs: 2500 }, {})
  assert(result.timedOut === true, `timedOut not set: ${result.text}`)
  const match = /grandchild (\d+)/.exec(result.stdout || '')
  assert(match, `grandchild pid not reported: ${JSON.stringify(result.stdout)}`)
  const grandchildPid = Number(match[1])
  assert(grandchildPid > 0, `bad grandchild pid ${match[1]}`)
  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return Boolean(error && error.code === 'EPERM')
    }
  }
  let remaining = [result.pid, grandchildPid].filter(alive)
  for (let i = 0; i < 30 && remaining.length > 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    remaining = [result.pid, grandchildPid].filter(alive)
  }
  assert(remaining.length === 0, `processes still alive after timeout: ${remaining.join(', ')}`)
  console.log(`  process tree: child ${result.pid} and grandchild ${grandchildPid} both reaped`)
})

await run('run_script abort signal', async () => {
  const controller = new AbortController()
  const started = Date.now()
  const pending = tool('run_script').execute(
    { language: 'js', code: "console.log('started'); setTimeout(() => {}, 60000)" },
    { signal: controller.signal },
  )
  setTimeout(() => controller.abort(), 300)
  const result = await pending
  const elapsed = Date.now() - started
  assert(result.cancelled === true, `cancelled not set: ${result.text}`)
  assert(elapsed < 5000, `abort took ${elapsed} ms`)
  assert(typeof result.pid === 'number', 'pid missing')
  let running = true
  try {
    process.kill(result.pid, 0)
  } catch (error) {
    running = Boolean(error && error.code === 'EPERM')
  }
  assert(running === false, `pid ${result.pid} alive after abort`)
})

/* -------------------------------------------------------------------- repo_map */

await run('repo_map', async () => {
  const result = await tool('repo_map').execute({ root: fixtures }, {})
  assert(!result.error, `unexpected error: ${result.text}`)
  const paths = result.files.map((file) => file.path)
  assert(paths.includes('a.txt'), `missing a.txt in ${JSON.stringify(paths)}`)
  assert(paths.includes('src/index.ts'), `missing src/index.ts in ${JSON.stringify(paths)}`)
  assert(paths.includes('src/util.js'), `missing src/util.js in ${JSON.stringify(paths)}`)
  const indexFile = result.files.find((file) => file.path === 'src/index.ts')
  assert(
    indexFile.symbols.some((symbol) => symbol.includes('function apply')),
    `symbols: ${JSON.stringify(indexFile.symbols)}`,
  )
  const util = result.files.find((file) => file.path === 'src/util.js')
  assert(
    util.symbols.some((symbol) => symbol === 'function helper') && util.symbols.some((s) => s === 'const VALUE'),
    `util symbols: ${JSON.stringify(util.symbols)}`,
  )
  assert(result.text.includes('src/ ('), 'directory header missing')
  assert(result.text.includes('    export function apply'), 'symbol indentation missing')
  assert(result.text.startsWith(`${path.basename(fixtures)}/ (`), `root label: ${result.text.split('\n')[0]}`)
  assert(result.totalFiles === result.files.length, 'totalFiles mismatch')
  assert(result.totalBytes > 0, 'totalBytes missing')

  const filtered = await tool('repo_map').execute({ root: fixtures, glob: '*.txt' }, {})
  assert(filtered.files.length > 0, 'glob filter returned no files')
  assert(
    filtered.files.every((file) => file.path.endsWith('.txt')),
    `glob filter leaked: ${JSON.stringify(filtered.files.map((file) => file.path))}`,
  )
})

await run('repo_map symlink cycle', async () => {
  const cycleRoot = path.join(workDir, 'cycle')
  fs.mkdirSync(path.join(cycleRoot, 'a', 'b'), { recursive: true })
  fs.writeFileSync(path.join(cycleRoot, 'a', 'b', 'leaf.js'), 'export function leaf() {}\n', 'utf8')
  let linked = false
  try {
    fs.symlinkSync(cycleRoot, path.join(cycleRoot, 'a', 'b', 'loop'), 'junction')
    linked = true
  } catch {
    /* symlinks may need privileges on Windows */
  }
  if (!linked) return SKIP('symlink/junction creation not permitted in this environment')

  const started = Date.now()
  const result = await tool('repo_map').execute({ root: cycleRoot, maxFiles: 500 }, {})
  const elapsed = Date.now() - started
  assert(!result.error, `unexpected error: ${result.text}`)
  assert(elapsed < 10000, `cycle walk took ${elapsed} ms`)
  assert(result.totalFiles === result.files.length, 'totalFiles mismatch')
  assert(typeof result.truncated === 'boolean', 'truncated flag missing')
  assert(
    result.files.some((file) => file.path.endsWith('leaf.js')),
    `leaf.js missing: ${JSON.stringify(result.files.map((file) => file.path))}`,
  )
  // Remove the junction itself (never rmSync recursively through it).
  try {
    fs.rmdirSync(path.join(cycleRoot, 'a', 'b', 'loop'))
  } catch {
    /* best effort: cleanup below tolerates a remaining link */
  }
})

await run('repo_map index.js symbols', async () => {
  const pluginDir = here
  const result = await tool('repo_map').execute({ root: pluginDir, glob: 'index.js' }, {})
  assert(result.files.length === 1, `expected only index.js, got ${result.files.length} files`)
  const entry = result.files[0]
  assert(entry.path === 'index.js', `unexpected path ${entry.path}`)
  assert(entry.symbols.length <= 60, `too many symbols for index.js: ${entry.symbols.length}`)
  const joined = entry.symbols.join('\n')
  for (const required of [
    'const MAX_OUTPUT_BYTES',
    'const ZSTD_MAGIC',
    'const IGNORED_DIRS',
    'const SESSION_BUDGET_MS',
    'function batchReadRun',
    'function runScriptRun',
    'async function sessionSearchRun',
    'export function apply',
    'export const name',
    'export const inject',
  ]) {
    assert(joined.includes(required), `missing symbol: ${required}`)
  }
  for (const symbol of entry.symbols) {
    const name = symbol.split(/\s+/).pop()
    assert(name.length >= 2, `symbol with name shorter than 2 chars: ${symbol}`)
  }
  console.log(`  repo_map index.js: ${entry.symbols.length} top-level symbols`)
})

await run('repo_map brace glob', async () => {
  const pluginDir = path.dirname(fileURLToPath(import.meta.url))
  const result = await tool('repo_map').execute({ root: pluginDir, glob: '**/*.{js,mjs}' }, {})
  const paths = result.files.map((file) => file.path)
  assert(paths.includes('index.js'), `index.js missing: ${JSON.stringify(paths)}`)
  assert(paths.includes('test.mjs'), `test.mjs missing: ${JSON.stringify(paths)}`)
  assert(paths.every((entry) => /\.(js|mjs)$/.test(entry)), `unexpected files: ${JSON.stringify(paths)}`)
})

await run('repo_map python top-level only', async () => {
  const pyDir = path.join(workDir, 'pysrc')
  fs.mkdirSync(pyDir, { recursive: true })
  fs.writeFileSync(
    path.join(pyDir, 'mod.py'),
    'def foo():\n    def bar():\n        return 1\n    return bar\n\nclass Thing:\n    def method(self):\n        return 2\n',
    'utf8',
  )
  const result = await tool('repo_map').execute({ root: pyDir }, {})
  const entry = result.files.find((file) => file.path === 'mod.py')
  assert(entry, 'mod.py missing from repo_map')
  assert(entry.symbols.includes('def foo'), `def foo missing: ${JSON.stringify(entry.symbols)}`)
  assert(!entry.symbols.some((symbol) => symbol.includes('bar')), `nested def bar leaked: ${JSON.stringify(entry.symbols)}`)
  assert(entry.symbols.includes('class Thing'), `class Thing missing: ${JSON.stringify(entry.symbols)}`)
})

/* --------------------------------------------------------------- session_search */

function newestSessionFiles(root, limit = 5) {
  const found = []
  const walk = (dir, depth) => {
    if (depth > 4) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(abs, depth + 1)
      } else if (/\.jsonl(\.zstd|\.gz)?$/i.test(entry.name)) {
        found.push({ file: abs, mtime: fs.statSync(abs).mtimeMs })
      }
    }
  }
  walk(root, 0)
  found.sort((a, b) => b.mtime - a.mtime)
  return found.slice(0, limit)
}

await run('session_search zstd decode', () => {
  const sessionRoot = path.join(os.homedir(), '.dsh', 'sessions')
  if (!fs.existsSync(sessionRoot)) return SKIP(`no session root at ${sessionRoot}`)
  const candidates = newestSessionFiles(sessionRoot, 1)
  if (candidates.length === 0) return SKIP('no session transcript files found')
  const buf = fs.readFileSync(candidates[0].file)
  const offsets = []
  for (let i = 0; i + 3 < buf.length; i += 1) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) offsets.push(i)
  }
  assert(offsets.length > 0, 'no zstd magic found')
  const firstFrame = zlib.zstdDecompressSync(
    buf.subarray(offsets[0], offsets.length > 1 ? offsets[1] : buf.length),
  )
  const firstLine = firstFrame.toString('utf8').split('\n')[0]
  const firstEvent = JSON.parse(firstLine)
  assert(firstEvent.type === 'session', `first event type ${firstEvent.type}`)
  assert(typeof firstEvent.id === 'string', 'first event has no id')
  console.log(
    `  zstd: ${path.basename(path.dirname(candidates[0].file))} ${offsets.length} frames -> JSONL first line type=${firstEvent.type} id=${firstEvent.id}`,
  )
})

await run('session_search delegate', async () => {
  const sessionRoot = path.join(os.homedir(), '.dsh', 'sessions')
  if (!fs.existsSync(sessionRoot)) return SKIP(`no session root at ${sessionRoot}`)
  const result = await tool('session_search').execute({ query: 'delegate', limit: 10 }, {})
  assert(!result.error, `unexpected error: ${result.text}`)
  assert(result.scannedFiles > 0, 'no session files scanned')
  assert(result.decodeErrors === 0, `${result.decodeErrors} decode errors`)
  assert(result.totalMatches > 0, 'no matches for delegate')
  assert(result.matches.length > 0 && result.matches.length <= 10, `shown ${result.matches.length}`)
  for (const match of result.matches) {
    assert(typeof match.sessionId === 'string' && match.sessionId.length > 0, 'match without sessionId')
    assert(/^\d{4}-\d{2}-\d{2}T/.test(match.time) || match.time === '-', `bad time ${match.time}`)
    assert(typeof match.type === 'string' && match.fragment.length > 0, 'match fields missing')
  }
  assert(/found \d+ matches in \d+ sessions \(scanned \d+ files\)/.test(result.text), 'summary line missing')
  assert(String(result.text).includes('[stopped early: limit reached'), 'early-stop note missing')
  console.log(
    `  session_search: ${result.totalMatches} matches in ${result.sessions} sessions, ${result.scannedFiles} files scanned`,
  )
})

/** Synthetic transcript: no dependency on ~/.dsh/sessions for the ReDoS probes. */
function writeSyntheticSession(root, id, text) {
  const dir = path.join(root, id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'session', id, createdAt: 1700000000000 },
    { type: 'user/message', time: 1700000000001, data: { content: [{ type: 'text', text }] } },
    {
      type: 'assistant/message',
      time: 1700000000002,
      data: { content: [{ type: 'text', text: `reply to ${text.slice(0, 24)}` }] },
    },
  ]
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8')
  return dir
}

/** A tool set bound to one synthetic session root. */
function sessionTools(sessionRoot) {
  const local = []
  apply({ tools: { register: (definition) => local.push(definition) } }, { sessionRoot })
  return new Map(local.map((definition) => [definition.name, definition]))
}

const catastrophicRoot = path.join(workDir, 'sessions-catastrophic')
const nestedRoot = path.join(workDir, 'sessions-nested')
writeSyntheticSession(catastrophicRoot, 'catastrophic', `${'x'.repeat(8)}${'a'.repeat(100)}b`)
writeSyntheticSession(nestedRoot, 'nested', 'deploy finished: prefix abbbb suffix')
writeSyntheticSession(nestedRoot, 'plain', 'deploy finished without repetition')

await run('session_search catastrophic regex', async () => {
  const search = sessionTools(catastrophicRoot).get('session_search')
  const started = Date.now()
  const result = await search.execute({ query: '(a|aa)+$', limit: 5 }, {})
  const elapsed = Date.now() - started
  assert(!result.error, `unexpected error: ${result.text}`)
  // A silently disabled deadline (fast return) or a hang both fail this window.
  assert(elapsed >= 14000, `(a|aa)+$ returned in ${elapsed} ms: the 15 s hard deadline did not run`)
  assert(elapsed < 22000, `(a|aa)+$ took ${elapsed} ms (limit 22000)`)
  assert(result.budgetExceeded === true, `budgetExceeded not set: ${result.text}`)
  assert(String(result.text).includes('[regex search aborted by hard timeout'), 'hard-timeout note missing')
  assert(result.literalSearch === true, 'expected the literal fallback after the hard timeout')
  assert(regexDiagnostics.activeWorkers() === 0, `${regexDiagnostics.activeWorkers()} workers still active`)
  const resources = process.getActiveResourcesInfo().filter((name) => /worker/i.test(name))
  assert(resources.length === 0, `active resources after the hard timeout: ${resources.join(', ')}`)
  if (harnessValidator) {
    // The timed-out answer is a real result too: it must match its own schema.
    const lateViolations = harnessValidator.module.validateJsonSchemaValue(search.output.schema, result)
    assert((lateViolations || []).length === 0, `timed-out result violates its schema: ${(lateViolations || []).join(' | ')}`)
  }
  console.log(
    `  (a|aa)+$: ${elapsed} ms, isolation=${result.regexIsolation}, budgetExceeded=${result.budgetExceeded}, literal=${result.literalSearch}`,
  )
})

await run('session_search nested quantifier keeps real regex', async () => {
  const search = sessionTools(nestedRoot).get('session_search')
  const nested = await search.execute({ query: '(ab+)+', limit: 5 }, {})
  assert(!nested.error, `unexpected error: ${nested.text}`)
  assert(nested.literalSearch === false, '(ab+)+ was degraded to a literal search')
  assert(
    nested.regexIsolation === 'worker' || nested.regexIsolation === 'vm',
    `(ab+)+ matched in ${nested.regexIsolation}`,
  )
  assert(nested.totalMatches > 0, `no matches for (ab+)+: ${nested.text}`)
  assert(
    nested.matches.every((match) => match.fragment.includes('abb')),
    `(ab+)+ fragments: ${JSON.stringify(nested.matches.map((match) => match.fragment))}`,
  )
  const plain = await search.execute({ query: 'deploy', limit: 5 }, {})
  assert(plain.regexIsolation === 'inline', `plain query isolation ${plain.regexIsolation}`)
  assert(plain.totalMatches > 0, 'plain query found no matches')
  console.log(`  (ab+)+: ${nested.totalMatches} matches via ${nested.regexIsolation}; plain query inline`)
})

await run('session_search abort stops the worker', async () => {
  const search = sessionTools(catastrophicRoot).get('session_search')
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 400)
  const started = Date.now()
  const result = await search.execute({ query: '(a|aa)+$', limit: 5 }, { signal: controller.signal })
  const elapsed = Date.now() - started
  assert(result.aborted === true, `aborted not set: ${result.text}`)
  assert(elapsed < 5000, `abort took ${elapsed} ms`)
  assert(regexDiagnostics.activeWorkers() === 0, `${regexDiagnostics.activeWorkers()} workers alive after abort`)
  console.log(`  abort: ${elapsed} ms, 0 workers left`)
})

await run('session_search leaves no workers behind', async () => {
  const search = sessionTools(nestedRoot).get('session_search')
  for (let i = 0; i < 10; i += 1) {
    const result = await search.execute({ query: '(ab+)+', limit: 3 }, {})
    assert(!result.error, `call ${i}: ${result.text}`)
  }
  assert(regexDiagnostics.activeWorkers() === 0, `${regexDiagnostics.activeWorkers()} workers still active after 10 calls`)
  const timers = process.getActiveResourcesInfo().filter((name) => /worker|timeout/i.test(name))
  assert(timers.length === 0, `active resources after 10 isolated calls: ${timers.join(', ')}`)
  console.log('  workers: 10 isolated calls, 0 still active')
})

await run('session_search worker liveness (process exits by itself)', async () => {
  // A worker left un-terminated on the hard-timeout path keeps the event loop
  // alive, so this child would hang instead of exiting with code 0.
  const livenessRoot = path.join(workDir, 'sessions-liveness')
  const fastRoot = path.join(livenessRoot, 'fast')
  const slowRoot = path.join(livenessRoot, 'slow')
  writeSyntheticSession(fastRoot, 'fast', 'deploy finished: prefix abbbb suffix')
  writeSyntheticSession(slowRoot, 'slow', `${'x'.repeat(8)}${'a'.repeat(100)}b`)
  const script = path.join(workDir, 'liveness.mjs')
  fs.writeFileSync(
    script,
    [
      `import { apply, regexDiagnostics } from ${JSON.stringify(pathToFileURL(path.join(here, 'index.js')).href)}`,
      'const build = (root) => {',
      '  const local = []',
      '  apply({ tools: { register: (definition) => local.push(definition) } }, { sessionRoot: root })',
      '  return new Map(local.map((definition) => [definition.name, definition])).get(\'session_search\')',
      '}',
      `const fast = build(${JSON.stringify(fastRoot)})`,
      `const slow = build(${JSON.stringify(slowRoot)})`,
      'for (let i = 0; i < 10; i += 1) {',
      "  const result = await fast.execute({ query: '(ab+)+', limit: 3 }, {})",
      "  if (result.error) throw new Error('isolated call failed: ' + result.text)",
      '}',
      "const timedOut = await slow.execute({ query: '(a|aa)+$', limit: 5 }, {})",
      "if (timedOut.budgetExceeded !== true) throw new Error('expected a hard timeout: ' + timedOut.text)",
      "console.log('active workers: ' + regexDiagnostics.activeWorkers())",
      '',
    ].join('\n'),
    'utf8',
  )
  // File descriptors instead of pipes: the sandbox refuses pipe stdio for a
  // nested spawn, and the plugin itself writes child output to files.
  const outPath = path.join(workDir, 'liveness.out')
  const errPath = path.join(workDir, 'liveness.err')
  const outFd = fs.openSync(outPath, 'w')
  const errFd = fs.openSync(errPath, 'w')
  let child
  const started = Date.now()
  try {
    child = spawnSync(process.execPath, [script], { timeout: 60000, cwd: workDir, stdio: ['ignore', outFd, errFd] })
  } finally {
    fs.closeSync(outFd)
    fs.closeSync(errFd)
  }
  const elapsed = Date.now() - started
  const childOut = fs.readFileSync(outPath, 'utf8')
  const childErr = fs.readFileSync(errPath, 'utf8')
  assert(!child.error, `child did not exit by itself (${child.error && child.error.code}) after ${elapsed} ms`)
  assert(child.status === 0, `child exit ${child.status} (signal ${child.signal}): ${childOut.slice(-300)} ${childErr.slice(-300)}`)
  assert(/active workers: 0/.test(childOut), `child reported: ${childOut.trim()}`)
  console.log(`  liveness: child ran 10 isolated calls + 1 hard timeout and exited by itself in ${elapsed} ms`)
})

/* --------------------------------------------------------------------- summary */

try {
  fs.rmSync(workDir, { recursive: true, force: true })
} catch (error) {
  console.log(`  cleanup warning: ${error && error.message ? error.message : String(error)}`)
}
try {
  const leaked = regexDiagnostics.activeWorkers()
  if (leaked !== 0) {
    stats.fail += 1
    console.log(`FAIL regex workers leaked: ${leaked} still active`)
  }
} catch (error) {
  console.log(`  worker counter unavailable: ${error && error.message ? error.message : String(error)}`)
}
console.log(`${stats.pass} passed, ${stats.fail} failed, ${stats.skip} skipped`)
process.exitCode = stats.fail > 0 ? 1 : 0
console.log(`exitCode: ${process.exitCode}`)
