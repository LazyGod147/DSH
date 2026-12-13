/**
 * Where observer notices go.
 *
 * The user watches a dedicated session (by default «Проблемы DSH» in the
 * default workspace): every notice, batch report and «Почини» hint must land
 * there instead of the current root session. This module owns the pure part of
 * that choice — picking one session out of a list by its title — plus the
 * cached, never-throwing lookup that turns the choice into a live session id.
 *
 * The lookup is deliberately cheap and self-healing:
 *   - one search per process, cached id (a search per notice would be a corpus
 *     listing every time);
 *   - a cached id whose agent is gone (`agents.get` -> undefined) is dropped and
 *     searched for exactly once more, then the caller falls back;
 *   - no target, no service, or a throwing service all return null, so the
 *     caller can deliver to the root session and never lose a report.
 *
 * Titles are not part of a session header: DSH keeps the latest title as a
 * `session/title` log event, folded by the `sessionTitle` service. The helper
 * therefore reads a title from whatever the caller could gather (header field,
 * snapshot, plain string) and compares it normalized.
 */

/** Default notice target: the session the user created by hand. */
export const DEFAULT_TARGET_TITLE = 'Проблемы DSH'

/** Separator used to compare paths across Windows/POSIX spellings. */
const SEPARATORS = /[\\/]+/g

/** Collapse every whitespace run into one space and trim. */
function collapse(text) {
  return String(text == null ? '' : text).replace(/\s+/gu, ' ').trim()
}

/**
 * Filler words ignored when comparing titles.
 *
 * DSH names a session itself from the first prompt, so the stored title rarely
 * matches the wanted one word for word: the user asks for «Проблемы DSH» while
 * the session is titled «Проблемы с DSH». Dropping short service words lets the
 * significant tokens decide, while "Проблемы DSH" still never matches a title
 * like «Доклады в сессию Проблемы DSH» (that one carries an extra token).
 */
const STOP_WORDS = new Set([
  'с', 'со', 'и', 'в', 'во', 'на', 'по', 'для', 'о', 'об', 'от', 'до', 'из', 'к', 'ко', 'у', 'за', 'над', 'под', 'при',
  'the', 'of', 'for', 'to', 'in', 'on', 'and', 'a', 'an',
])

/** Significant tokens of a title: punctuation dropped, filler words removed. */
export function titleTokens(text) {
  return collapse(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/u)
    .filter((token) => token !== '' && !STOP_WORDS.has(token))
}

/**
 * Whether an actual session title answers a wanted one.
 *
 * Two tiers: an exact normalized match, or the same significant tokens on both
 * sides. The second tier is what survives DSH's own title generation; a title
 * with extra significant words ("Доклады в сессию Проблемы DSH") still does not
 * match, because «доклады», «сессию» survive the filter.
 */
export function titleMatches(actual, wanted) {
  const left = normalizeTitle(actual)
  const right = normalizeTitle(wanted)
  if (right === '') return false
  if (left === right) return true
  const a = titleTokens(actual)
  const b = titleTokens(wanted)
  if (a.length === 0 || a.length !== b.length) return false
  const rest = [...a]
  for (const token of b) {
    const at = rest.indexOf(token)
    if (at === -1) return false
    rest.splice(at, 1)
  }
  return rest.length === 0
}

/**
 * Normalize a session title for comparison: trim, collapse inner whitespace,
 * lower-case. «  проблемы   dsh  » and «Проблемы DSH» become the same string.
 */
export function normalizeTitle(text) {
  return collapse(text).toLowerCase()
}

/**
 * Normalize a workspace path for comparison: forward slashes, no trailing
 * separator, lower case on Windows. Returns '' for a missing path.
 */
export function normalizeWorkspace(dir, platform = null) {
  const raw = collapse(dir)
  if (raw === '') return ''
  const slashed = raw.replace(SEPARATORS, '/').replace(/\/+$/u, '')
  const host = typeof platform === 'string' ? platform : (globalThis.process && globalThis.process.platform) || ''
  return host === 'win32' ? slashed.toLowerCase() : slashed
}

/** Best-effort title text out of a header, a snapshot, or a bare string. */
function titleTextOf(session) {
  if (typeof session === 'string') return session
  if (!session || typeof session !== 'object') return ''
  const holders = [session, session.header, session.title]
  for (const holder of holders) {
    if (!holder || typeof holder !== 'object') continue
    for (const field of ['title', 'name', 'summary']) {
      const value = holder[field]
      if (typeof value === 'string' && value.trim() !== '') return value
    }
  }
  if (typeof session.title === 'string') return session.title
  return ''
}

/** Workspace path out of a header/session, or ''. */
function workspaceOf(session) {
  if (!session || typeof session !== 'object') return ''
  for (const holder of [session, session.header]) {
    if (!holder || typeof holder !== 'object') continue
    for (const field of ['cwd', 'workspace', 'workingDirectory']) {
      const value = holder[field]
      if (typeof value === 'string' && value.trim() !== '') return value
    }
  }
  return ''
}

/** Session id out of a header/session, or ''. */
function idOf(session) {
  if (!session || typeof session !== 'object') return ''
  for (const holder of [session, session.header]) {
    if (!holder || typeof holder !== 'object') continue
    for (const field of ['id', 'sessionId']) {
      const value = holder[field]
      if (typeof value === 'string' && value !== '') return value
    }
  }
  return ''
}

/** Session ids named by `sessions`: strings, headers, or records with `header`. */
function sessionList(sessions) {
  if (Array.isArray(sessions)) return sessions
  if (!sessions || typeof sessions !== 'object') return []
  if (Array.isArray(sessions.sessions)) return sessions.sessions
  return []
}

/**
 * Pick the freshest session whose title matches and whose workspace matches.
 *
 * Pure: no I/O, no clock, no service. Several matches resolve to the newest by
 * `createdAt` (milliseconds, as in the DSH header), then by the `lastPromptAt`
 * list metadata when it is present, then by position in the list (DSH lists
 * sessions newest-first). No match is a plain null, never an error.
 *
 * @param {Array|{sessions?: Array}} sessions - candidate sessions or records
 * @param {string} title - wanted title, compared normalized
 * @param {{ workspace?: string | null }} [options] - required workspace; when
 *   empty the workspace is not checked at all
 * @returns {string | null} session id, or null when nothing matches
 */
export function findTargetSession(sessions, title, { workspace = null } = {}) {
  const wanted = normalizeTitle(title)
  if (wanted === '') return null
  const wantedWorkspace = normalizeWorkspace(workspace)
  const matches = []
  for (const entry of sessionList(sessions)) {
    const record = entry && typeof entry === 'object' && entry.header && typeof entry.header === 'object' ? entry : null
    const id = idOf(record || entry)
    if (id === '') continue
    if (normalizeTitle(titleTextOf(record || entry)) === '' && wanted !== '') continue
    if (!titleMatches(titleTextOf(record || entry), title)) continue
    if (wantedWorkspace !== '' && normalizeWorkspace(workspaceOf(record || entry)) !== wantedWorkspace) continue
    matches.push({ id, entry, record, index: matches.length })
  }
  if (matches.length === 0) return null
  if (matches.length === 1) return matches[0].id
  const stamp = (candidate, field) => {
    for (const holder of [candidate.record, candidate.entry, candidate.record && candidate.record.header]) {
      if (!holder || typeof holder !== 'object') continue
      const value = holder[field]
      if (typeof value === 'number' && Number.isFinite(value)) return value
      if (typeof value === 'string' && value !== '' && Number.isFinite(Date.parse(value))) return Date.parse(value)
    }
    return null
  }
  let best = matches[0]
  let bestCreated = stamp(best, 'createdAt')
  let bestPrompt = stamp(best, 'lastPromptAt')
  for (const candidate of matches.slice(1)) {
    const created = stamp(candidate, 'createdAt')
    const prompt = stamp(candidate, 'lastPromptAt')
    // Unknown timestamps never beat a known one; equal ones keep the earlier
    // entry, which is the newer session in the newest-first corpus.
    if (created !== null && (bestCreated === null || created > bestCreated)) {
      best = candidate
      bestCreated = created
      bestPrompt = prompt
      continue
    }
    if (created !== null && bestCreated !== null && created === bestCreated && prompt !== null && (bestPrompt === null || prompt > bestPrompt)) {
      best = candidate
      bestPrompt = prompt
    }
  }
  return best.id
}

/**
 * Cached resolver from "the session titled X" to a live session id.
 *
 * `lookup` is injected so the resolver stays testable without DSH:
 * `lookup({ title, workspace })` must return the candidate sessions (a list or
 * a `{ sessions }` record) or null. Every failure is contained: the resolver
 * only ever returns an id or null.
 *
 * @param {object} options
 * @param {(query: { title: string, workspace: string | null }) => any} options.lookup
 * @param {string} [options.title]
 * @param {string | null} [options.workspace]
 * @param {(id: string) => boolean} [options.isLive] - checks `agents.get(id)`
 * @param {(reason: string) => void} [options.warn] - diagnostics sink (stderr)
 */
export function createTargetResolver({ lookup, title, workspace = null, isLive = null, warn = null } = {}) {
  const wanted = collapse(title)
  let cached = null
  let searched = false
  let warnedMissing = false

  const report = (reason) => {
    if (typeof warn === 'function') {
      try {
        warn(reason)
      } catch {
        // Diagnostics are best-effort.
      }
    }
  }

  const search = async () => {
    if (typeof lookup !== 'function') return null
    try {
      const candidates = await lookup({ title: wanted, workspace: workspace || null })
      const id = findTargetSession(candidates, wanted, { workspace })
      if (id === null && !warnedMissing) {
        warnedMissing = true
        report(
          `сессия «${wanted}» не найдена в рабочей области ${workspace || '(любой)'} — доклады пойдут в корневую сессию`,
        )
      }
      return id
    } catch (error) {
      report(`поиск сессии «${wanted}» не удался (${error && error.message ? error.message : String(error)})`)
      return null
    }
  }

  const live = (id) => {
    if (typeof isLive !== 'function') return true
    try {
      return isLive(id) === true
    } catch {
      return false
    }
  }

  return {
    /** Wanted title (normalized), for diagnostics and tests. */
    title: wanted,
    /** Workspace the search is limited to, or null. */
    workspace: workspace || null,
    /** Cached id without any lookup. */
    get cached() {
      return cached
    },
    /** Forget the cached id (tests, hot reloads, a dead agent). */
    reset() {
      cached = null
      searched = false
    },
    /**
     * Live target id: cached, else one search; a cached id whose agent is gone
     * is dropped and searched for exactly once more. Null means "no target".
     */
    async resolve() {
      if (cached !== null && live(cached)) return cached
      if (cached !== null) {
        // The agent of the cached session is gone (closed, archived, restarted):
        // re-search once, then give up and let the caller fall back.
        cached = null
        searched = false
        report(`агент сессии «${wanted}» недоступен — ищу сессию заново`)
      }
      if (searched) return null
      searched = true
      cached = await search()
      if (cached !== null && !live(cached)) cached = null
      return cached
    },
  }
}
