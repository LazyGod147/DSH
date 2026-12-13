/**
 * Contract test for the exported model normalizer.
 *
 * Runs the real gateway snapshot (closerouter_models_raw.json, 161 models)
 * through normalizeModels and asserts the compact shape the endpoint serves:
 * { id, vision, prompt, completion } per model, prices in USD per 1M tokens.
 *
 * Run: node closerouter-billing/test-normalize.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { annotateHarnessVision, apply, normalizeModels } from './index.js'

const rawPath = fileURLToPath(new URL('../closerouter_models_raw.json', import.meta.url))
const raw = JSON.parse(readFileSync(rawPath, 'utf8'))
const rows = Array.isArray(raw) ? raw : raw.data

const { models } = normalizeModels(raw)
const byId = new Map(models.map((model) => [model.id, model]))

const vision = models.filter((model) => model.vision).length
const priced = models.filter((model) => model.prompt !== null && model.completion !== null).length
const flatPriced = models.filter((model) => model.flat !== null).length
const visionVision = models.filter((model) => model.vision)
const visionTokenPriced = visionVision.filter((model) => model.prompt !== null && model.completion !== null)
const visionFlat = visionVision.filter((model) => model.flat !== null)
const visionPerImage = visionVision.filter((model) => model.unit === 'usd_per_image')
const visionPerSecond = visionVision.filter((model) => model.unit === 'usd_per_second')
const units = {}
for (const row of rows) units[row?.pricing?.unit] = (units[row?.pricing?.unit] ?? 0) + 1

console.log(`raw rows: ${rows.length}`)
console.log(`units: ${JSON.stringify(units)}`)
console.log(`models: ${models.length}`)
console.log(`vision: ${vision}`)
console.log(`priced: ${priced}`)
console.log(`unpriced (prompt/completion null): ${models.length - priced}`)
console.log(`flat-priced (image/second): ${flatPriced}`)
console.log(`vision with token prices: ${visionTokenPriced.length}`)
console.log(`vision without token prices: ${visionVision.length - visionTokenPriced.length}`)
console.log(`vision flat by unit: ${JSON.stringify({ usd_per_image: visionPerImage.length, usd_per_second: visionPerSecond.length })}`)
console.log(`vision flat values: ${JSON.stringify(visionFlat.slice(0, 3).map((model) => [model.id, model.flat, model.unit]))}`)

const failures = []
let checks = 0
const asyncChecks = []

function check(label, fn) {
  checks += 1
  try {
    fn()
  } catch (error) {
    failures.push(`${label}: ${error.message.split('\n')[0]}`)
  }
}

/** Same contract as check, for assertions that need await. */
function checkAsync(label, fn) {
  checks += 1
  asyncChecks.push(async () => {
    try {
      await fn()
    } catch (error) {
      failures.push(`${label}: ${error.message.split('\n')[0]}`)
    }
  })
}

function model(id) {
  const hit = byId.get(id)
  assert.ok(hit !== undefined, `model ${id} is missing from the normalized catalogue`)
  return hit
}

// ---- catalogue size and vision coverage ---------------------------------
check('total models is 161', () => assert.equal(models.length, 161))
check('vision models is 71', () => assert.equal(vision, 71))

// ---- compact shape: no raw gateway fields may leak ----------------------
check('every entry is exactly {id, vision, prompt, completion, unit, flat}', () => {
  for (const entry of models) {
    assert.deepEqual(
      Object.keys(entry),
      ['id', 'vision', 'prompt', 'completion', 'unit', 'flat'],
      `bad shape for ${entry.id}`,
    )
    assert.equal(typeof entry.id, 'string', `id of ${JSON.stringify(entry)} is not a string`)
    assert.ok(entry.id !== '', 'empty model id')
    assert.equal(typeof entry.vision, 'boolean', `vision of ${entry.id} is not a boolean`)
    assert.ok(entry.prompt === null || typeof entry.prompt === 'number', `prompt of ${entry.id} is not number|null`)
    assert.ok(
      entry.completion === null || typeof entry.completion === 'number',
      `completion of ${entry.id} is not number|null`,
    )
    assert.ok(entry.prompt === null || Number.isFinite(entry.prompt), `prompt of ${entry.id} is not finite`)
    assert.ok(entry.completion === null || Number.isFinite(entry.completion), `completion of ${entry.id} is not finite`)
    assert.ok(entry.unit === null || typeof entry.unit === 'string', `unit of ${entry.id} is not string|null`)
    assert.ok(entry.unit === null || entry.unit !== '', `unit of ${entry.id} is empty`)
    assert.ok(entry.flat === null || typeof entry.flat === 'number', `flat of ${entry.id} is not number|null`)
    assert.ok(entry.flat === null || Number.isFinite(entry.flat), `flat of ${entry.id} is not finite`)
    assert.ok(entry.flat === null || entry.flat >= 0, `flat of ${entry.id} is negative`)
    if (entry.unit === 'usd_per_million_tokens') assert.equal(entry.flat, null, `${entry.id} has flat on token pricing`)
    if (entry.unit === 'usd_per_image' || entry.unit === 'usd_per_second') {
      assert.equal(typeof entry.flat, 'number', `${entry.id} has no flat price for ${entry.unit}`)
    }
    assert.ok(!('pricing' in entry) && !('architecture' in entry), `${entry.id} leaks raw gateway fields`)
  }
})

check('ids are unique', () => assert.equal(new Set(models.map((entry) => entry.id)).size, models.length))

// ---- multimodal detection ------------------------------------------------
check('anthropic/claude-sonnet-5.5 is vision-capable', () => assert.equal(model('anthropic/claude-sonnet-5.5').vision, true))
check('deepseek/deepseek-v4-pro is text-only', () => assert.equal(model('deepseek/deepseek-v4-pro').vision, false))

// ---- vision coverage split, straight from the snapshot ------------------
check('vision models with token prices is 43', () => assert.equal(visionTokenPriced.length, 43))
check('vision models without token prices is 28', () => {
  assert.equal(visionVision.length - visionTokenPriced.length, 28)
  assert.equal(visionPerImage.length, 18)
  assert.equal(visionPerSecond.length, 10)
})

// ---- prices: exact values from this snapshot, USD per 1M tokens ---------
check('anthropic/claude-sonnet-5.5 price', () => {
  const entry = model('anthropic/claude-sonnet-5.5')
  assert.equal(entry.prompt, 0.384)
  assert.equal(entry.completion, 2.187)
})
check('deepseek/deepseek-v4-pro price', () => {
  const entry = model('deepseek/deepseek-v4-pro')
  assert.equal(entry.prompt, 0.0315)
  assert.equal(entry.completion, 0.0945)
})

// ---- unit / flat fields --------------------------------------------------
check('token-priced model has unit and null flat', () => {
  const entry = model('anthropic/claude-sonnet-5.5')
  assert.equal(entry.unit, 'usd_per_million_tokens')
  assert.equal(entry.flat, null)
})

// ---- pricing that cannot be a per-token price becomes null --------------
check('image-priced model yields null token prices', () => {
  const entry = model('openai/gpt-image-2')
  assert.equal(entry.prompt, null)
  assert.equal(entry.completion, null)
  assert.equal(entry.unit, 'usd_per_image')
  assert.equal(entry.flat, 0.0135)
})

check('per-second model yields null token prices and a numeric flat', () => {
  const entry = model('bytedance/seedance-2')
  assert.equal(entry.prompt, null)
  assert.equal(entry.completion, null)
  assert.equal(entry.unit, 'usd_per_second')
  assert.equal(typeof entry.flat, 'number')
  assert.equal(entry.flat, 0)
})

check('flat is never null while unit is per-image or per-second', () => {
  for (const entry of models) {
    if (entry.unit === 'usd_per_image' || entry.unit === 'usd_per_second') {
      assert.equal(typeof entry.flat, 'number', `${entry.id} is ${entry.unit} without a flat price`)
    }
  }
})

check('row without pricing yields null, not a throw', () => {
  const { models: synthetic } = normalizeModels({ data: [{ id: 'synthetic/no-pricing' }] })
  assert.equal(synthetic.length, 1)
  assert.deepEqual(synthetic[0], {
    id: 'synthetic/no-pricing',
    vision: false,
    prompt: null,
    completion: null,
    unit: null,
    flat: null,
  })
})

check('pricing with unparsable strings yields null', () => {
  const { models: synthetic } = normalizeModels({
    data: [{ id: 'synthetic/bad-prices', pricing: { prompt: 'free', completion: '' } }],
  })
  assert.deepEqual(synthetic[0], {
    id: 'synthetic/bad-prices',
    vision: false,
    prompt: null,
    completion: null,
    unit: null,
    flat: null,
  })
})

check('flat prefers the key named by the unit when several are present', () => {
  const { models: synthetic } = normalizeModels({
    data: [{ id: 'synthetic/multi', architecture: { input_modalities: ['image'] }, pricing: { second: '0.2', image: '1.25', unit: 'usd_per_image' } }],
  })
  assert.equal(synthetic[0].unit, 'usd_per_image')
  assert.equal(synthetic[0].flat, 1.25)
  assert.equal(synthetic[0].vision, true)
  assert.equal(synthetic[0].prompt, null)
})

check('unknown unit yields flat null instead of guessing a key', () => {
  const { models: synthetic } = normalizeModels({
    data: [{ id: 'synthetic/other-unit', pricing: { request: '0.004', unit: 'usd_per_request' } }],
  })
  assert.equal(synthetic[0].unit, 'usd_per_request')
  assert.equal(synthetic[0].flat, null)
})

check('missing unit yields flat null even with a known price key', () => {
  const { models: synthetic } = normalizeModels({ data: [{ id: 'synthetic/no-unit', pricing: { image: '0.5' } }] })
  assert.equal(synthetic[0].unit, null)
  assert.equal(synthetic[0].flat, null)
})

// ---- the pure normalizer must not know about DSH ------------------------
check('normalizeModels stays pure: no harnessVision field', () => {
  for (const entry of models) assert.ok(!('harnessVision' in entry), `${entry.id} already has harnessVision`)
})

// ---- harness vision annotator -------------------------------------------
function fakeLlmCtx(resolveModelInfo, options = {}) {
  return {
    get(name) {
      if (name === 'llm') return options.llmThrows ? (() => { throw new Error('llm unavailable') })() : { resolveModelInfo }
      return undefined
    },
  }
}

checkAsync('annotator maps inputModalities, swallows resolve errors, keeps input intact', async () => {
  const seen = []
  const ctx = fakeLlmCtx(async (provider, id) => {
    seen.push(`${provider}:${id}`)
    if (id === 'fake/text') return { inputModalities: ['text'] }
    if (id === 'fake/vision') return { inputModalities: ['text', 'image'] }
    throw new Error('unknown model')
  })
  const snapshot = {
    fetchedAt: 'snapshot',
    count: 3,
    models: [
      { id: 'fake/text', vision: true, prompt: 1, completion: 2, unit: 'usd_per_million_tokens', flat: null },
      { id: 'fake/vision', vision: true, prompt: null, completion: null, unit: 'usd_per_image', flat: 1.25 },
      { id: 'fake/throws', vision: false, prompt: null, completion: null, unit: null, flat: null },
    ],
  }
  const enriched = await annotateHarnessVision(ctx, snapshot)

  assert.deepEqual(enriched.models.map((entry) => entry.harnessVision), [false, true, null])
  assert.deepEqual(seen.sort(), ['closerouter:fake/text', 'closerouter:fake/throws', 'closerouter:fake/vision'])
  assert.deepEqual(Object.keys(enriched.models[0]), ['id', 'vision', 'prompt', 'completion', 'unit', 'flat', 'harnessVision'])
  assert.equal(enriched.count, 3)
  assert.equal(enriched.fetchedAt, 'snapshot')
  assert.ok(!('harnessVision' in snapshot.models[0]), 'annotator mutated the input snapshot')
  assert.equal(enriched.models[2].harnessVision, null, 'throwing resolve must yield null')
})

checkAsync('annotator resolves in parallel, at most 8 at a time', async () => {
  let inflight = 0
  let peak = 0
  const ctx = fakeLlmCtx(async (provider, id) => {
    assert.equal(provider, 'closerouter')
    inflight += 1
    peak = Math.max(peak, inflight)
    await new Promise((resolve) => setTimeout(resolve, 1))
    inflight -= 1
    return { inputModalities: id.includes('image') ? ['text', 'image'] : ['text'] }
  })
  const enriched = await annotateHarnessVision(ctx, { fetchedAt: 'snapshot', count: models.length, models })

  assert.equal(enriched.models.length, 161)
  for (const entry of enriched.models) assert.equal(typeof entry.harnessVision, 'boolean', `${entry.id} has no verdict`)
  assert.ok(peak > 1, `models were resolved sequentially (peak ${peak})`)
  assert.ok(peak <= 8, `concurrency is not bounded (peak ${peak})`)
  assert.ok(!('harnessVision' in models[0]), 'annotator mutated the shared catalogue')
  console.log(`annotator peak concurrency: ${peak}`)
})

checkAsync('annotator without a usable llm yields nulls instead of failing', async () => {
  const plain = { fetchedAt: 'snapshot', count: 2, models: [{ id: 'a' }, { id: 'b' }] }
  assert.deepEqual((await annotateHarnessVision({ get: () => undefined }, plain)).models.map((m) => m.harnessVision), [null, null])
  assert.deepEqual(
    (await annotateHarnessVision({ get: () => ({}) }, plain)).models.map((m) => m.harnessVision),
    [null, null],
  )
  assert.deepEqual(
    (await annotateHarnessVision(fakeLlmCtx(undefined, { llmThrows: true }), plain)).models.map((m) => m.harnessVision),
    [null, null],
  )
  assert.deepEqual((await annotateHarnessVision(undefined, plain)).models.map((m) => m.harnessVision), [null, null])
})

// ---- routes: connection.fetch registration, fallback and cache ----------
const BALANCE_PATH = '/api/closerouter/balance'
const MODELS_PATH = '/api/closerouter/models'

/**
 * Build a fake Host context with cordis-style `inject` and both route
 * registries, run apply, and capture the stderr diagnostics.
 */
function bootPlugin(options = {}) {
  const registries = { connection: new Map(), webServer: new Map() }
  const logs = []
  const write = process.stderr.write
  process.stderr.write = (chunk) => {
    logs.push(String(chunk))
    return true
  }
  const connection = options.connection === false
    ? undefined
    : {
        fetch: {
          register(route) {
            if (options.registerThrows === route.path) throw new Error(`duplicate route ${route.path}`)
            registries.connection.set(route.path, route)
            return async () => {}
          },
        },
      }
  const webServer = options.webServer === false
    ? undefined
    : {
        register(route) {
          if (options.registerThrows === route.path) throw new Error(`duplicate route ${route.path}`)
          registries.webServer.set(route.path, route)
          return () => {}
        },
      }
  const ctx = {
    connection,
    webServer,
    get(name) {
      if (name === 'credentials') return { resolve: async () => ({ value: 'sk-test-key' }) }
      if (name === 'llm') return options.llm
      if (name === 'connection') return connection
      if (name === 'webServer') return webServer
      return undefined
    },
    inject(deps, callback) {
      if (deps.every((dep) => ctx.get(dep) !== undefined)) callback(ctx)
      return () => {}
    },
    effect(fn) {
      return fn()
    },
    on() {},
    tools: { register() {} },
  }
  try {
    apply(ctx, {})
  } finally {
    process.stderr.write = write
  }
  return { registries, logs }
}

/** Serve one small catalogue and count upstream hits through a route. */
async function modelsRouteCalls(options = {}) {
  const savedFetch = globalThis.fetch
  const counter = { calls: 0 }
  globalThis.fetch = async () => {
    counter.calls += 1
    return new Response(
      JSON.stringify({
        data: options.empty
          ? []
          : [
            { id: 'model/text', pricing: { prompt: '1', completion: '2', unit: 'usd_per_million_tokens' } },
            { id: 'model/image', architecture: { input_modalities: ['text', 'image'] }, pricing: { image: '0.5', unit: 'usd_per_image' } },
          ],
      }),
      { status: 200 },
    )
  }
  try {
    const { registries } = bootPlugin(options)
    const route = registries[options.viaWebServer === true ? 'webServer' : 'connection'].get(MODELS_PATH)
    assert.ok(route !== undefined, 'the models route was not registered')
    const call = options.viaWebServer === true ? () => route.resource(new Request(`http://local${MODELS_PATH}`)) : () => route.fetch(new Request(`http://local${MODELS_PATH}`))
    const first = await call()
    const firstBody = await first.json()
    await call()
    return { calls: counter.calls, status: first.status, body: firstBody }
  } finally {
    globalThis.fetch = savedFetch
  }
}

checkAsync('both routes register on connection.fetch as GET below /api', async () => {
  const { registries, logs } = bootPlugin()
  assert.deepEqual([...registries.connection.keys()].sort(), [BALANCE_PATH, MODELS_PATH])
  assert.equal(registries.webServer.size, 0, 'the fallback must stay idle while connection exists')
  for (const [path, route] of registries.connection) {
    assert.ok(path.startsWith('/api/'), `${path} is outside the shared API channel`)
    assert.deepEqual(route.methods, ['GET'])
    assert.equal(route.requestBody, 'buffered')
    assert.equal(typeof route.fetch, 'function')
    assert.ok(logs.some((line) => line.includes(path) && line.includes('connection.fetch')), `no log line for ${path}`)
  }
})

checkAsync('without connection the webServer fallback registers both routes', async () => {
  const { registries, logs } = bootPlugin({ connection: false })
  assert.deepEqual([...registries.webServer.keys()].sort(), [BALANCE_PATH, MODELS_PATH])
  assert.equal(registries.connection.size, 0)
  for (const path of registries.webServer.keys()) {
    assert.ok(path.startsWith('/api/'))
    assert.ok(logs.some((line) => line.includes(path) && line.includes('webServer')), `no fallback log for ${path}`)
  }
  assert.ok(logs.some((line) => line.includes('fallback')), 'the fallback registry was not announced')
})

checkAsync('with neither registry the miss is logged instead of silent', async () => {
  const { registries, logs } = bootPlugin({ connection: false, webServer: false })
  assert.equal(registries.connection.size + registries.webServer.size, 0)
  assert.ok(logs.some((line) => line.includes('no route registry available')), 'a silent route miss')
})

checkAsync('a failing balance registration does not block the models route', async () => {
  const { registries, logs } = bootPlugin({ registerThrows: BALANCE_PATH })
  assert.ok(registries.connection.has(MODELS_PATH), 'models route was lost with the balance route')
  assert.ok(!registries.connection.has(BALANCE_PATH))
  assert.ok(logs.some((line) => line.includes(BALANCE_PATH) && line.includes('failed')), 'the failure was swallowed')
})

checkAsync('an empty catalogue is an error and is never cached', async () => {
  const run = await modelsRouteCalls({ empty: true })
  assert.equal(run.status, 502)
  assert.equal(run.body.error, 'upstream_failed')
  assert.equal(run.calls, 2, 'an empty catalogue must not be cached')
})

checkAsync('the served catalogue carries the harness verdict and the full shape', async () => {
  const run = await modelsRouteCalls({
    llm: {
      async resolveModelInfo(provider, id) {
        assert.equal(provider, 'closerouter')
        if (id === 'model/image') return { inputModalities: ['text', 'image'] }
        return { inputModalities: ['text'] }
      },
    },
  })
  assert.equal(run.status, 200)
  assert.equal(run.body.count, 2)
  assert.deepEqual(
    run.body.models.map((entry) => [entry.id, entry.harnessVision]),
    [
      ['model/text', false],
      ['model/image', true],
    ],
  )
  assert.deepEqual(Object.keys(run.body.models[0]), ['id', 'vision', 'prompt', 'completion', 'unit', 'flat', 'harnessVision'])
})

checkAsync('the fallback route serves the same payload', async () => {
  const run = await modelsRouteCalls({ connection: false, viaWebServer: true })
  assert.equal(run.status, 200)
  assert.equal(run.body.count, 2)
  assert.ok('harnessVision' in run.body.models[0], 'the fallback lost the harness verdict')
})

checkAsync('an all-null annotation is served but never cached', async () => {
  const run = await modelsRouteCalls({
    llm: {
      async resolveModelInfo() {
        throw new Error('llm service is not ready yet')
      },
    },
  })
  assert.equal(run.status, 200, 'the widget must still get an answer')
  assert.deepEqual(run.body.models.map((entry) => entry.harnessVision), [null, null])
  assert.equal(run.calls, 2, 'an all-null annotation must not be cached')
})

checkAsync('a single true verdict makes the snapshot cacheable', async () => {
  const run = await modelsRouteCalls({
    llm: {
      async resolveModelInfo(provider, id) {
        if (id === 'model/image') return { inputModalities: ['text', 'image'] }
        return { inputModalities: ['text'] }
      },
    },
  })
  assert.deepEqual(run.body.models.map((entry) => entry.harnessVision), [false, true])
  assert.equal(run.calls, 1, 'a usable annotation must be cached')
})

checkAsync('an all-false annotation is still cacheable', async () => {
  const run = await modelsRouteCalls({
    llm: {
      async resolveModelInfo() {
        return { inputModalities: ['text'] }
      },
    },
  })
  assert.deepEqual(run.body.models.map((entry) => entry.harnessVision), [false, false])
  assert.equal(run.calls, 1, 'a resolved all-false catalogue must stay cached')
})

// ---- informational: base list prices differ from this discounted view ---
const basePrices = [
  ['anthropic/claude-sonnet-5.5', 3, 15],
  ['deepseek/deepseek-v4-pro', 0.27, 1.1],
]
for (const [id, prompt, completion] of basePrices) {
  const entry = byId.get(id)
  if (entry !== undefined && (entry.prompt !== prompt || entry.completion !== completion)) {
    console.log(`note: ${id} in this snapshot is ${entry.prompt}/${entry.completion}, base list price is ${prompt}/${completion}`)
  }
}

// ---- verdict ------------------------------------------------------------
for (const run of asyncChecks) await run()

if (failures.length > 0) {
  console.error(`\nFAILED ${failures.length}/${checks} checks:`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}

console.log(`\nOK: all ${checks} normalizer checks passed`)
