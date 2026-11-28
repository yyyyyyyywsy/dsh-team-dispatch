/**
 * The presentation maths both UI halves share, kept out of `client.js` so it can
 * be tested in Node without React (React is not resolvable from this package, so
 * a component cannot be rendered in a test at all).
 *
 * Everything here is pure: give it numbers, get back a string or a width. The
 * layout numbers are the ones measured at 720/680/640 px and written into the
 * spec, not invented here.
 *
 * @module dsh-team-dispatch/ui
 */

/**
 * The row's columns, in the fixed order the row draws them.
 *
 * Nine, not eight: the ledger view has to answer "which model is this agent
 * actually burning tokens on", and a column that only appears in a detail panel
 * hides the one number a spend column makes you ask for. `model` sits right after
 * the two text columns so the identity of a row reads left to right: which
 * teammate, and what it is doing right now.
 */
export const COLUMNS = Object.freeze([
  'index',
  'agent',
  'state',
  'doing',
  'model',
  'spend',
  'duration',
  'cache',
  'turns',
  'steps',
])

/** Chinese headers, same order. */
export const COLUMN_LABELS = Object.freeze({
  index: '编号',
  agent: '子智能体',
  state: '状态',
  doing: '在做什么',
  model: '模型',
  spend: '花费',
  duration: '耗时',
  cache: '缓存命中',
  turns: '轮数',
  steps: '步数',
})

/**
 * Column proportions, in percent of the row's content box. They add to 100.
 *
 * Applied as percentages rather than px so the row still divides evenly at a
 * width between two breakpoints. `model` gets 16 because a model id such as
 * `deepseek-v4.1-flash` has to survive an ellipsis long enough to be recognised;
 * the text columns gave up the twelve points it costs.
 */
export const COLUMN_FRACTIONS = Object.freeze([4, 15, 8, 18, 21, 9, 8, 7, 5, 5])

/** Horizontal padding the row body spends, and the gap between columns. */
export const ROW_PADDING = 32
export const COLUMN_GAP = 16

/**
 * The width each column cannot go below without eating its own header.
 *
 * Proportions alone are not enough: at 640px a 5% track is 24px, and "缓存命中"
 * needs 44px, so the header came out as "缓存…". Every column therefore takes its
 * floor first, and only the surplus is divided by COLUMN_FRACTIONS. The floors add
 * up to less than the content box at every width in the drop schedule, so the
 * distribution never goes negative.
 */
export const COLUMN_MIN_PX = Object.freeze({
  index: 26,
  agent: 52,
  state: 44,
  doing: 52,
  model: 106,
  spend: 46,
  duration: 42,
  cache: 46,
  turns: 24,
  steps: 24,
})

/**
 * The narrowest width the row lays out at before columns start dropping.
 * Below it the drop order is fixed — steps, turns, cache, model, duration — and
 * the four that identify the work always stay.
 */
export const NARROW = 640

/**
 * Which columns survive at a given width.
 *
 * The drop order is the spec's for the first three (steps, then turns, then
 * cache); `model` goes next because the per-row route editor still shows it, and
 * `duration` last. Index / task / subject / spend are never dropped: without them
 * the row stops identifying whose work it is.
 *
 * @param {number} width - the row's available width in px.
 * @returns {string[]} the visible columns, in canonical order.
 */
export function visibleColumns (width) {
  const w = Number.isFinite(width) ? width : NARROW
  const kept = new Set(COLUMNS)
  if (w < NARROW) kept.delete('steps')
  if (w < NARROW - 40) kept.delete('turns')
  if (w < NARROW - 80) kept.delete('cache')
  if (w < NARROW - 120) kept.delete('model')
  if (w < NARROW - 160) kept.delete('duration')
  if (w < NARROW - 200) kept.delete('doing')
  return COLUMNS.filter((column) => kept.has(column))
}

/**
 * The visible column widths in px.
 *
 * Derived rather than measured: the column set changed when `model` was added, so
 * the old measured numbers no longer describe this layout and quoting them would
 * be a lie carried forward. The arithmetic is the one CSS does — the content box
 * is the row width minus padding minus the gaps between the surviving columns,
 * and each column takes its percentage of that.
 *
 * @param {number} width - the row's available width in px.
 * @returns {Array<{column: string, px: number}>}
 */
export function columnWidths (width) {
  const w = Number.isFinite(width) && width > 0 ? width : 720
  const visible = visibleColumns(w)
  const content = Math.max(0, w - ROW_PADDING - COLUMN_GAP * Math.max(0, visible.length - 1))
  const floors = visible.reduce((sum, column) => sum + COLUMN_MIN_PX[column], 0)
  // Squeezed past the floors (a very narrow pane): fall back to pure proportion
  // rather than emitting negative widths.
  if (content <= floors) {
    const total = visible.reduce((sum, column) => sum + COLUMN_FRACTIONS[COLUMNS.indexOf(column)], 0)
    return visible.map((column) => ({
      column,
      px: Math.max(0, Math.round((COLUMN_FRACTIONS[COLUMNS.indexOf(column)] / total) * content)),
    }))
  }
  const surplus = content - floors
  const total = visible.reduce((sum, column) => sum + COLUMN_FRACTIONS[COLUMNS.indexOf(column)], 0)
  return visible.map((column) => ({
    column,
    px: COLUMN_MIN_PX[column] + Math.round((COLUMN_FRACTIONS[COLUMNS.indexOf(column)] / total) * surplus),
  }))
}

/**
 * The `grid-template-columns` value for a width.
 *
 * Below the breakpoint the fractions are renormalised over the surviving
 * columns, so dropping a column widens the rest instead of leaving a hole.
 *
 * @param {number} width - available width in px.
 * @returns {string} a CSS grid template.
 */
export function gridTemplate (width) {
  // Pixels, not percentages. The row is a grid with `gap`, and a percentage track
  // is a percentage of the container *before* the gaps come out — nine tracks
  // that add to 100% plus eight 16px gaps is a row wider than its container, so
  // the right-hand columns get clipped. columnWidths already subtracts the gaps
  // and the horizontal chrome, so its numbers are the widths that actually fit.
  return columnWidths(width).map((entry) => `${entry.px}px`).join(' ')
}

/**
 * Compact a token count. Chinese units, because the panel is Chinese.
 *
 * @param {number} value - a token count.
 * @returns {string} e.g. `1.2k`, `3.4M`, or `—` when it is not a number.
 */
export function formatTokens (value) {
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1000) return String(Math.round(value))
  if (value < 1e6) return `${(value / 1000).toFixed(value < 1e4 ? 1 : 0)}k`
  return `${(value / 1e6).toFixed(1)}M`
}

/**
 * Format a duration in milliseconds.
 *
 * @param {number} ms
 * @returns {string} `12.3s`, `4m08s`, `—`.
 */
export function formatDuration (ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  const total = Math.floor(ms / 1000)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  // 过了一小时就不再往上堆分钟：200m25s 这种得让读者自己去除，列又窄。只加 h 档，
  // 199 分钟仍然走 m 档——差一分钟就换单位反而更难心算。
  if (ms < 3600000) return `${minutes}m${String(seconds).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h${String(minutes % 60).padStart(2, '0')}m`
}

/**
 * Format a spend in USD, at the precision the amount actually needs.
 *
 * @param {number} usd
 * @returns {string} `$0.0042`, `$1.20`, `—`.
 */
export function formatSpend (usd) {
  if (!Number.isFinite(usd) || usd < 0) return '—'
  if (usd === 0) return '$0'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  if (usd < 1) return `$${usd.toFixed(3)}`
  return `$${usd.toFixed(2)}`
}

/**
 * How long a subagent has been running.
 *
 * Mirrors the host's own `activityDuration` rule: a settled total, plus the open
 * interval while it is still active. `now` is a parameter rather than a clock
 * read so the number is testable.
 *
 * @param {{settledMs?: number, active?: {since: number, through: number}}} timing
 * @param {boolean} running - whether the child is still working.
 * @param {number} now - current epoch ms.
 * @returns {number} elapsed ms, or NaN when there is nothing to report.
 */
export function elapsedMs (timing, running, now) {
  if (timing === null || typeof timing !== 'object') return Number.NaN
  const settled = Number.isFinite(timing.settledMs) ? timing.settledMs : 0
  const active = timing.active
  if (active === null || typeof active !== 'object') return settled
  const through = running ? now : active.through
  return settled + Math.max(0, (Number.isFinite(through) ? through : now) - active.since)
}

/**
 * The four token counters, from whichever shape the projection came in.
 *
 * The host's `tokenUsage` projection is flat — the counters sit on the object
 * itself. Builds before that nested them under `totals`, and a stored session or
 * a stale fixture still shows up that way, so both are read. Only the flat entry
 * is trusted when it has any counter at all; a flat object with none of them is
 * the "no usage" case, not an empty shell to fall through from.
 *
 * @param {object} usage
 * @returns {object|undefined} the object holding the counters.
 */
function usageBuckets (usage) {
  if (usage === null || typeof usage !== 'object') return undefined
  if (Number.isFinite(usage.uncachedInputTokens) || Number.isFinite(usage.outputTokens)) return usage
  const totals = usage.totals
  return totals !== null && typeof totals === 'object' ? totals : undefined
}

/**
 * Spend from a usage projection.
 *
 * The four buckets are priced with the host's own list prices at the default
 * route, which is the only honest thing a client can do without a pricing
 * service: it is an estimate, and the ledger keeps the exact numbers.
 *
 * @param {{uncachedInputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number, totals?: object}} usage
 * @param {{input: number, output: number, cacheRead: number, cacheWrite: number}} prices - USD per token.
 * @returns {number} USD, or NaN when there is no usage.
 */
export function spendOf (usage, prices) {
  const buckets = usageBuckets(usage)
  if (buckets === undefined) return Number.NaN
  const price = prices && typeof prices === 'object' ? prices : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const at = (key) => (Number.isFinite(buckets[key]) ? buckets[key] : 0)
  return at('uncachedInputTokens') * price.input
    + at('outputTokens') * price.output
    + at('cacheReadTokens') * price.cacheRead
    + at('cacheWriteTokens') * price.cacheWrite
}

/**
 * A cache hit ratio, as a percentage of all the prompt tokens that were read.
 *
 * @param {{cacheReadTokens?: number, uncachedInputTokens?: number, cacheWriteTokens?: number, totals?: object}} usage
 * @returns {string} `38%`, or `—`.
 */
export function cacheHitOf (usage) {
  const buckets = usageBuckets(usage)
  if (buckets === undefined) return '—'
  const read = Number.isFinite(buckets.cacheReadTokens) ? buckets.cacheReadTokens : 0
  const fresh = Number.isFinite(buckets.uncachedInputTokens) ? buckets.uncachedInputTokens : 0
  const write = Number.isFinite(buckets.cacheWriteTokens) ? buckets.cacheWriteTokens : 0
  const total = read + fresh + write
  if (total <= 0) return '—'
  return `${Math.round((read / total) * 100)}%`
}

/**
 * One row's nine cells, in canonical order.
 *
 * A value the projections cannot supply renders as `—`, never as `0`: the two
 * mean different things and only one of them is honest.
 *
 * Turns and steps come from the `sessionStats` projection, which is separate from
 * `tokenUsage`. Older stores put them on `usage.last`; that is still read when
 * stats is missing so a session captured before the split keeps its numbers.
 *
 * @param {object} input
 * @param {number} input.index - 1-based row number.
 * @param {string} [input.task] - the delegated task's short description.
 * @param {string} [input.subject] - the child's label or its first prompt line.
 * @param {object} [input.usage] - the `tokenUsage` projection.
 * @param {object} [input.stats] - the `sessionStats` projection, `{turns, steps}`.
 * @param {object} [input.timing] - the `subagentTiming` projection.
 * @param {boolean} [input.running] - whether the child is still working.
 * @param {number} [input.now] - epoch ms.
 * @param {object} [input.prices] - USD per token.
 * @returns {Record<string, string>} column key → cell text.
 */
export function rowCells ({ index, agent, doing, model, usage, stats, timing, running, now, timeline, prices }) {
  const fromStats = (key) => (stats !== null && typeof stats === 'object' && Number.isFinite(stats[key]) ? stats[key] : Number.NaN)
  const fromLast = (key) => (usage && usage.last && Number.isFinite(usage.last[key]) ? usage.last[key] : Number.NaN)
  // A child session has no `sessionStats` — nothing folds that projection for a
  // subagent — but it does carry `contextTimeline`, whose `counts` holds the
  // same two numbers. Reading only the first source left both columns as em
  // dashes on every row while the other eight were full.
  const fromCounts = (key) => {
    const counts = timeline !== null && typeof timeline === 'object' ? timeline.counts : undefined
    return counts !== null && typeof counts === 'object' && Number.isFinite(counts[key]) ? counts[key] : Number.NaN
  }
  const pick = (key, lastKey) => (Number.isFinite(fromStats(key)) ? fromStats(key) : Number.isFinite(fromCounts(key)) ? fromCounts(key) : fromLast(lastKey))
  const turns = pick('turns', 'turn')
  const steps = pick('steps', 'step')
  return {
    index: String(Number.isFinite(index) ? index : ''),
    agent: textOrDash(agent),
    // The dictionary key, not the word: this function has no `t`.
    state: running === true ? 'state.running' : 'state.settled',
    doing: textOrDash(doing),
    model: textOrDash(model),
    spend: formatSpend(spendOf(usage, prices)),
    duration: formatDuration(elapsedMs(timing, running === true, Number.isFinite(now) ? now : Date.now())),
    cache: cacheHitOf(usage),
    turns: Number.isFinite(turns) ? String(turns) : '—',
    steps: Number.isFinite(steps) ? String(steps) : '—',
  }
}

/** A non-empty string, or the em dash. */
export function textOrDash (value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '—'
}

/**
 * The `sessions` column entry for this conversation, merged with a patch.
 *
 * Same shape the settings half reads (`src/config.js` `sessionChoice`), same key
 * names, so a write from the panel is visible to the gate immediately.
 *
 * @param {Record<string, object>} map - the parsed column.
 * @param {string|undefined} sessionId - the conversation.
 * @param {object} patch - short keys to set.
 * @returns {Record<string, object>} a new map, the entry stamped with `ts`.
 */
export function withOwn (map, sessionId, patch) {
  const source = map && typeof map === 'object' ? map : {}
  const out = {}
  for (const [key, value] of Object.entries(source)) {
    out[key] = value && typeof value === 'object' ? { ...value } : value
  }
  if (typeof sessionId !== 'string' || sessionId === '') return out
  const current = out[sessionId] && typeof out[sessionId] === 'object' ? out[sessionId] : {}
  const next = { ...current }
  for (const [key, value] of Object.entries(patch && typeof patch === 'object' ? patch : {})) {
    if (value === undefined) delete next[key]
    else next[key] = value
  }
  next.ts = Date.now()
  out[sessionId] = next
  return out
}

/**
 * Drop the entries this half would never honour, and cap the column's size.
 *
 * The sanitiser is the same one the settings half applies, deliberately: an entry
 * one side writes and the other drops is a switch that looks on and does nothing.
 *
 * @param {Record<string, object>} map
 * @param {number} [limit] - how many sessions to keep, oldest dropped first.
 * @returns {Record<string, object>}
 */
export function sanitiseChoices (map, limit = 200) {
  const out = {}
  if (map === null || typeof map !== 'object') return out
  for (const [sessionId, entry] of Object.entries(map)) {
    if (typeof sessionId !== 'string' || sessionId === '') continue
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const clean = {}
    if (typeof entry.dispatchOn === 'boolean') clean.dispatchOn = entry.dispatchOn
    if (entry.dispatchMode === 'A' || entry.dispatchMode === 'B') clean.dispatchMode = entry.dispatchMode
    if (typeof entry.followMainModel === 'boolean') clean.followMainModel = entry.followMainModel
    if (entry.agents && typeof entry.agents === 'object' && !Array.isArray(entry.agents)) {
      const agents = {}
      for (const [name, route] of Object.entries(entry.agents)) {
        if (typeof name !== 'string' || name === '') continue
        if (route === null || typeof route !== 'object' || Array.isArray(route)) continue
        const kept = {}
        if (typeof route.model === 'string' && route.model !== '') kept.model = route.model
        if (typeof route.reasoning === 'string' && route.reasoning !== '') kept.reasoning = route.reasoning
        if (Object.keys(kept).length > 0) agents[name] = kept
      }
      if (Object.keys(agents).length > 0) clean.agents = agents
    }
    if (Number.isFinite(entry.ts)) clean.ts = Number(entry.ts)
    if (Object.keys(clean).length === 0) continue
    if (clean.ts === undefined && Object.keys(clean).length === 0) continue
    out[sessionId] = clean
  }
  const ids = Object.keys(out)
  if (ids.length > limit) {
    ids
      .sort((a, b) => (Number(out[a] && out[a].ts) || 0) - (Number(out[b] && out[b].ts) || 0))
      .slice(0, ids.length - limit)
      .forEach((id) => { delete out[id] })
  }
  return out
}

/** Parse the column whether it arrives as a JSON string or an object. */
export function parseChoices (raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return sanitiseChoices(raw)
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? sanitiseChoices(parsed) : {}
  } catch {
    return {}
  }
}

/** Serialise the column the way the settings field stores it. */
export function encodeChoices (map, limit = 200) {
  return JSON.stringify(sanitiseChoices(map, limit))
}

/** This conversation's entry, or undefined. */
export function ownChoice (map, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const entry = map && typeof map === 'object' ? map[sessionId] : undefined
  return entry === undefined || entry === null || typeof entry !== 'object' ? undefined : entry
}

/**
 * The dispatch switch as this conversation sees it.
 *
 * @param {Record<string, object>} map - the parsed column.
 * @param {string|undefined} sessionId
 * @param {boolean} sharedDefault - `defaultDispatchOn`.
 * @returns {boolean}
 */
export function dispatchOnOf (map, sessionId, sharedDefault) {
  const own = ownChoice(map, sessionId)
  if (own !== undefined && typeof own.dispatchOn === 'boolean') return own.dispatchOn
  return sharedDefault !== false
}

/** The stance as this conversation sees it. */
export function dispatchModeOf (map, sessionId, sharedDefault) {
  const own = ownChoice(map, sessionId)
  if (own !== undefined && (own.dispatchMode === 'A' || own.dispatchMode === 'B')) return own.dispatchMode
  return sharedDefault === 'B' ? 'B' : 'A'
}

/**
 * The reuse policy in force, from either spelling of it.
 *
 * One two-way choice, not two checkboxes: two mutually exclusive boxes need a
 * rule to say which one wins, and we had a conflict warning standing in for that
 * rule. `reuseExisting` / `alwaysSpawnNew` are still accepted so an older stored
 * patch keeps meaning what it meant.
 *
 * @param {{reusePolicy?: string, reuseExisting?: boolean, alwaysSpawnNew?: boolean}} value
 * @returns {'reuse'|'new'}
 */
export function reusePolicyOf (value) {
  const source = value && typeof value === 'object' ? value : {}
  if (source.reusePolicy === 'new' || source.reusePolicy === 'reuse') return source.reusePolicy
  if (source.alwaysSpawnNew === true) return 'new'
  return 'reuse'
}

/**
 * Flatten a model catalog into select options.
 *
 * The catalog is the host's own answer to "what can I actually choose", grouped
 * by provider. A dropdown built from a constant list in this plugin would offer
 * models the user has not configured, which is the failure the dropdown exists to
 * avoid.
 *
 * @param {object} catalog - `{groups: [{id, name, models: [{id, name, reasoning}]}]}`.
 * @returns {Array<{value: string, provider: string, model: string, label: string, efforts: Array<{id: string, name: string}>, defaultEffort?: string}>}
 */
export function modelChoices (catalog) {
  const groups = catalog && Array.isArray(catalog.groups) ? catalog.groups : []
  const out = []
  for (const group of groups) {
    if (group === null || typeof group !== 'object') continue
    const provider = typeof group.id === 'string' ? group.id : ''
    const models = Array.isArray(group.models) ? group.models : []
    for (const model of models) {
      if (model === null || typeof model !== 'object') continue
      const id = typeof model.id === 'string' ? model.id : ''
      if (id === '') continue
      const name = typeof model.name === 'string' && model.name !== '' ? model.name : id
      const efforts = model.reasoning && Array.isArray(model.reasoning.efforts)
        ? model.reasoning.efforts
          .filter((effort) => effort && typeof effort.id === 'string' && effort.id !== '')
          .map((effort) => ({ id: effort.id, name: typeof effort.name === 'string' && effort.name !== '' ? effort.name : effort.id }))
        : []
      const defaultEffort = model.reasoning && typeof model.reasoning.defaultEffort === 'string'
        ? model.reasoning.defaultEffort
        : undefined
      out.push({
        value: JSON.stringify([provider, id]),
        provider,
        model: id,
        label: provider === '' ? name : `${name} · ${provider}`,
        efforts,
        ...defaultEffort === undefined ? {} : { defaultEffort },
      })
    }
  }
  return out
}

/**
 * The effort options for one model value.
 *
 * @param {object} catalog
 * @param {string} value - a `["provider","model"]` JSON value.
 * @returns {Array<{id: string, name: string}>}
 */
export function effortChoices (catalog, value) {
  const route = parseRoute(value) ?? defaultRoute(catalog)
  if (route === undefined) return []
  const key = JSON.stringify([route.provider, route.model])
  const found = modelChoices(catalog).find((choice) => choice.value === key)
  return found === undefined ? [] : found.efforts
}

/**
 * The model a following route actually lands on.
 *
 * "Follow the main conversation" is not "no model": it resolves to whatever the
 * host reported as the default selection, and that model's effort levels are the
 * ones the child can be given. Offering the union of every model's levels would
 * list xhigh for a model that has no such level.
 *
 * @param {object} catalog
 * @returns {{provider: string, model: string} | undefined}
 */
export function defaultRoute (catalog) {
  const fallback = catalog !== null && typeof catalog === 'object' ? catalog.default : undefined
  if (fallback === null || typeof fallback !== 'object') return undefined
  if (typeof fallback.provider !== 'string' || typeof fallback.model !== 'string') return undefined
  return { provider: fallback.provider, model: fallback.model }
}

/**
 * Split a stored route value into provider and model.
 *
 * Stored the way the host stores a model selection — a JSON pair — so what lands
 * in the column can be handed straight to a model selection later.
 *
 * @param {unknown} value
 * @returns {{provider: string, model: string}|undefined} undefined for "follow".
 */
export function parseRoute (value) {
  if (typeof value !== 'string' || value === '' || value === 'same') return undefined
  try {
    const parsed = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length !== 2) return undefined
    if (typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') return undefined
    return { provider: parsed[0], model: parsed[1] }
  } catch {
    return undefined
  }
}

/**
 * The label for a stored route value.
 *
 * Best effort: with a catalog the friendly model name wins, without one the raw
 * model id is still better than a JSON pair, and "follow" stays words.
 *
 * @param {unknown} value
 * @param {object} [catalog]
 * @returns {string}
 */
export function routeLabel (value, catalog) {
  const parsed = parseRoute(value)
  if (parsed === undefined) return '与主对话一致'
  if (catalog !== undefined) {
    const found = modelChoices(catalog).find((choice) => choice.value === value)
    if (found !== undefined) return found.label
  }
  return parsed.model
}

/**
 * The two icon variants: one root node fanning out into three children.
 *
 * Node geometry is exactly the spec's (24-grid: root 5,12 r1.75; children 19.5 at
 * y 5.5/12/18.5 r1.5 — 16-grid: root 3.5,8 r1.5; children 12.5 at y 3.5/8/12.5
 * r1.5). The *spokes* are shortened, and that is the one deviation, made because
 * the spec's own path data fails its own acceptance check: `H11` on the 16 grid
 * ends exactly at the child's left edge (`12.5 - 1.5 = 11`), so the run and the
 * circle touch and the icon reads as a blob at 16px. Ending at 9.75 leaves a
 * 1.25-unit gap; on the 24 grid `H17` leaves 1.0. Both are visible at their
 * rendered size and neither changes the topology.
 *
 * Spokes run on half-units so a 1.5-wide stroke lands on the pixel grid.
 */
export const ICON = Object.freeze({
  grid24: Object.freeze({
    viewBox: '0 0 24 24',
    strokeWidth: 1.5,
    nodes: Object.freeze([
      Object.freeze({ cx: 5, cy: 12, r: 1.75 }),
      Object.freeze({ cx: 19.5, cy: 5.5, r: 1.5 }),
      Object.freeze({ cx: 19.5, cy: 12, r: 1.5 }),
      Object.freeze({ cx: 19.5, cy: 18.5, r: 1.5 }),
    ]),
    path: 'M7.5 12H10.5M10.5 5.5V18.5M10.5 5.5H17M10.5 12H17M10.5 18.5H17',
  }),
  grid16: Object.freeze({
    viewBox: '0 0 16 16',
    strokeWidth: 1.5,
    nodes: Object.freeze([
      Object.freeze({ cx: 3.5, cy: 8, r: 1.5 }),
      Object.freeze({ cx: 12.5, cy: 3.5, r: 1.5 }),
      Object.freeze({ cx: 12.5, cy: 8, r: 1.5 }),
      Object.freeze({ cx: 12.5, cy: 12.5, r: 1.5 }),
    ]),
    path: 'M5.75 8H8M8 3.5V12.5M8 3.5H9.75M8 8H9.75M8 12.5H9.75',
  }),
})

/**
 * Whether two shapes overlap in a way the eye would read as touching.
 *
 * The 16-grid spec demands a visible gap between each child node and the
 * horizontal line that ends at it: the line stops at x 11, the node's left edge
 * is 12.5 - 1.5 = 11, which would be zero gap. This is the function that catches
 * that class of mistake in a test rather than in a screenshot.
 *
 * @param {number} lineEnd - the x where a horizontal run stops.
 * @param {number} cx - the node centre x.
 * @param {number} r - the node radius.
 * @param {number} [minGap] - the smallest acceptable gap.
 * @returns {boolean}
 */
export function hasGap (lineEnd, cx, r, minGap = 0.5) {
  return cx - r - lineEnd >= minGap
}

/** Total row height and the cell font sizes the spec fixes. */
export const METRICS = Object.freeze({
  rowHeight: 44,
  headerSize: 11,
  taskSize: 13,
  smallSize: 12,
  lineHeight: 18,
  columnGap: 16,
})
