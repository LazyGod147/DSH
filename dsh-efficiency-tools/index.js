/**
 * Efficiency tools: batch file reads, direct script execution, session search,
 * and a compact repository map. Pure ESM without static imports, so the Host
 * can load the module without resolving a dependency graph; Node builtins are
 * taken from process.getBuiltinModule('...').
 */

export const name = 'efficiency-tools'

export const inject = ['tools']

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
  'bin',
  'obj',
  '.cache',
  'tmp',
])

const SYMBOL_EXTS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.php',
  '.rb',
  '.cs',
])

/** Top-level declaration: the line must start at column zero, no indentation. */
const SYMBOL_LINE = /^(?:export\s+(?:default\s+)?)?(?:(?:public|private|protected|static|final|abstract|async|pub|default)\s+)*(function|class|interface|type|enum|struct|impl|trait|const|let|var|def|func|fn|module|namespace)\s+([A-Za-z_$#][\w$]*)/

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]
const MAX_OUTPUT_BYTES = 200000
const MAX_SESSION_FILES = 400
const MAX_SYMBOLS_PER_FILE = 200
/** Cheap guards against catastrophic regex backtracking and runaway scans. */
const SESSION_BUDGET_MS = 20000
const MAX_QUERY_LENGTH = 500
/** Hard deadline for one isolated regex pass; the host thread never waits longer. */
const REGEX_HARD_TIMEOUT_MS = 15000
/** Fields handed to one isolated regex pass before the caller may stop early. */
const REGEX_FIELD_BATCH = 250
/** Plain text (no regex metacharacter) cannot backtrack and runs inline. */
const INLINE_SAFE_QUERY = /^[^.*+?^$()[\]{}|\\]{1,64}$/
const REPO_MAX_DEPTH = 24

/** Node builtin access that never pulls an ESM dependency graph. */
function builtin(id) {
  const proc = globalThis.process
  if (proc && typeof proc.getBuiltinModule === 'function') return proc.getBuiltinModule(id)
  throw new Error(`cannot load node builtin '${id}' (process.getBuiltinModule unavailable)`)
}

const renderText = (args, value) => [
  { type: 'text', text: String(value && value.text != null ? value.text : '') },
]

/**
 * Common output contract: a rendered text block plus structural fields.
 * `error` is declared (never required) because every tool may answer with
 * fail(); an undeclared field would be rejected by the host output validator.
 */
function outputSchema(properties) {
  return {
    schema: {
      type: 'object',
      properties: Object.assign({}, properties, {
        text: { type: 'string' },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      }),
      required: ['text'],
      additionalProperties: false,
    },
    render: renderText,
  }
}

function fail(message) {
  const text = String(message || 'unknown error')
  return { text: `ERROR: ${text}`, error: text }
}

function errorText(error) {
  if (!error) return 'unknown error'
  const code = error.code ? `${error.code}: ` : ''
  return `${code}${error.message || String(error)}`
}

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const i = Math.trunc(n)
  if (i < min) return min
  if (i > max) return max
  return i
}

function formatSize(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

/** Byte-accurate truncation that drops a broken trailing code point. */
function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(String(text), 'utf8')
  if (buf.length <= maxBytes) return String(text)
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '')
}

function readCapped(fs, file) {
  try {
    const buf = fs.readFileSync(file)
    if (buf.length <= MAX_OUTPUT_BYTES) return buf.toString('utf8')
    return `${truncateUtf8(buf.subarray(0, MAX_OUTPUT_BYTES).toString('utf8'), MAX_OUTPUT_BYTES)}\n… [output truncated]`
  } catch {
    return ''
  }
}

/* ---------------------------------------------------------------- batch_read */

/**
 * Bounded read for files larger than the per-file output cap: never holds more
 * than `byteCap` bytes, returns only the requested line window and always
 * reports that the view was truncated.
 */
function readTruncatedWindow(fs, abs, startLine, wantLines, byteCap) {
  const fd = fs.openSync(abs, 'r')
  try {
    const head = Buffer.alloc(8192)
    const headLen = fs.readSync(fd, head, 0, head.length, 0)
    if (head.subarray(0, headLen).includes(0)) return { binary: true, lines: [], available: 0 }
    const chunks = []
    let read = 0
    let eof = false
    while (read < byteCap) {
      const size = Math.min(65536, byteCap - read)
      const buf = Buffer.alloc(size)
      const n = fs.readSync(fd, buf, 0, size, read)
      if (n <= 0) {
        eof = true
        break
      }
      chunks.push(buf.subarray(0, n))
      read += n
    }
    const text = Buffer.concat(chunks).toString('utf8').replace(/\r\n?/g, '\n')
    const all = text.split('\n')
    if (!eof && all.length > 1) all.pop()
    const available = all.length
    const lines = all.slice(startLine, wantLines > 0 ? startLine + wantLines : undefined)
    return { binary: false, lines, available }
  } finally {
    fs.closeSync(fd)
  }
}

function batchReadRun(args, exec, limits) {
  const fs = builtin('fs')
  const path = builtin('path')
  const files = Array.isArray(args.files) ? args.files : []
  if (files.length === 0) return fail('files is required and must be a non-empty array')
  if (files.length > limits.maxBatchFiles) {
    return fail(`too many files (${files.length} > ${limits.maxBatchFiles})`)
  }
  const perFileBytes = clampInt(args.maxBytesPerFile, 60000, 256, 1 << 30)
  const numbered = args.withLineNumbers !== false
  const base = exec && exec.cwd ? exec.cwd : process.cwd()
  const blocks = []
  const entries = []
  let used = 0
  let batchFull = false

  for (const item of files) {
    const rel = typeof item === 'string' ? item : String(item && item.path != null ? item.path : '')
    if (!rel) {
      blocks.push('=== (ERROR: missing path) ===')
      entries.push({ path: '', ok: false, lines: 0, bytes: 0, error: 'missing path' })
      continue
    }
    if (batchFull) {
      blocks.push(`=== ${rel} (ERROR: batch byte limit ${limits.maxBatchBytes} reached) ===`)
      entries.push({ path: rel, ok: false, lines: 0, bytes: 0, error: 'omitted: batch byte limit' })
      continue
    }
    const abs = path.isAbsolute(rel) ? rel : path.resolve(base, rel)
    let block
    let entry
    try {
      const stat = fs.statSync(abs)
      if (!stat.isFile()) throw Object.assign(new Error(`not a regular file: ${abs}`), { code: 'EISDIR' })
      const bytes = stat.size
      const offset = Number.isInteger(item && item.offset) && item.offset > 0 ? item.offset : 1
      const limitCount = Number.isInteger(item && item.limit) && item.limit > 0 ? item.limit : 0
      if (bytes > perFileBytes) {
        const window = readTruncatedWindow(fs, abs, offset - 1, limitCount, perFileBytes)
        if (window.binary) {
          block = `=== ${rel} ([binary, ${bytes} bytes]) ===`
          entry = { path: rel, ok: true, lines: 0, bytes, error: null, truncated: true }
        } else {
          const header =
            window.lines.length === 0
              ? `large file: offset ${offset} beyond ${window.available} readable lines (byte cap ${perFileBytes})`
              : `large file: showing ${offset}-${offset + window.lines.length - 1} of >=${window.available} lines (byte cap ${perFileBytes})`
          let body = numbered
            ? window.lines.map((line, i) => `${offset + i}  ${line}`).join('\n')
            : window.lines.join('\n')
          body = `${truncateUtf8(body, perFileBytes)}\n... [truncated: read window limited to ${perFileBytes} bytes]`
          block = `=== ${rel} (${header}) ===\n${body}`
          entry = { path: rel, ok: true, lines: window.lines.length, bytes, error: null, truncated: true }
        }
      } else {
        const buf = fs.readFileSync(abs)
        const binary = buf.subarray(0, 8192).includes(0)
        if (binary) {
          block = `=== ${rel} ([binary, ${bytes} bytes]) ===`
          entry = { path: rel, ok: true, lines: 0, bytes, error: null, truncated: false }
        } else {
          const text = buf.toString('utf8').replace(/\r\n?/g, '\n')
          const all = text.split('\n')
          if (all.length > 0 && all[all.length - 1] === '') all.pop()
          const total = all.length
          const start = offset - 1
          const slice = all.slice(start, limitCount > 0 ? start + limitCount : undefined)
          const header =
            start === 0 && slice.length >= total
              ? `${total} lines`
              : slice.length === 0
                ? `${total} lines, offset ${offset} beyond end`
                : `${total} lines, showing ${start + 1}-${start + slice.length}`
          let body =
            slice.length === 0
              ? `[offset ${offset} beyond end of file (${total} lines)]`
              : numbered
                ? slice.map((line, i) => `${start + i + 1}  ${line}`).join('\n')
                : slice.join('\n')
          let truncated = false
          if (Buffer.byteLength(body, 'utf8') > perFileBytes) {
            body = `${truncateUtf8(body, perFileBytes)}\n... [truncated at ${perFileBytes} bytes]`
            truncated = true
          }
          block = `=== ${rel} (${header}) ===\n${body}`
          entry = { path: rel, ok: true, lines: slice.length, bytes, error: null, truncated }
        }
      }
    } catch (error) {
      const message = errorText(error)
      block = `=== ${rel} (ERROR: ${message}) ===`
      entry = { path: rel, ok: false, lines: 0, bytes: 0, error: message }
    }

    const size = Buffer.byteLength(block, 'utf8')
    if (used + size > limits.maxBatchBytes) {
      const room = limits.maxBatchBytes - used
      if (room > 0) {
        blocks.push(`${truncateUtf8(block, room)}\n… [batch byte limit ${limits.maxBatchBytes} reached]`)
        entry.truncated = true
      } else {
        blocks.push(`=== ${rel} (ERROR: batch byte limit ${limits.maxBatchBytes} reached) ===`)
        entry.error = 'truncated: batch byte limit'
      }
      used = limits.maxBatchBytes
      batchFull = true
    } else {
      blocks.push(block)
      used += size
    }
    entries.push(entry)
  }

  return {
    text: blocks.join('\n'),
    files: entries,
    totalFiles: entries.length,
    bytes: used,
  }
}

/* ---------------------------------------------------------------- run_script */

function scriptSpec(language) {
  const python = () => process.env.DSH_PYTHON || 'python'
  const pwsh = () => process.env.DSH_PWSH || 'pwsh'
  switch (language) {
    case 'js':
    case 'node':
      return { ext: '.mjs', command: () => process.execPath, argv: (file) => [file] }
    case 'python':
    case 'py':
      return { ext: '.py', command: python, argv: (file) => [file] }
    case 'powershell':
      return {
        ext: '.ps1',
        command: pwsh,
        argv: (file) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      }
    default:
      return null
  }
}

function killChild(child, cp) {
  try {
    child.kill('SIGKILL')
  } catch {
    /* already gone */
  }
  if (process.platform === 'win32' && child.pid) {
    try {
      cp.spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch {
      /* best effort */
    }
  }
}

function waitChild(child, timeoutMs, onTimeout, cp) {
  const state = { timer: null, forceTimer: null }
  let done = false
  let settle = null
  const promise = new Promise((resolve) => {
    settle = resolve
  })
  const finish = (result) => {
    if (done) return
    done = true
    if (state.timer) clearTimeout(state.timer)
    if (state.forceTimer) clearTimeout(state.forceTimer)
    settle(result)
  }
  child.once('error', (error) => finish({ code: null, signal: null, error }))
  child.once('close', (code, signal) => finish({ code, signal, error: null }))
  state.timer = setTimeout(() => {
    onTimeout()
    killChild(child, cp)
    state.forceTimer = setTimeout(() => {
      killChild(child, cp)
      finish({ code: null, signal: 'SIGKILL', error: null })
    }, 3000)
  }, timeoutMs)
  return {
    promise,
    cancel: () => {
      clearTimeout(state.timer)
      clearTimeout(state.forceTimer)
    },
  }
}

async function runScriptRun(args, exec) {
  const fs = builtin('fs')
  const os = builtin('os')
  const path = builtin('path')
  const cp = builtin('child_process')
  const language = String(args.language || '').toLowerCase()
  const spec = scriptSpec(language)
  if (!spec) return fail(`unsupported language '${language}' (expected js, node, python, py, powershell)`)
  if (typeof args.code !== 'string' || args.code.trim() === '') return fail('code is required')

  const timeoutMs = clampInt(args.timeoutMs, 60000, 100, 600000)
  const cwd = args.cwd
    ? path.resolve(exec && exec.cwd ? exec.cwd : process.cwd(), String(args.cwd))
    : exec && exec.cwd
      ? exec.cwd
      : process.cwd()
  const tmp = os.tmpdir()
  const tag = `dsh-run-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const scriptPath = path.join(tmp, tag + spec.ext)
  const outPath = path.join(tmp, tag + '.out')
  const errPath = path.join(tmp, tag + '.err')
  const inPath = typeof args.stdin === 'string' ? path.join(tmp, tag + '.in') : null
  const tempPaths = [scriptPath, outPath, errPath]
  if (inPath) tempPaths.push(inPath)
  const openFds = []
  let timedOut = false
  let cancelled = false
  let child = null
  let removeAbort = null
  const started = Date.now()
  const signal = exec && exec.signal ? exec.signal : null
  const onAbort = () => {
    cancelled = true
    if (child) killChild(child, cp)
  }
  if (signal && typeof signal.addEventListener === 'function') {
    if (signal.aborted) cancelled = true
    else {
      signal.addEventListener('abort', onAbort, { once: true })
      removeAbort = () => {
        try {
          signal.removeEventListener('abort', onAbort)
        } catch {
          /* already gone */
        }
      }
    }
  }
  const closeAll = () => {
    while (openFds.length > 0) {
      const fd = openFds.pop()
      try {
        fs.closeSync(fd)
      } catch {
        /* already closed */
      }
    }
  }

  try {
    fs.writeFileSync(scriptPath, args.code, 'utf8')
    if (inPath) fs.writeFileSync(inPath, args.stdin, 'utf8')
    const outFd = fs.openSync(outPath, 'w')
    openFds.push(outFd)
    const errFd = fs.openSync(errPath, 'w')
    openFds.push(errFd)
    const stdinFd = inPath ? fs.openSync(inPath, 'r') : 'ignore'
    if (stdinFd !== 'ignore') openFds.push(stdinFd)

    const command = spec.command()
    child = cp.spawn(command, spec.argv(scriptPath), {
      cwd,
      windowsHide: true,
      stdio: [stdinFd, outFd, errFd],
      env: process.env,
    })
    if (cancelled) killChild(child, cp)
    const waiter = waitChild(
      child,
      timeoutMs,
      () => {
        timedOut = true
      },
      cp,
    )
    let outcome
    try {
      outcome = await waiter.promise
    } finally {
      waiter.cancel()
    }

    closeAll()
    const stdout = readCapped(fs, outPath)
    const stderr = readCapped(fs, errPath)
    const exitCode = typeof outcome.code === 'number' ? outcome.code : null
    const lines = [`exit code: ${exitCode === null ? 'null' : exitCode}`]
    if (timedOut) lines.push(`[timeout after ${timeoutMs} ms]`)
    if (cancelled) lines.push('[cancelled by abort signal]')
    if (outcome.error) lines.push(`[spawn error: ${errorText(outcome.error)}]`)
    lines.push('--- stdout ---', stdout, '--- stderr ---', stderr)

    return {
      text: lines.join('\n'),
      exitCode,
      stdout,
      stderr,
      timedOut,
      cancelled,
      pid: child && typeof child.pid === 'number' ? child.pid : null,
      durationMs: Date.now() - started,
    }
  } finally {
    if (removeAbort) removeAbort()
    closeAll()
    for (const file of tempPaths) {
      try {
        fs.rmSync(file, { force: true })
      } catch {
        /* best effort */
      }
    }
  }
}

/* ------------------------------------------------------------ session_search */

function magicOffsets(buf) {
  const offsets = []
  for (let i = 0; i + 3 < buf.length; i += 1) {
    if (
      buf[i] === ZSTD_MAGIC[0] &&
      buf[i + 1] === ZSTD_MAGIC[1] &&
      buf[i + 2] === ZSTD_MAGIC[2] &&
      buf[i + 3] === ZSTD_MAGIC[3]
    ) {
      offsets.push(i)
    }
  }
  return offsets
}

/** Sessions are concatenated zstd frames; decompress frame by frame. */
function decodeZstd(zlib, buf) {
  const offsets = magicOffsets(buf)
  if (offsets.length <= 1) return zlib.zstdDecompressSync(buf)
  const parts = []
  let i = 0
  while (i < offsets.length) {
    let decoded = null
    let j = i + 1
    while (j <= offsets.length && j - i <= 16) {
      const end = j < offsets.length ? offsets[j] : buf.length
      try {
        decoded = zlib.zstdDecompressSync(buf.subarray(offsets[i], end))
        break
      } catch {
        j += 1
      }
    }
    if (!decoded) throw new Error(`zstd frame at byte ${offsets[i]} did not decompress`)
    parts.push(decoded)
    i = j
  }
  return Buffer.concat(parts)
}

function decodeSessionFile(fs, zlib, file) {
  const buf = fs.readFileSync(file)
  if (/\.zstd$/i.test(file)) return decodeZstd(zlib, buf).toString('utf8')
  if (/\.gz$/i.test(file)) return zlib.gunzipSync(buf).toString('utf8')
  return buf.toString('utf8')
}

function collectSessionFiles(fs, path, root) {
  const out = []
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
        continue
      }
      if (!entry.isFile()) continue
      if (!/\.jsonl(\.zstd|\.gz)?$/i.test(entry.name)) continue
      let mtime = 0
      try {
        mtime = fs.statSync(abs).mtimeMs
      } catch {
        /* keep zero */
      }
      out.push({ file: abs, mtime })
    }
  }
  walk(root, 0)
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Compile the query. Regex queries always run as a real regex inside an
 * isolated thread; only oversized or syntactically invalid queries fall back to
 * literal matching, and a regex pass that blows the hard deadline falls back to
 * literal matching afterwards (see sessionSearchRun).
 */
function buildMatcher(query) {
  if (query.length > MAX_QUERY_LENGTH) {
    const clipped = query.slice(0, MAX_QUERY_LENGTH)
    return {
      expression: new RegExp(escapeRegExp(clipped), 'gi'),
      literal: true,
      note: `query longer than ${MAX_QUERY_LENGTH} chars: literal search`,
    }
  }
  try {
    return { expression: new RegExp(query, 'gi'), literal: false, note: null }
  } catch {
    return {
      expression: new RegExp(escapeRegExp(query), 'gi'),
      literal: true,
      note: 'invalid regex: literal search',
    }
  }
}

function snippet(text, index, length) {
  const window = 120
  const start = Math.max(0, index - window)
  const end = Math.min(text.length, index + length + window)
  let fragment = text.slice(start, end).replace(/\s+/g, ' ').trim()
  if (start > 0) fragment = `…${fragment}`
  if (end < text.length) fragment = `${fragment}…`
  return fragment.slice(0, 400)
}

function safeJson(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** Text fields worth searching for one session event. */
function eventTexts(ev, includeTools) {
  const data = ev && ev.data
  const out = []
  if (!data || typeof data !== 'object') return out
  const push = (value) => {
    if (typeof value === 'string' && value !== '') out.push(value)
  }
  if (ev.type === 'user/message' || ev.type === 'assistant/message') {
    const content = data.content != null ? data.content : data.message && data.message.content
    if (Array.isArray(content)) for (const part of content) push(part && part.text)
    push(data.text)
  } else if (ev.type === 'tool/call') {
    if (!includeTools) return out
    push(data.name)
    if (typeof data.arguments === 'string') push(data.arguments)
    else if (data.arguments) push(safeJson(data.arguments))
  } else if (ev.type === 'tool/result') {
    const content = data.content != null ? data.content : data.message && data.message.content
    if (Array.isArray(content)) for (const part of content) push(part && part.text)
    push(data.text)
    push(data.message && data.message.text)
  }
  return out
}

/* ------------------------------------------------------ isolated regex pass */

let activeRegexWorkers = 0
let lastRegexIsolation = 'inline'

/**
 * Worker body: matches one batch of field strings and streams partial hits, so
 * a pass stopped by the hard deadline still returns what it already found.
 * Kept as a string because this module is dependency-free ESM; the worker takes
 * its builtins through process.getBuiltinModule just like the host.
 */
const REGEX_WORKER_SOURCE = `
  const threads = process.getBuiltinModule('node:worker_threads')
  const { parentPort, workerData } = threads
  const report = (message) => {
    try {
      parentPort.postMessage(message)
    } catch (error) {
      /* host already gone */
    }
  }
  try {
    const lines = workerData.lines || []
    const expression = new RegExp(workerData.pattern, workerData.flags)
    const maxHits = workerData.maxHits > 0 ? workerData.maxHits : 1
    let chunk = []
    let total = 0
    let capped = false
    let lastReport = Date.now()
    for (let index = 0; index < lines.length && !capped; index += 1) {
      const text = lines[index]
      expression.lastIndex = 0
      let hit = expression.exec(text)
      while (hit !== null) {
        chunk.push([index, hit.index, hit[0].length])
        total += 1
        if (total >= maxHits) {
          capped = true
          break
        }
        if (hit[0] === '') expression.lastIndex += 1
        if (expression.lastIndex > text.length) break
        hit = expression.exec(text)
      }
      if (chunk.length > 0 && (capped || Date.now() - lastReport > 100)) {
        report({ chunk })
        chunk = []
        lastReport = Date.now()
      }
    }
    report({ chunk, done: true, capped })
  } catch (error) {
    report({ error: String((error && error.message) || error) })
  }
`

/** Inline matcher for plain-text and literal queries: no backtracking hazard. */
function matchLinesDirect(lines, expression, maxHits) {
  const hits = []
  let capped = false
  for (let index = 0; index < lines.length && !capped; index += 1) {
    const text = lines[index]
    expression.lastIndex = 0
    let hit = expression.exec(text)
    while (hit !== null) {
      hits.push([index, hit.index, hit[0].length])
      if (hits.length >= maxHits) {
        capped = true
        break
      }
      if (hit[0] === '') expression.lastIndex += 1
      if (expression.lastIndex > text.length) break
      hit = expression.exec(text)
    }
  }
  return { ok: true, hits, capped, path: 'inline' }
}

/**
 * Run one regex pass in a worker thread. The host waits at most `timeoutMs`;
 * a pass that blows the deadline is terminated and reports its partial hits.
 */
async function runRegexInWorker(payload, timeoutMs, signal) {
  const threads = builtin('node:worker_threads')
  let worker
  try {
    worker = new threads.Worker(REGEX_WORKER_SOURCE, { eval: true, workerData: payload })
  } catch (error) {
    return { ok: false, unsupported: true, hits: [], error: errorText(error) }
  }
  activeRegexWorkers += 1
  const hits = []
  let outcome = { ok: false, unsupported: true, hits, error: 'worker produced no result' }
  try {
    outcome = await new Promise((resolve) => {
      let settled = false
      let timer = null
      let onAbort = null
      const settle = (result) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (onAbort && signal) {
          try {
            signal.removeEventListener('abort', onAbort)
          } catch {
            /* already gone */
          }
        }
        resolve(result)
      }
      worker.on('message', (message) => {
        if (!message || typeof message !== 'object') return
        if (typeof message.error === 'string') {
          settle({ ok: false, unsupported: false, hits, error: message.error })
          return
        }
        if (Array.isArray(message.chunk)) {
          for (const hit of message.chunk) {
            if (Array.isArray(hit) && hit.length >= 3) hits.push(hit)
          }
        }
        if (message.done) settle({ ok: true, hits, capped: Boolean(message.capped), path: 'worker' })
      })
      // Startup failure (workers disabled, eval refused) unlocks the vm fallback.
      worker.on('error', (error) => settle({ ok: false, unsupported: true, hits, error: errorText(error) }))
      worker.on('exit', (code) => settle({ ok: false, unsupported: true, hits, error: `worker exited (code ${code})` }))
      timer = setTimeout(() => settle({ ok: true, hits, timedOut: true, path: 'worker' }), timeoutMs)
      if (signal) {
        onAbort = () => settle({ ok: true, hits, aborted: true, path: 'worker' })
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  } finally {
    try {
      await worker.terminate()
    } catch {
      /* already gone */
    }
    activeRegexWorkers -= 1
  }
  return outcome
}

/**
 * Fallback isolation for environments without workers: vm interrupts a runaway
 * synchronous regex through its timeout option, but loses partial hits.
 */
function runRegexInVm(payload, timeoutMs) {
  const vm = builtin('node:vm')
  const source = [
    '(() => {',
    `  const lines = ${JSON.stringify(payload.lines)}`,
    `  const expression = new RegExp(${JSON.stringify(payload.pattern)}, ${JSON.stringify(payload.flags)})`,
    `  const maxHits = ${Number(payload.maxHits) > 0 ? Number(payload.maxHits) : 1}`,
    '  const hits = []',
    '  let capped = false',
    '  for (let index = 0; index < lines.length && !capped; index += 1) {',
    '    const text = lines[index]',
    '    expression.lastIndex = 0',
    '    let hit = expression.exec(text)',
    '    while (hit !== null) {',
    '      hits.push([index, hit.index, hit[0].length])',
    '      if (hits.length >= maxHits) { capped = true; break }',
    "      if (hit[0] === '') expression.lastIndex += 1",
    '      if (expression.lastIndex > text.length) break',
    '      hit = expression.exec(text)',
    '    }',
    '  }',
    '  return JSON.stringify({ hits: hits, capped: capped })',
    '})()',
  ].join('\n')
  try {
    const parsed = JSON.parse(vm.runInNewContext(source, {}, { timeout: timeoutMs }))
    return { ok: true, hits: parsed.hits || [], capped: Boolean(parsed.capped), path: 'vm' }
  } catch (error) {
    if (error && error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      return { ok: true, hits: [], timedOut: true, path: 'vm' }
    }
    return { ok: false, unsupported: true, hits: [], error: errorText(error), path: 'vm' }
  }
}

/** Match a batch of field strings with a real regex, isolated from the host. */
async function matchLinesIsolated(lines, pattern, flags, maxHits, timeoutMs, signal) {
  const payload = { lines, pattern, flags, maxHits }
  let outcome = null
  try {
    outcome = await runRegexInWorker(payload, timeoutMs, signal)
  } catch (error) {
    outcome = { ok: false, unsupported: true, hits: [], error: errorText(error) }
  }
  if (outcome && outcome.ok) {
    lastRegexIsolation = outcome.path || 'worker'
    return outcome
  }
  if (outcome && !outcome.unsupported) {
    lastRegexIsolation = 'worker'
    return outcome
  }
  let fallback = null
  try {
    fallback = runRegexInVm(payload, timeoutMs)
  } catch (error) {
    fallback = { ok: false, unsupported: true, hits: [], error: errorText(error) }
  }
  if (fallback && fallback.ok) {
    lastRegexIsolation = 'vm'
    return fallback
  }
  return {
    ok: false,
    unsupported: true,
    hits: [],
    error: `regex isolation unavailable: ${(outcome && outcome.error) || (fallback && fallback.error) || 'unknown'}`,
  }
}

/** Read-only regex isolation counters, used by the tests to prove no worker leaks. */
export const regexDiagnostics = {
  activeWorkers: () => activeRegexWorkers,
  lastIsolation: () => lastRegexIsolation,
}

async function sessionSearchRun(args, exec, config) {
  const fs = builtin('fs')
  const os = builtin('os')
  const path = builtin('path')
  const zlib = builtin('zlib')
  const query = typeof args.query === 'string' ? args.query : ''
  if (query === '') return fail('query is required')
  const limit = clampInt(args.limit, 30, 1, 200)
  const includeTools = args.includeTools !== false
  const root =
    config.sessionRoot ||
    process.env.DSH_SESSION_ROOT ||
    path.join(os.homedir(), '.dsh', 'sessions')
  if (!fs.existsSync(root)) {
    return fail(`session root not found: ${root} (set config.sessionRoot or DSH_SESSION_ROOT)`)
  }
  let sinceMs = null
  if (typeof args.since === 'string' && args.since !== '') {
    const parsed = Date.parse(args.since)
    if (!Number.isFinite(parsed)) return fail(`invalid since '${args.since}' (expected ISO date)`)
    sinceMs = parsed
  }

  const matcher = buildMatcher(query)
  const inlineSafe = !matcher.literal && INLINE_SAFE_QUERY.test(query)
  /** 'inline' | 'worker' | 'vm' | 'literal' — what actually matched the fields. */
  const isolation = { mode: matcher.literal ? 'literal' : inlineSafe ? 'inline' : 'worker', timedOut: false }
  let literalSearch = matcher.literal
  let literalExpression = null
  const literalMatcher = () => {
    if (!literalExpression) literalExpression = new RegExp(escapeRegExp(query), 'gi')
    return literalExpression
  }
  const candidates = collectSessionFiles(fs, path, root)
  const scanned = candidates.slice(0, MAX_SESSION_FILES)
  const matches = []
  let decodeErrors = 0
  let filesRead = 0
  let budgetExceeded = false
  let aborted = false
  const signal = exec && exec.signal ? exec.signal : null
  const deadline = Date.now() + SESSION_BUDGET_MS

  /** Turn raw hits into match records; `applied` de-duplicates fallback passes. */
  const drain = (records, hits, applied) => {
    for (const hit of hits) {
      if (!Array.isArray(hit) || hit.length < 3) continue
      const key = `${hit[0]}:${hit[1]}:${hit[2]}`
      if (applied.has(key)) continue
      applied.add(key)
      const record = records[hit[0]]
      if (!record) continue
      matches.push({
        sessionId: record.sessionId,
        time: record.time,
        type: record.type,
        fragment: snippet(record.text, hit[1], hit[2]),
        file: record.file,
      })
      if (matches.length >= limit) return true
    }
    return false
  }

  /**
   * Match one batch of buffered fields. Returns true when the scan must stop
   * (limit reached, or a hostile regex hit the hard deadline).
   */
  const flush = async (records) => {
    const batch = records.slice()
    records.length = 0
    if (batch.length === 0) return false
    const lines = batch.map((record) => record.text)
    const remaining = Math.max(1, limit - matches.length)
    const applied = new Set()
    if (matcher.literal || inlineSafe || literalSearch) {
      const expression = matcher.literal ? matcher.expression : literalSearch ? literalMatcher() : matcher.expression
      return drain(batch, matchLinesDirect(lines, expression, remaining).hits, applied)
    }
    const outcome = await matchLinesIsolated(
      lines,
      matcher.expression.source,
      matcher.expression.flags,
      remaining,
      REGEX_HARD_TIMEOUT_MS,
      signal,
    )
    if (outcome.path) isolation.mode = outcome.path
    if (outcome.ok && !outcome.timedOut && !outcome.aborted) {
      return drain(batch, outcome.hits, applied)
    }
    // The regex path was stopped (hard deadline, caller abort) or refused to
    // run: keep partial hits, then fall back to literal matching for this batch.
    if (outcome.timedOut) {
      isolation.timedOut = true
      budgetExceeded = true
    }
    if (outcome.aborted) aborted = true
    const partialFull = Array.isArray(outcome.hits) ? drain(batch, outcome.hits, applied) : false
    literalSearch = true
    isolation.mode = 'literal'
    const literalFull = drain(batch, matchLinesDirect(lines, literalMatcher(), remaining).hits, applied)
    return partialFull || literalFull || isolation.timedOut
  }

  fileLoop: for (const candidate of scanned) {
    if (matches.length >= limit) break
    if (signal && signal.aborted) {
      aborted = true
      break
    }
    if (Date.now() > deadline) {
      budgetExceeded = true
      break
    }
    let text
    try {
      text = decodeSessionFile(fs, zlib, candidate.file)
    } catch {
      decodeErrors += 1
      continue
    }
    filesRead += 1
    let sessionId = null
    let sessionHint = null
    let pos = 0
    let lineCount = 0
    const records = []
    let full = false
    while (pos < text.length && !full && !aborted) {
      const nextBreak = text.indexOf('\n', pos)
      const lineEnd = nextBreak < 0 ? text.length : nextBreak
      const line = text.slice(pos, lineEnd)
      pos = nextBreak < 0 ? text.length : nextBreak + 1
      lineCount += 1
      if (lineCount % 200 === 0) {
        await new Promise((resolve) => setImmediate(resolve))
        if (signal && signal.aborted) {
          aborted = true
          break
        }
        if (Date.now() > deadline) {
          budgetExceeded = true
          break
        }
      }
      if (line.trim() === '') continue
      let ev
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'session') {
        if (typeof ev.id === 'string') sessionId = ev.id
        if (!sessionHint && typeof ev.createdAt === 'number') sessionHint = ev.createdAt
        continue
      }
      if (sinceMs !== null && typeof ev.time === 'number' && ev.time < sinceMs) continue
      const time = typeof ev.time === 'number' ? ev.time : sessionHint
      const label = sessionId || path.basename(path.dirname(candidate.file))
      for (const field of eventTexts(ev, includeTools)) {
        records.push({
          sessionId: label,
          time: time ? new Date(time).toISOString() : '-',
          type: ev.type,
          text: field,
          file: candidate.file,
        })
      }
      if (records.length >= REGEX_FIELD_BATCH) full = await flush(records)
    }
    if (!full && !aborted) full = await flush(records)
    text = null
    if (full || aborted) break fileLoop
  }

  const displayed = matches
  const order = []
  const grouped = new Map()
  for (const match of displayed) {
    if (!grouped.has(match.sessionId)) {
      grouped.set(match.sessionId, [])
      order.push(match.sessionId)
    }
    grouped.get(match.sessionId).push(match)
  }
  const lines = []
  for (const sessionId of order) {
    for (const match of grouped.get(sessionId)) {
      lines.push(`${sessionId} | ${match.time} | ${match.type} | ${match.fragment}`)
    }
  }
  if (lines.length === 0) lines.push('no matches')
  lines.push('')
  const sessions = new Set(matches.map((match) => match.sessionId))
  lines.push(`found ${matches.length} matches in ${sessions.size} sessions (scanned ${filesRead} files)`)
  if (matches.length >= limit) {
    lines.push(`[stopped early: limit reached (${limit} matches)]`)
  }
  if (isolation.timedOut) {
    lines.push(`[regex search aborted by hard timeout (${REGEX_HARD_TIMEOUT_MS} ms): partial results]`)
  }
  if (matcher.literal) lines.push(`[literal search: ${matcher.note}]`)
  else if (literalSearch) {
    lines.push(
      `[literal search: ${isolation.timedOut ? `regex aborted after ${REGEX_HARD_TIMEOUT_MS} ms` : 'regex unavailable'}]`,
    )
  }
  if (budgetExceeded) {
    lines.push(`[search budget exceeded (${SESSION_BUDGET_MS} ms): partial results]`)
  }
  if (aborted) {
    lines.push('[search aborted by caller: partial results]')
  }
  if (scanned.length < candidates.length) {
    lines.push(`file limit: scanned ${scanned.length} of ${candidates.length} files (newest by mtime)`)
  }
  if (decodeErrors > 0) lines.push(`decode errors: ${decodeErrors} files skipped`)

  return {
    text: lines.join('\n'),
    matches: displayed,
    totalMatches: matches.length,
    sessions: sessions.size,
    scannedFiles: filesRead,
    availableFiles: candidates.length,
    decodeErrors,
    literalSearch,
    regexIsolation: isolation.mode,
    budgetExceeded,
    aborted,
    root,
  }
}

/* ------------------------------------------------------------------- repo_map */

function globToRegExp(pattern) {
  const normalized = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '')
  let out = '^'
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        i += 1
        if (normalized[i + 1] === '/') {
          i += 1
          out += '(?:.*/)?'
        } else {
          out += '.*'
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`${out}$`)
}

/**
 * Expand `{a,b}` alternatives into separate patterns (one nesting level per
 * pass, recursing into the remainder). Unbalanced braces stay literal.
 */
function expandBraces(pattern, limit = 200) {
  const out = []
  const walk = (current) => {
    if (out.length >= limit) return
    const start = current.indexOf('{')
    if (start < 0) {
      out.push(current)
      return
    }
    let depth = 0
    let end = -1
    for (let i = start; i < current.length; i += 1) {
      if (current[i] === '{') depth += 1
      else if (current[i] === '}') {
        depth -= 1
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    if (end < 0) {
      out.push(current)
      return
    }
    const prefix = current.slice(0, start)
    const suffix = current.slice(end + 1)
    const parts = []
    let inner = 0
    let from = start + 1
    for (let i = start + 1; i < end; i += 1) {
      const ch = current[i]
      if (ch === '{') inner += 1
      else if (ch === '}') inner -= 1
      else if (ch === ',' && inner === 0) {
        parts.push(current.slice(from, i))
        from = i + 1
      }
    }
    parts.push(current.slice(from, end))
    for (const part of parts) walk(prefix + part + suffix)
  }
  walk(String(pattern))
  return out.length > 0 ? out : [String(pattern)]
}

function makeGlobMatcher(pattern) {
  if (!pattern || pattern === '**/*' || pattern === '**') return () => true
  const regexes = expandBraces(pattern).map((variant) => globToRegExp(variant))
  return (rel) => {
    const base = rel.slice(rel.lastIndexOf('/') + 1)
    return regexes.some((re) => re.test(rel) || re.test(base))
  }
}

function symbolLabel(line) {
  const cut = line.split(/[({=:]/, 1)[0].replace(/\s+$/, '')
  return cut.length > 100 ? `${cut.slice(0, 100)}…` : cut
}

/**
 * Top-level declarations for the map. Only indented lines (locals) and names
 * shorter than two characters are dropped: scalar bindings such as
 * `const MAX_OUTPUT_BYTES = 200000` are real map symbols too.
 */
function scanSymbols(content) {
  const out = []
  for (const rawLine of content.split('\n')) {
    const line = rawLine.replace(/\s+$/, '')
    if (line === '' || /^[\s]/.test(line)) continue
    const match = SYMBOL_LINE.exec(line)
    if (!match) continue
    const name = match[2]
    if (name.length < 2) continue
    out.push(symbolLabel(line.trim()))
    if (out.length >= MAX_SYMBOLS_PER_FILE) break
  }
  return out
}

function countLines(content) {
  if (content === '') return 0
  const breaks = content.split('\n').length - 1
  return content.endsWith('\n') ? breaks : breaks + 1
}

function repoMapRun(args, exec) {
  const fs = builtin('fs')
  const path = builtin('path')
  const baseCwd = exec && exec.cwd ? exec.cwd : process.cwd()
  const root = path.resolve(baseCwd, String(args.root || '.'))
  const pattern = typeof args.glob === 'string' && args.glob ? args.glob : '**/*'
  const maxFiles = clampInt(args.maxFiles, 200, 1, 2000)
  const includeSymbols = args.includeSymbols !== false
  const includeSizes = args.includeSizes !== false
  if (!fs.existsSync(root)) return fail(`root not found: ${root}`)

  const matcher = makeGlobMatcher(pattern)
  const files = []
  let truncated = false

  const record = (rel, abs, isLink, sizeHint) => {
    const ext = path.extname(rel).toLowerCase()
    const wantSymbols = includeSymbols && SYMBOL_EXTS.has(ext)
    let bytes = isLink ? 0 : sizeHint
    let lines = 0
    let symbols = []
    if (!isLink && (includeSizes || wantSymbols)) {
      try {
        const stat = fs.statSync(abs)
        bytes = stat.size
        if (bytes <= 4 * 1024 * 1024) {
          const content = fs.readFileSync(abs, 'utf8')
          lines = countLines(content)
          if (wantSymbols) symbols = scanSymbols(content)
        }
      } catch {
        /* unreadable: report what we know */
      }
    }
    files.push({ path: rel, bytes, lines, symbols, link: isLink })
  }

  const seenDirs = new Set()
  const walk = (dir, depth) => {
    if (depth > REPO_MAX_DEPTH || files.length >= maxFiles) {
      truncated = true
      return
    }
    let real = dir
    try {
      real = fs.realpathSync(dir)
    } catch {
      return
    }
    if (seenDirs.has(real)) return
    seenDirs.add(real)
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncated = true
        return
      }
      if (IGNORED_DIRS.has(entry.name)) continue
      const abs = path.join(dir, entry.name)
      const rel = path.relative(root, abs).split(path.sep).join('/')
      if (rel === '' || rel === '..' || rel.startsWith('../')) continue
      if (entry.isDirectory()) {
        walk(abs, depth + 1)
        continue
      }
      if (!matcher(rel)) continue
      if (entry.isSymbolicLink()) {
        record(rel, abs, true, 0)
        continue
      }
      let sizeHint = 0
      try {
        sizeHint = fs.statSync(abs).size
      } catch {
        continue
      }
      record(rel, abs, false, sizeHint)
    }
  }
  walk(root, 0)

  if (files.length === 0) {
    return {
      text: `no files matched '${pattern}' under ${root}`,
      files: [],
      totalFiles: 0,
      totalBytes: 0,
      totalLines: 0,
      truncated: false,
      root,
    }
  }

  const groups = new Map()
  const rootLabel = `${path.basename(root) || root.replace(/[\\/]+$/, '') || '.'}/`
  for (const file of files) {
    const slash = file.path.lastIndexOf('/')
    const dir = slash >= 0 ? `${file.path.slice(0, slash)}/` : rootLabel
    if (!groups.has(dir)) groups.set(dir, [])
    groups.get(dir).push(file)
  }

  const tree = []
  for (const dir of Array.from(groups.keys()).sort()) {
    const list = groups.get(dir)
    const bytes = list.reduce((sum, file) => sum + file.bytes, 0)
    const lineCount = list.reduce((sum, file) => sum + file.lines, 0)
    const meta = includeSizes
      ? `${list.length} files, ${formatSize(bytes)}, ${lineCount} lines`
      : `${list.length} files`
    tree.push(`${dir} (${meta})`)
    for (const file of list) {
      const name = dir === rootLabel ? file.path : file.path.slice(dir.length)
      let suffix = ''
      if (file.link) suffix = ' -> link'
      else if (includeSizes) suffix = ` (${formatSize(file.bytes)}, ${file.lines} lines)`
      tree.push(`  ${name}${suffix}`)
      for (const symbol of file.symbols) tree.push(`    ${symbol}`)
    }
  }
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0)
  const totalLines = files.reduce((sum, file) => sum + file.lines, 0)
  tree.push('')
  tree.push(
    `total: ${files.length} files, ${formatSize(totalBytes)}, ${totalLines} lines${truncated ? ' (truncated)' : ''}`,
  )

  return {
    text: tree.join('\n'),
    files,
    totalFiles: files.length,
    totalBytes,
    totalLines,
    truncated,
    root,
  }
}

/* ----------------------------------------------------------------------- apply */

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') return
  const maxBatchFiles = clampInt(config.maxBatchFiles, 25, 1, 1000)
  const maxBatchBytes = clampInt(config.maxBatchBytes, 2000000, 1024, 1 << 30)
  const sessionRoot = typeof config.sessionRoot === 'string' ? config.sessionRoot : ''

  ctx.tools.register({
    name: 'batch_read',
    description:
      'Read many files in one call, with optional offset/limit windows, binary detection and byte caps. Returns one text block per file plus structural entries.',
    parameters: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'File path; relative paths resolve against the session cwd.' },
              offset: { type: 'integer', description: '1-based first line (default 1).' },
              limit: { type: 'integer', description: 'Maximum number of lines (default: to end of file).' },
            },
            required: ['path'],
            additionalProperties: false,
          },
        },
        maxBytesPerFile: { type: 'integer', description: 'Per-file output byte cap (default 60000, minimum 256).' },
        withLineNumbers: { type: 'boolean', description: 'Prefix each line with its number (default true).' },
      },
      required: ['files'],
    },
    output: outputSchema({
      files: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            ok: { type: 'boolean' },
            lines: { type: 'integer' },
            bytes: { type: 'integer' },
            truncated: { type: 'boolean' },
            error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          },
          additionalProperties: false,
        },
      },
      totalFiles: { type: 'integer' },
      bytes: { type: 'integer' },
    }),
    async execute(args, exec) {
      if (exec && exec.signal && exec.signal.aborted) throw new Error('cancelled')
      try {
        return batchReadRun(args || {}, exec, { maxBatchFiles, maxBatchBytes })
      } catch (error) {
        return fail(errorText(error))
      }
    },
  })

  ctx.tools.register({
    name: 'run_script',
    description:
      'Write a short script to a temp file and run it with Node, Python or PowerShell, capturing stdout/stderr, exit code and timeouts without shell quoting.',
    parameters: {
      type: 'object',
      properties: {
        language: {
          type: 'string',
          enum: ['js', 'node', 'python', 'py', 'powershell'],
          description: 'Runtime to use.',
        },
        code: { type: 'string', description: 'Script source.' },
        stdin: { type: 'string', description: 'Optional stdin payload.' },
        timeoutMs: {
          type: 'integer',
          description: 'Timeout in ms (default 60000, min 100, max 600000).',
        },
        cwd: { type: 'string', description: 'Working directory (defaults to the session cwd).' },
      },
      required: ['language', 'code'],
    },
    output: outputSchema({
      exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
      stdout: { type: 'string' },
      stderr: { type: 'string' },
      timedOut: { type: 'boolean' },
      cancelled: { type: 'boolean' },
      pid: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
      durationMs: { type: 'integer' },
    }),
    async execute(args, exec) {
      if (exec && exec.signal && exec.signal.aborted) throw new Error('cancelled')
      try {
        return await runScriptRun(args || {}, exec)
      } catch (error) {
        return fail(errorText(error))
      }
    },
  })

  ctx.tools.register({
    name: 'session_search',
    description:
      'Search past DSH session transcripts (zstd/gz/jsonl) with a regex over user, assistant and tool messages, newest sessions first. The regex runs in an isolated thread under a hard deadline, so a catastrophic pattern cannot hang the host.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Case-insensitive regex (max 500 chars). Invalid or oversized queries fall back to literal search, and so does a regex that exceeds the hard deadline.',
        },
        limit: { type: 'integer', description: 'Max matches to show (default 30, max 200).' },
        since: { type: 'string', description: 'Optional ISO timestamp lower bound.' },
        includeTools: { type: 'boolean', description: 'Search tool calls/results too (default true).' },
      },
      required: ['query'],
    },
    output: outputSchema({
      matches: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            sessionId: { type: 'string' },
            time: { type: 'string' },
            type: { type: 'string' },
            fragment: { type: 'string' },
            file: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      totalMatches: { type: 'integer' },
      sessions: { type: 'integer' },
      scannedFiles: { type: 'integer' },
      availableFiles: { type: 'integer' },
      decodeErrors: { type: 'integer' },
      literalSearch: { type: 'boolean' },
      regexIsolation: { type: 'string' },
      budgetExceeded: { type: 'boolean' },
      aborted: { type: 'boolean' },
      root: { type: 'string' },
    }),
    async execute(args, exec) {
      if (exec && exec.signal && exec.signal.aborted) throw new Error('cancelled')
      try {
        return await sessionSearchRun(args || {}, exec, { sessionRoot })
      } catch (error) {
        return fail(errorText(error))
      }
    },
  })

  ctx.tools.register({
    name: 'repo_map',
    description:
      'Compact repository map: file tree with sizes/line counts and top-level declarations, honouring ignore dirs and a glob filter.',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Directory to map (defaults to the session cwd).' },
        glob: { type: 'string', description: "Glob filter, e.g. '**/*.ts' or '*.py' (default '**/*')." },
        maxFiles: { type: 'integer', description: 'File cap (default 200, max 2000).' },
        includeSymbols: { type: 'boolean', description: 'Extract declarations (default true).' },
        includeSizes: { type: 'boolean', description: 'Show sizes and line counts (default true).' },
      },
    },
    output: outputSchema({
      files: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            bytes: { type: 'integer' },
            lines: { type: 'integer' },
            symbols: { type: 'array', items: { type: 'string' } },
            link: { type: 'boolean' },
          },
          additionalProperties: false,
        },
      },
      totalFiles: { type: 'integer' },
      totalBytes: { type: 'integer' },
      totalLines: { type: 'integer' },
      truncated: { type: 'boolean' },
      root: { type: 'string' },
    }),
    async execute(args, exec) {
      if (exec && exec.signal && exec.signal.aborted) throw new Error('cancelled')
      try {
        return repoMapRun(args || {}, exec)
      } catch (error) {
        return fail(errorText(error))
      }
    },
  })
}
