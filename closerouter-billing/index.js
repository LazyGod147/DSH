/**
 * CloseRouter billing bridge: balance and spend as tools, a browser-readable
 * balance endpoint for the Client chip, a checkpoint pair for per-task
 * accounting, and an optional low-balance guard on delegation tools.
 *
 * The API key never leaves the Host: it is resolved per request from the
 * harness credential store or the launching environment.
 */

import { createRequire } from 'node:module'

import {
  SOURCE_FORM,
  SOURCE_KIND,
  clip,
  createConfigReader,
  createTaskLedger,
  decideToolAccess,
  decideTaskBudget,
  formatBudgetNotice,
  isActiveLimit,
  saveConfig,
  startsNewTask,
  taskLabelOf,
} from './budget.js'

export const name = 'closerouter-billing'

export const inject = ['tools', 'connection']

const DEFAULT_BASE_URL = 'https://api.closerouter.dev/v1'
const DEFAULT_KEY_ENV = 'CLOSEROUTER_API_KEY'
const DEFAULT_PERIOD_DAYS = 30
const REQUEST_TIMEOUT_MS = 15000
const BALANCE_TTL_MS = 30000
const MODELS_TTL_MS = 600000
/** Pricing units that bill one artifact instead of tokens: unit → its price key. */
const FLAT_PRICE_KEYS = { usd_per_image: 'image', usd_per_second: 'second' }
/** Provider id under which this gateway is configured in the DSH model config. */
const HARNESS_PROVIDER_ID = 'closerouter'
const ANNOTATE_CONCURRENCY = 8

/**
 * The wait-timeout guard is plain CommonJS so it stays free of DSH imports and
 * can be unit-tested by bare node; this package itself is ESM.
 */
const waitTimeoutGuard = createRequire(import.meta.url)('./wait-timeout-guard/wait-timeout-guard.js')

const DEFAULT_GUARD_TOOLS = [
  'subagent',
  'subagent_fork',
  'workflow',
  'delegate_architect',
  'delegate_researcher',
  'delegate_coder',
  'delegate_reviewer',
  'delegate_security',
  'delegate_designer',
]

/** Resolve the API key from the credential store, then the environment. */
async function resolveApiKey(ctx, ref) {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined && credentials !== null) {
    try {
      const hit = await credentials.resolve(ref)
      if (hit !== undefined && hit !== null && typeof hit.value === 'string' && hit.value !== '') {
        return hit.value
      }
    } catch {
      // A credential provider failure falls back to the environment.
    }
  }
  const fromEnv = process.env[ref]
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return undefined
}

/** The gateway wraps every success body in a top-level `data` object. */
function payloadOf(body) {
  if (body !== null && typeof body === 'object' && body.data !== null && typeof body.data === 'object') {
    return body.data
  }
  return body
}

/** The model catalogue may arrive bare, wrapped once, or wrapped twice. */
function modelRowsOf(body) {
  if (Array.isArray(body)) return body
  if (body !== null && typeof body === 'object' && Array.isArray(body.data)) return body.data
  const wrapped = payloadOf(body)
  if (Array.isArray(wrapped)) return wrapped
  if (wrapped !== null && typeof wrapped === 'object' && Array.isArray(wrapped.data)) return wrapped.data
  return []
}

/** Coerce a price field to a finite number, or null when it is absent. */
function priceOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/** Price in its own unit for per-image and per-second models; null for token pricing. */
function flatPriceOf(pricing) {
  const unit = typeof pricing.unit === 'string' && pricing.unit !== '' ? pricing.unit : undefined
  if (unit === undefined) return null
  const key = FLAT_PRICE_KEYS[unit]
  if (key === undefined) return null
  return priceOf(pricing[key])
}

/** Keep only the fields the Client chip needs; never echo the raw row. */
function normalizeModel(row) {
  const entry = { id: 'unknown', vision: false, prompt: null, completion: null, unit: null, flat: null }
  if (row !== null && typeof row === 'object') {
    if (typeof row.id === 'string' && row.id !== '') entry.id = row.id
    const modalities = row.architecture !== null && typeof row.architecture === 'object'
      ? row.architecture.input_modalities
      : undefined
    if (Array.isArray(modalities) && modalities.includes('image')) entry.vision = true
    const pricing = row.pricing !== null && typeof row.pricing === 'object' ? row.pricing : undefined
    if (pricing !== undefined) {
      entry.prompt = priceOf(pricing.prompt)
      entry.completion = priceOf(pricing.completion)
      if (typeof pricing.unit === 'string' && pricing.unit !== '') entry.unit = pricing.unit
      entry.flat = flatPriceOf(pricing)
    }
  }
  return entry
}

/** Normalize a raw `/models` payload into the catalogue the Client reads. */
export function normalizeModels(body) {
  return { models: modelRowsOf(body).map(normalizeModel) }
}

/**
 * Add DSH's own verdict on image input per model, which is the check the harness
 * itself uses before it agrees to send a screenshot. Pure input, new snapshot
 * out: the models are resolved in parallel, at most `concurrency` at a time.
 */
export async function annotateHarnessVision(ctx, snapshot, concurrency = ANNOTATE_CONCURRENCY) {
  let llm
  try {
    llm = ctx !== null && ctx !== undefined && typeof ctx.get === 'function' ? ctx.get('llm') : undefined
  } catch {
    llm = undefined
  }
  const resolve = llm !== null && llm !== undefined && typeof llm.resolveModelInfo === 'function'
    ? (id) => llm.resolveModelInfo(HARNESS_PROVIDER_ID, id)
    : undefined

  const models = Array.isArray(snapshot?.models) ? snapshot.models : []
  const annotated = new Array(models.length)
  let next = 0

  async function worker() {
    while (next < models.length) {
      const index = next
      next += 1
      const entry = models[index]
      let harnessVision = null
      if (resolve !== undefined) {
        try {
          const info = await resolve(entry.id)
          harnessVision = Array.isArray(info?.inputModalities) ? info.inputModalities.includes('image') : null
        } catch {
          harnessVision = null
        }
      }
      annotated[index] = { ...entry, harnessVision }
    }
  }

  const width = Math.max(1, Math.min(Math.trunc(concurrency) || 1, models.length))
  await Promise.all(Array.from({ length: width }, () => worker()))
  return { ...snapshot, models: annotated }
}

/**
 * Cacheable unless the annotation is wholly uninformative: at least one `null`
 * (the resolver never answered) and not a single `true`. A catalogue of only
 * `false` verdicts is a real answer, so it stays cacheable.
 */
function harnessVisionIsInformative(models) {
  let anyTrue = false
  let anyNull = false
  for (const entry of models) {
    if (entry.harnessVision === true) anyTrue = true
    else if (entry.harnessVision === null) anyNull = true
  }
  return anyTrue || !anyNull
}

/** Perform one authenticated GET and decode its JSON body. */
async function getJson(url, key, signal) {
  const response = await fetch(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
    signal,
  })
  const body = await response.text()
  let parsed
  try {
    parsed = body === '' ? undefined : JSON.parse(body)
  } catch {
    parsed = undefined
  }
  if (!response.ok) {
    const detail = parsed && parsed.error && typeof parsed.error === 'object' ? parsed.error : undefined
    const message = typeof detail?.message === 'string' ? detail.message : body.slice(0, 300)
    const code = typeof detail?.code === 'string' ? ` ${detail.code}` : ''
    throw new Error(`CloseRouter responded ${response.status}${code}${message === '' ? '' : `: ${message}`}`)
  }
  return parsed
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6
}

function money(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a'
  return `$${round6(value).toFixed(4)}`
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'n/a'
}

function compactTokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a'
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`
  return String(value)
}

function isoDate(daysAgo) {
  return new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 10)
}

/** stderr only: brake diagnostics never break a turn. */
function warn(scope, error) {
  try {
    const message = error !== null && error !== undefined && typeof error.message === 'string'
      ? error.message
      : String(error)
    process.stderr.write(`[closerouter-billing] ${scope}: ${message}\n`)
  } catch {
    // Diagnostics are best-effort.
  }
}

/**
 * A user message carrying the registered `schedule`/`notice` source. Same shape
 * `createUserMessage` produces; built by hand so the plugin needs no import.
 */
function noticeMessage(text, summary) {
  let id
  try {
    id = globalThis.crypto.randomUUID()
  } catch {
    id = `notice-${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, form: SOURCE_FORM, summary: clip(summary) },
  }
}

/** The factory from the `llm` service or the module, else null. */
async function resolveMessageFactory(ctx) {
  try {
    const service = ctx.get('llm')
    if (service !== null && service !== undefined && typeof service.createUserMessage === 'function') {
      return service.createUserMessage.bind(service)
    }
  } catch {
    // Missing service: try the module.
  }
  try {
    const mod = await import('@deepseek-ai/dsh-llm')
    const factory = mod?.createUserMessage ?? mod?.default?.createUserMessage
    if (typeof factory === 'function') return factory
  } catch {
    // Not resolvable from a workspace plugin: the manual shape is enough.
  }
  return null
}

/** Build the notice through the factory when there is one, else by hand. */
async function buildNotice(ctx, text, summary) {
  const factory = await resolveMessageFactory(ctx)
  if (factory === null) return noticeMessage(text, summary)
  try {
    const message = factory({ content: [{ type: 'text', text }], source: { kind: SOURCE_KIND, form: SOURCE_FORM, summary: clip(summary) } })
    if (message !== null && typeof message === 'object' && typeof message.id === 'string') return message
  } catch {
    // A failing factory must not lose the notice.
  }
  return noticeMessage(text, summary)
}

/** The live agent of one session id, or undefined. */
function agentOf(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  try {
    const service = ctx.get('agents')
    if (service === null || service === undefined || typeof service.get !== 'function') return undefined
    const agent = service.get(sessionId)
    return agent !== null && agent !== undefined && typeof agent.followup === 'function' ? agent : undefined
  } catch {
    return undefined
  }
}

/**
 * Deliver the budget notice to the parent (lead) session when this one has a
 * parent, and to this session otherwise. Never throws: a delivery problem is
 * a stderr line, not a broken turn.
 */
async function deliverBudgetNotice(ctx, agent, text, summary) {
  try {
    const parentId = agent?.session?.header?.parentSession
    const target = agentOf(ctx, parentId) ?? agent
    if (target === undefined || typeof target.followup !== 'function') {
      warn('budget-notice', new Error('no agent with followup for the notice'))
      return false
    }
    const message = await buildNotice(ctx, text, summary)
    target.followup(message)
    return true
  } catch (error) {
    warn('budget-notice', error)
    return false
  }
}

function sliceOf(payload, dimension) {
  if (payload === undefined || payload === null || typeof payload !== 'object') return []
  const rows = payload[`by_${dimension}`]
  if (!Array.isArray(rows)) return []
  return rows.filter((row) => row !== null && typeof row === 'object')
}

/** One CloseRouter account reader with a short balance cache. */
function createReader(ctx, options) {
  const cache = { at: 0, value: undefined, pending: undefined }
  const modelCache = { at: 0, value: undefined, pending: undefined }

  async function key() {
    const resolved = await resolveApiKey(ctx, options.apiKeyEnv)
    if (resolved === undefined) {
      throw new Error(
        `no CloseRouter API key: store ${options.apiKeyEnv} in Settings → Models, or export it before launching`,
      )
    }
    return resolved
  }

  async function fetchCredits(force) {
    if (!force && cache.value !== undefined && Date.now() - cache.at < BALANCE_TTL_MS) return cache.value
    if (cache.pending !== undefined) return cache.pending
    cache.pending = (async () => {
      const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      const body = payloadOf(await getJson(`${options.baseURL}/credits`, await key(), signal))
      const snapshot = {}
      if (typeof body?.total_credits === 'number' && Number.isFinite(body.total_credits)) {
        snapshot.balanceUsd = round6(body.total_credits)
      }
      if (typeof body?.total_usage === 'number' && Number.isFinite(body.total_usage)) {
        snapshot.totalUsageUsd = round6(body.total_usage)
      }
      snapshot.updatedAt = new Date().toISOString()
      cache.value = snapshot
      cache.at = Date.now()
      return snapshot
    })()
    try {
      return await cache.pending
    } finally {
      cache.pending = undefined
    }
  }

  async function fetchUsage(days) {
    const url
      = `${options.baseURL}/usage?start_date=${isoDate(days)}&end_date=${isoDate(0)}`
        + '&group_by=model&group_by=day'
    return payloadOf(await getJson(url, await key(), AbortSignal.timeout(REQUEST_TIMEOUT_MS)))
  }

  async function fetchModels(apiKey) {
    if (modelCache.value !== undefined && Date.now() - modelCache.at < MODELS_TTL_MS) return modelCache.value
    if (modelCache.pending !== undefined) return modelCache.pending
    modelCache.pending = (async () => {
      const body = await getJson(`${options.baseURL}/models`, apiKey, AbortSignal.timeout(REQUEST_TIMEOUT_MS))
      const { models } = normalizeModels(body)
      // An empty catalogue is a broken read, not a state worth caching for 10 minutes.
      if (models.length === 0) throw new Error('CloseRouter returned an empty model catalogue')
      const snapshot = await annotateHarnessVision(ctx, {
        fetchedAt: new Date().toISOString(),
        count: models.length,
        models,
      })
      // An unannotated catalogue is served but not cached, so the next request
      // retries the vision resolver instead of hiding the widget for 10 minutes.
      if (harnessVisionIsInformative(snapshot.models)) {
        modelCache.value = snapshot
        modelCache.at = Date.now()
      }
      return snapshot
    })()
    try {
      return await modelCache.pending
    } finally {
      modelCache.pending = undefined
    }
  }

  return { fetchCredits, fetchUsage, fetchModels, key }
}

/** Build the model-facing summary of a balance and period report. */
function renderReport(report) {
  const lines = ['CloseRouter']
  lines.push(`Баланс: ${money(report.balanceUsd)}`)
  if (report.totalUsageUsd !== undefined) lines.push(`Всего потрачено: ${money(report.totalUsageUsd)}`)

  const period = report.period
  if (period !== undefined) {
    lines.push('')
    lines.push(
      `За ${period.days} дн.: ${money(period.costUsd)} · ${count(period.requests)} запросов · ${compactTokens(period.tokens)} токенов`,
    )
    if (period.failedRequests !== undefined && period.failedRequests > 0) {
      lines.push(`Ошибок: ${count(period.failedRequests)}`)
    }
    if (Array.isArray(report.models) && report.models.length > 0) {
      lines.push('По моделям:')
      for (const model of report.models) {
        lines.push(
          `  ${model.model} — ${money(model.costUsd)} · ${count(model.requests)} запросов · ${compactTokens(model.tokens)}`,
        )
      }
    }
    if (Array.isArray(report.days) && report.days.length > 0) {
      lines.push('По дням (последние):')
      for (const day of report.days.slice(-7)) lines.push(`  ${day.date} — ${money(day.costUsd)}`)
    }
  }
  return lines.join('\n')
}

/** Collect balance and period statistics for the billing tool. */
async function collect(reader, args) {
  const days = typeof args.period_days === 'number' ? args.period_days : DEFAULT_PERIOD_DAYS
  const credits = await reader.fetchCredits(true)

  const report = {}
  if (credits.balanceUsd !== undefined) report.balanceUsd = credits.balanceUsd
  if (credits.totalUsageUsd !== undefined) report.totalUsageUsd = credits.totalUsageUsd

  const usage = await reader.fetchUsage(days)
  const totals = usage && typeof usage === 'object' ? usage.totals : undefined
  if (totals !== undefined && totals !== null && typeof totals === 'object') {
    const period = { days }
    if (typeof totals.cost === 'number' && Number.isFinite(totals.cost)) period.costUsd = round6(totals.cost)
    if (typeof totals.requests === 'number' && Number.isFinite(totals.requests)) period.requests = totals.requests
    if (typeof totals.failed_requests === 'number' && Number.isFinite(totals.failed_requests)) {
      period.failedRequests = totals.failed_requests
    }
    if (typeof totals.total_tokens === 'number' && Number.isFinite(totals.total_tokens)) {
      period.tokens = totals.total_tokens
    }
    report.period = period
  }

  const models = sliceOf(usage, 'model')
    .map((row) => {
      const entry = { model: typeof row.model === 'string' && row.model !== '' ? row.model : 'unknown' }
      if (typeof row.cost === 'number' && Number.isFinite(row.cost)) entry.costUsd = round6(row.cost)
      if (typeof row.requests === 'number' && Number.isFinite(row.requests)) entry.requests = row.requests
      if (typeof row.total_tokens === 'number' && Number.isFinite(row.total_tokens)) entry.tokens = row.total_tokens
      return entry
    })
    .sort((left, right) => (right.costUsd ?? 0) - (left.costUsd ?? 0))
  if (models.length > 0) report.models = models

  const days_ = sliceOf(usage, 'day')
    .map((row) => {
      const entry = {}
      if (typeof row.date === 'string' && row.date !== '') entry.date = row.date
      if (typeof row.cost === 'number' && Number.isFinite(row.cost)) entry.costUsd = round6(row.cost)
      return entry
    })
    .filter((row) => row.date !== undefined)
  if (days_.length > 0) report.days = days_

  report.text = renderReport(report)
  return report
}

const BILLING_DESCRIPTION
  = 'Read the CloseRouter gateway account balance and recent spend. Use it when the user asks how much credit is left, how much the API cost, or which models consumed the budget. Returns USD figures reported by the gateway billing API.'

const GUARD_DESCRIPTION
  = 'Check whether the CloseRouter account still has enough credit before an expensive step. Returns a verdict: ok, warn, or stop. Call it before starting a large task or a fan-out of subagents, and stop to ask the user when the verdict is stop.'

const MARK_DESCRIPTION
  = 'Record a spend checkpoint for the current task. Returns the checkpoint id and the current lifetime spend so a later closerouter_session_usage call can report what this task cost. Mark once when a task starts.'

const USAGE_DESCRIPTION
  = 'Report what CloseRouter charged since a checkpoint or a time window. Use it to answer what one task cost. Without a checkpoint id it measures from the newest checkpoint; without any checkpoint it measures the given minutes.'

function textOutput(properties, required) {
  return {
    type: 'object',
    properties: { ...properties, text: { type: 'string', description: 'Human-readable summary.' } },
    required: [...required, 'text'],
    additionalProperties: false,
  }
}

function textRender(args, value) {
  return [{ type: 'text', text: value.text }]
}

export function apply(ctx, config = {}) {
  const options = {
    baseURL:
      typeof config.baseURL === 'string' && config.baseURL !== ''
        ? config.baseURL.replace(/\/+$/, '')
        : DEFAULT_BASE_URL,
    apiKeyEnv: typeof config.apiKeyEnv === 'string' && config.apiKeyEnv !== '' ? config.apiKeyEnv : DEFAULT_KEY_ENV,
    stopBalanceUsd:
      typeof config.stopBalanceUsd === 'number' && Number.isFinite(config.stopBalanceUsd) && config.stopBalanceUsd >= 0
        ? config.stopBalanceUsd
        : 0.25,
    guardEnabled: config.guardEnabled !== false,
    guardTools: Array.isArray(config.guardTools) && config.guardTools.length > 0
      ? config.guardTools.filter((entry) => typeof entry === 'string')
      : DEFAULT_GUARD_TOOLS,
    waitTimeoutGuardEnabled: config.waitTimeoutGuard !== false,
    waitTimeoutMaxMs:
      typeof config.waitTimeoutMaxMs === 'number'
      && Number.isFinite(config.waitTimeoutMaxMs)
      && config.waitTimeoutMaxMs > 0
        ? config.waitTimeoutMaxMs
        : waitTimeoutGuard.DEFAULT_MAX_WAIT_TIMEOUT_MS,
    // `budget.config.json` next to the plugin sources owns the cap; the config
    // entry is only a fallback for a deployment without that file.
    budgetDir: typeof config.budgetDir === 'string' && config.budgetDir !== '' ? config.budgetDir : undefined,
    taskLimitUsd:
      typeof config.taskLimitUsd === 'number' && Number.isFinite(config.taskLimitUsd)
        ? config.taskLimitUsd
        : undefined,
    budgetEnabled: config.budgetEnabled !== false,
  }

  const reader = createReader(ctx, options)
  const checkpoints = new Map()
  let checkpointSeq = 0

  // ---- balance and spend -------------------------------------------------
  ctx.tools.register({
    name: 'closerouter_billing',
    description: BILLING_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        period_days: {
          type: 'integer',
          description: `Days of history to total, 1 to 366. Defaults to ${DEFAULT_PERIOD_DAYS}.`,
        },
      },
    },
    output: {
      schema: textOutput(
        {
          balanceUsd: { type: 'number', description: 'Current available credit in USD.' },
          totalUsageUsd: { type: 'number', description: 'Lifetime spend charged by the gateway.' },
          period: {
            type: 'object',
            properties: {
              days: { type: 'integer' },
              costUsd: { type: 'number' },
              requests: { type: 'integer' },
              failedRequests: { type: 'integer' },
              tokens: { type: 'integer' },
            },
            required: ['days'],
            additionalProperties: false,
          },
          models: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                model: { type: 'string' },
                costUsd: { type: 'number' },
                requests: { type: 'integer' },
                tokens: { type: 'integer' },
              },
              required: ['model'],
              additionalProperties: false,
            },
          },
          days: {
            type: 'array',
            items: {
              type: 'object',
              properties: { date: { type: 'string' }, costUsd: { type: 'number' } },
              required: ['date'],
              additionalProperties: false,
            },
          },
        },
        [],
      ),
      render: textRender,
    },
    async execute(args, exec) {
      const signal = exec.signal
      if (signal.aborted) throw new Error('cancelled')
      return collect(reader, args ?? {})
    },
  })

  // ---- guard -------------------------------------------------------------
  ctx.tools.register({
    name: 'closerouter_guard',
    description: GUARD_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        min_balance_usd: {
          type: 'number',
          description: `Stop below this balance. Defaults to the configured ${options.stopBalanceUsd}.`,
        },
      },
    },
    output: {
      schema: textOutput(
        {
          ok: { type: 'boolean', description: 'False when the balance is at or below the stop threshold.' },
          balanceUsd: { type: 'number' },
          thresholdUsd: { type: 'number' },
          verdict: { type: 'string', enum: ['ok', 'warn', 'stop'] },
        },
        ['ok', 'verdict'],
      ),
      render: textRender,
    },
    async execute(args) {
      const threshold
        = typeof args?.min_balance_usd === 'number' && Number.isFinite(args.min_balance_usd)
          ? args.min_balance_usd
          : options.stopBalanceUsd
      const snapshot = await reader.fetchCredits(false)
      const balance = snapshot.balanceUsd
      const value = { thresholdUsd: round6(threshold), ok: true, verdict: 'ok' }
      if (balance !== undefined) value.balanceUsd = balance

      let text
      if (balance === undefined) {
        value.ok = false
        value.verdict = 'warn'
        text = 'CloseRouter: баланс неизвестен, проверка не удалась. Продолжай осторожно.'
      } else if (balance <= threshold) {
        value.ok = false
        value.verdict = 'stop'
        text = `CloseRouter: баланс ${money(balance)} — на пределе (порог ${money(threshold)}). Останови работу и попроси пользователя пополнить баланс.`
      } else if (balance <= threshold * 2) {
        value.verdict = 'warn'
        text = `CloseRouter: баланс ${money(balance)} — близко к порогу ${money(threshold)}. Продолжай, но без лишних делегирований.`
      } else {
        text = `CloseRouter: баланс ${money(balance)}, порог ${money(threshold)}. Можно продолжать.`
      }
      value.text = text
      return value
    },
  })

  // ---- per-task accounting ----------------------------------------------
  ctx.tools.register({
    name: 'closerouter_mark',
    description: MARK_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Short name for the task, such as the user request summary.' },
      },
    },
    output: {
      schema: textOutput(
        {
          checkpointId: { type: 'string' },
          label: { type: 'string' },
          balanceUsd: { type: 'number' },
          totalUsageUsd: { type: 'number' },
        },
        ['checkpointId'],
      ),
      render: textRender,
    },
    async execute(args) {
      const snapshot = await reader.fetchCredits(true)
      checkpointSeq += 1
      const checkpointId = `cp-${checkpointSeq}`
      const label = typeof args?.label === 'string' && args.label !== '' ? args.label : undefined
      checkpoints.set(checkpointId, { at: Date.now(), totalUsageUsd: snapshot.totalUsageUsd, label })
      const value = { checkpointId }
      if (label !== undefined) value.label = label
      if (snapshot.balanceUsd !== undefined) value.balanceUsd = snapshot.balanceUsd
      if (snapshot.totalUsageUsd !== undefined) value.totalUsageUsd = snapshot.totalUsageUsd
      value.text = `Точка отсчёта ${checkpointId}${label === undefined ? '' : ` (${label})`}: потрачено всего ${money(snapshot.totalUsageUsd)}, баланс ${money(snapshot.balanceUsd)}.`
      return value
    },
  })

  ctx.tools.register({
    name: 'closerouter_session_usage',
    description: USAGE_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        checkpoint_id: { type: 'string', description: 'Checkpoint id from closerouter_mark. Defaults to the newest one.' },
        minutes: { type: 'integer', description: 'Window in minutes when no checkpoint exists. Defaults to 120.' },
      },
    },
    output: {
      schema: textOutput(
        {
          since: { type: 'string' },
          costUsd: { type: 'number' },
          balanceUsd: { type: 'number' },
          totalUsageUsd: { type: 'number' },
          checkpointId: { type: 'string' },
        },
        [],
      ),
      render: textRender,
    },
    async execute(args) {
      const snapshot = await reader.fetchCredits(true)
      let checkpoint
      let checkpointId
      if (typeof args?.checkpoint_id === 'string' && checkpoints.has(args.checkpoint_id)) {
        checkpointId = args.checkpoint_id
        checkpoint = checkpoints.get(checkpointId)
      } else if (checkpoints.size > 0) {
        checkpointId = [...checkpoints.keys()].at(-1)
        checkpoint = checkpoints.get(checkpointId)
      }

      const value = {}
      let text
      if (checkpoint !== undefined && snapshot.totalUsageUsd !== undefined && checkpoint.totalUsageUsd !== undefined) {
        const delta = Math.max(0, snapshot.totalUsageUsd - checkpoint.totalUsageUsd)
        value.checkpointId = checkpointId
        value.costUsd = round6(delta)
        value.since = new Date(checkpoint.at).toISOString()
        if (snapshot.balanceUsd !== undefined) value.balanceUsd = snapshot.balanceUsd
        if (snapshot.totalUsageUsd !== undefined) value.totalUsageUsd = snapshot.totalUsageUsd
        const label = checkpoint.label === undefined ? '' : ` «${checkpoint.label}»`
        text = `С задачи${label} (${checkpointId}, ${new Date(checkpoint.at).toLocaleString('ru-RU')}) потрачено ${money(delta)}. Баланс сейчас ${money(snapshot.balanceUsd)}.`
      } else {
        const minutes = typeof args?.minutes === 'number' && args.minutes > 0 ? args.minutes : 120
        const since = new Date(Date.now() - minutes * 60000)
        value.since = since.toISOString()
        text = `Точек отсчёта нет. Общее списание по аккаунту ${money(snapshot.totalUsageUsd)}, баланс ${money(snapshot.balanceUsd)}; точечный расход появится после closerouter_mark. Окно ${minutes} мин начинается ${since.toISOString()}.`
        if (snapshot.balanceUsd !== undefined) value.balanceUsd = snapshot.balanceUsd
        if (snapshot.totalUsageUsd !== undefined) value.totalUsageUsd = snapshot.totalUsageUsd
      }
      value.text = text
      return value
    },
  })

  // ---- per-task spend brake ---------------------------------------------
  // One task = the work between two user messages. Spend is the gateway's
  // lifetime `total_usage` delta since the task opened, because `/credits`
  // reports no per-task figure. The ledger, the cap file and the decision are
  // in budget.js; this block only feeds them and acts on the verdict.
  const ledger = createTaskLedger()
  // Re-read the cap only when the file actually changed: this runs on every
  // pre-step and pre-execute.
  const readConfig = createConfigReader(options.budgetDir)

  /** The cap in force: the settings file wins, then the config entry. */
  function taskLimit() {
    try {
      const stored = readConfig()
      if (typeof stored.taskLimitUsd === 'number') return stored.taskLimitUsd
    } catch (error) {
      warn('budget-config', error)
    }
    return options.taskLimitUsd ?? 0.5
  }

  /** Open a task with the current lifetime spend as its baseline. */
  async function startTask(label) {
    let baseline
    try {
      // Forced: the 30 s cache would hand the baseline back as the first reading.
      baseline = (await reader.fetchCredits(true)).totalUsageUsd
    } catch (error) {
      // Fail-open: an unknown baseline keeps the task unlimited until the next one.
      warn('budget-baseline', error)
      baseline = undefined
    }
    ledger.start(label, baseline)
  }

  /**
   * One budget check. Returns the verdict plus the snapshot that produced it;
   * a read failure yields `spentUsd: null`, which never stops anything.
   */
  async function checkBudget() {
    const limitUsd = taskLimit()
    if (!options.budgetEnabled || !isActiveLimit(limitUsd)) {
      return { limitUsd, spentUsd: null, over: false, shouldStopNow: false }
    }
    const current = ledger.current
    if (current === undefined) return { limitUsd, spentUsd: null, over: false, shouldStopNow: false, spendUnknown: true }
    let totalUsageUsd
    try {
      // Forced: a cached reading is up to 30 s stale, which is exactly the spend
      // that must be caught before the next model call.
      totalUsageUsd = (await reader.fetchCredits(true)).totalUsageUsd
    } catch (error) {
      ledger.markSpendUnknown()
      warn('budget-check', error)
      return { limitUsd, spentUsd: null, over: false, shouldStopNow: false, spendUnknown: true }
    }
    const spentUsd = ledger.spentUsd(totalUsageUsd)
    const verdict = decideTaskBudget({
      spentUsd,
      limitUsd,
      alreadyStopped: current.stopped,
      spendUnknown: current.spendUnknown,
      cancelledThisTurn: current.cancelledThisTurn,
    })
    return { limitUsd, spentUsd, ...verdict }
  }

  /**
   * Interrupt the turn and warn the lead. Two guards: `claimStop` keeps the
   * stop to one per task, `claimCancel` keeps the cancel to one per turn — a
   * cap change re-arms the stop but must not cancel (and notify) again.
   */
  function tripBrake(agent, verdict) {
    if (!ledger.claimStop()) return
    if (!ledger.claimCancel()) return
    const notice = formatBudgetNotice({
      spentUsd: verdict.spentUsd,
      limitUsd: verdict.limitUsd,
      taskLabel: ledger.current?.label,
    })
    try {
      if (agent !== null && agent !== undefined && typeof agent.cancel === 'function') {
        agent.cancel({ kind: 'hook', reason: clip(notice.summary) })
      }
    } catch (error) {
      warn('budget-cancel', error)
    }
    // Detached on purpose: delivery is a notification, not part of the decision.
    void deliverBudgetNotice(ctx, agent, notice.text, notice.summary)
  }

  const BUDGET_DESCRIPTION
    = 'Show or set the hard per-task spend cap in USD. Without arguments it reports the cap, the spend of the current task and what is left; with limit_usd it saves the new cap to budget.config.json (0 or a negative number turns the brake off).'

  ctx.tools.register({
    name: 'closerouter_budget',
    description: BUDGET_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        limit_usd: {
          type: 'number',
          description: 'New per-task cap in USD. 0 or negative disables the brake.',
        },
      },
    },
    output: {
      schema: textOutput(
        {
          limitUsd: { type: 'number' },
          spentUsd: { type: 'number' },
          remainingUsd: { type: 'number' },
          enabled: { type: 'boolean' },
          saved: { type: 'boolean' },
        },
        ['limitUsd', 'enabled'],
      ),
      render: textRender,
    },
    async execute(args) {
      const value = {}
      const requested = args?.limit_usd
      if (typeof requested === 'number' && Number.isFinite(requested)) {
        const saved = saveConfig({ taskLimitUsd: requested }, options.budgetDir)
        value.saved = true
        value.limitUsd = saved.taskLimitUsd
        // A new cap re-arms the stop so tools may block again, but this turn's
        // cancel stays spent: no second cancel and no second notice.
        ledger.rearm()
      } else {
        value.saved = false
        value.limitUsd = taskLimit()
      }
      value.enabled = isActiveLimit(value.limitUsd)

      const spent = await checkBudget().then((verdict) => verdict.spentUsd).catch(() => null)
      if (typeof spent === 'number') {
        value.spentUsd = round6(spent)
        if (value.enabled) value.remainingUsd = round6(Math.max(0, value.limitUsd - spent))
      }

      const lines = []
      if (value.saved) lines.push(`Лимит на задачу сохранён: ${money(value.limitUsd)}.`)
      if (value.enabled) {
        lines.push(`Лимит на задачу: ${money(value.limitUsd)}.`)
        if (typeof value.spentUsd === 'number') {
          lines.push(`Расход текущей задачи: ${money(value.spentUsd)}.`)
          lines.push(`Осталось: ${money(value.remainingUsd)}.`)
          if (value.remainingUsd <= 0) lines.push('Лимит исчерпан: тормоз уже сработал на этой задаче.')
        } else {
          lines.push('Расход текущей задачи неизвестен (нет ключа, сети или задачи ещё не было).')
        }
      } else {
        lines.push(`Лимит на задачу: ${money(value.limitUsd)} — тормоз выключен.`)
      }
      value.text = lines.join('\n')
      return value
    },
  })

  // A genuine user prompt opens a task. Synthetic `inject()` context and
  // `followup()` notices also arrive as user-role messages, so the source kind
  // tells them apart; `agent/pre-step` carries the claimed batch.
  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      if (startsNewTask(payload?.messages)) {
        await startTask(taskLabelOf(payload?.messages))
      } else if (ledger.current === undefined) {
        // A session resumed mid-turn has no observed prompt: open one lazily.
        await startTask('')
      }
    } catch (error) {
      warn('budget-task-start', error)
    }
    let verdict
    try {
      verdict = await checkBudget()
    } catch (error) {
      warn('budget-check', error)
      return next()
    }
    if (!verdict.over) return next()
    if (verdict.shouldStopNow) tripBrake(payload?.agent, verdict)
    // Rejecting opens no step, so no model request is made for it.
    return { kind: 'reject' }
  })

  // The tool-side twin of the gate above: once the cap is spent, no tool call
  // runs either, even one already dispatched in the same step.
  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      const verdict = await checkBudget()
      const access = decideToolAccess({
        toolName: exec?.name,
        over: verdict.over,
        spentUsd: verdict.spentUsd,
        limitUsd: verdict.limitUsd,
      })
      if (access.allow) return next()
      if (verdict.shouldStopNow) tripBrake(exec?.agent, verdict)
      return {
        kind: 'deny',
        reason: access.denyReason,
        info: { name: 'CloseRouterBudgetError', code: 'TASK_BUDGET_EXCEEDED' },
      }
    } catch (error) {
      warn('budget-check', error)
      return next()
    }
  })

  // Registered first and in its own listener so it never reaches into the
  // balance guard below: a throw here is swallowed and the chain continues.
  if (options.waitTimeoutGuardEnabled) {
    ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        const verdict = waitTimeoutGuard.checkWaitTimeout(exec, options.waitTimeoutMaxMs)
        if (verdict !== null && verdict !== undefined) return verdict
      } catch {
        // A guard failure never blocks or changes a tool call.
      }
      return next()
    })
  }

  // ---- low-balance guard on delegation ----------------------------------
  if (options.guardEnabled) {
    ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        if (!options.guardTools.includes(exec.name)) return next()
        const snapshot = await reader.fetchCredits(false)
        if (snapshot.balanceUsd !== undefined && snapshot.balanceUsd <= options.stopBalanceUsd) {
          return {
            kind: 'deny',
            reason: `CloseRouter balance ${money(snapshot.balanceUsd)} is at or below the ${money(options.stopBalanceUsd)} stop threshold, so delegation is paused. Ask the user to top up the account; work that needs no new model calls can continue.`,
            info: { name: 'CloseRouterBalanceError', code: 'INSUFFICIENT_BALANCE' },
          }
        }
      } catch {
        // A billing read failure never blocks work.
      }
      return next()
    })
  }

  // ---- browser endpoints ------------------------------------------------
  // `/api/*` belongs to the Client Connection SharedChannel, which answers
  // anything unregistered with 404, so both paths go into its exact Fetch
  // registry. `webServer` stays as a fallback for a Host without Connection.
  const handlers = new Map([
    ['/api/closerouter/balance', async () => {
      try {
        const snapshot = await reader.fetchCredits(false)
        return new Response(JSON.stringify(snapshot), {
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        })
      } catch (error) {
        return new Response(JSON.stringify({ error: String(error?.message ?? error) }), {
          status: 502,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        })
      }
    }],
    ['/api/closerouter/models', async () => {
      let apiKey
      try {
        apiKey = await resolveApiKey(ctx, options.apiKeyEnv)
      } catch {
        apiKey = undefined
      }
      if (apiKey === undefined) {
        return new Response(JSON.stringify({ error: 'missing_api_key' }), {
          status: 500,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        })
      }
      try {
        // Enrichment rides inside the cached read, so the 10 minute TTL
        // also covers DSH's per-model vision verdicts.
        const snapshot = await reader.fetchModels(apiKey)
        return new Response(JSON.stringify(snapshot), {
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        })
      } catch (error) {
        const message = String(error?.message ?? error).split(apiKey).join('***').slice(0, 300)
        return new Response(JSON.stringify({ error: 'upstream_failed', message }), {
          status: 502,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        })
      }
    }],
  ])

  let routeRegistry
  try {
    ctx.inject(['connection'], (connectionCtx) => {
      if (routeRegistry !== undefined) return
      for (const [path, handler] of handlers) {
        try {
          connectionCtx.effect(
            () =>
              connectionCtx.connection.fetch.register({
                path,
                methods: ['GET'],
                requestBody: 'buffered',
                fetch: (request) => handler(request),
              }),
            `closerouter-billing: ${path} route`,
          )
          process.stderr.write(`[closerouter-billing] GET ${path} registered on connection.fetch\n`)
        } catch (error) {
          process.stderr.write(
            `[closerouter-billing] GET ${path} failed on connection.fetch: ${String(error?.message ?? error)}\n`,
          )
        }
      }
      routeRegistry = 'connection'
    })
  } catch {
    // An unusable injection point leaves the fallback below in charge.
  }

  try {
    ctx.inject(['webServer'], (webCtx) => {
      if (routeRegistry !== undefined) return
      for (const [path, handler] of handlers) {
        try {
          webCtx.effect(
            () => webCtx.webServer.register({ kind: 'exact', path, resource: (request) => handler(request) }),
            `closerouter-billing: ${path} route`,
          )
          process.stderr.write(`[closerouter-billing] GET ${path} registered on webServer (fallback)\n`)
        } catch (error) {
          process.stderr.write(
            `[closerouter-billing] GET ${path} failed on webServer: ${String(error?.message ?? error)}\n`,
          )
        }
      }
      routeRegistry = 'webServer'
    })
  } catch {
    // Nothing else to fall back to.
  }

  if (routeRegistry === undefined && ctx.get('connection') === undefined && ctx.get('webServer') === undefined) {
    process.stderr.write(
      '[closerouter-billing] no route registry available: neither connection nor webServer is active, /api/closerouter/* will 404\n',
    )
  }
}
