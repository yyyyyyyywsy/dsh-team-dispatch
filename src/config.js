/**
 * The plugin config: defaults, volatile unwrapping, and the per-session layer.
 *
 * Three things live here because they are the same fact seen from three sides:
 *
 * 1. `DEFAULTS` — what a field is worth when nobody set it.
 * 2. `resolveConfig(raw, overrides)` — the effective value for one request.
 * 3. `sessionChoice(raw, sessionId)` — the `sessions` column that makes a switch
 *    per conversation instead of global.
 *
 * Why re-resolve instead of freezing at load: the settings page patches fields
 * into the running fiber, so a snapshot taken at mount is how a switch silently
 * does nothing until the next restart. `dsh-fast-mode/index.js` re-resolves per
 * request for the same reason.
 *
 * Why the volatile unwrap: the host hands a volatile field over as a frozen
 * `{ get() }` reference (`createVolatile` in `@deepseek-ai/cosmokit`), not the
 * value. Reading it directly yields an object, and every `typeof x === 'string'`
 * check downstream then falls back to its default — which looks like "the
 * setting is ignored".
 *
 * @module dsh-team-dispatch/config
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_ROSTER = join(homedir(), '.dsh', 'agent-roster.md')
export const DEFAULT_METRICS = join(homedir(), '.dsh', 'team-dispatch-metrics.jsonl')
export const DEFAULT_BACKUP = join(homedir(), '.dsh', 'agent-roster-backups')
export const DEFAULT_REQUIREMENTS = join(homedir(), '.dsh', 'team-requirements')

/** The two dispatch stances the tab's segmented control offers. */
export const DISPATCH_MODES = Object.freeze(['A', 'B'])

/**
 * How strictly the gates behave.
 *
 * There is no `off`: the plugin's own on/off switch already means that, and it
 * lives on the plugin list. A second "off" inside the form reads as a separate
 * feature and then disagrees with the master switch. A stored `off` from the
 * earlier build is migrated to `enabled: false` in `resolveConfig`.
 */
export const MODES = Object.freeze(['enforce', 'warn'])

/** A model value that means "whatever the main conversation is running". */
export const MODEL_FOLLOW = 'same'

/**
 * How a new piece of work picks its executor.
 *
 * Two mutually exclusive switches cannot both be unchecked, and that third state
 * (neither) is exactly what "decide when the task arrives" means. A radio group
 * says that in one control; two checkboxes said it in a conflict warning.
 *
 * No third option for "try an existing subagent first": that was the same intent
 * as `reuse`, spelled once as a long-term policy and once as a per-conversation
 * override. Two controls for one decision is what got it removed.
 */
export const REUSE_POLICIES = Object.freeze(['reuse', 'new'])

/** Where the purge reminder fires relative to the completing turn. */
export const PURGE_TIMINGS = Object.freeze(['next-turn', 'immediate', 'off'])

/** 需求清单自动清理的时机。跟任务板那套分开，默认不清理。 */
export const REQUIREMENT_PURGE_TIMINGS = Object.freeze(['off', 'next-turn', 'immediate'])

export const DEFAULTS = Object.freeze({
  // Group 1 — dispatch policy.
  enabled: true,
  mode: 'enforce',
  defaultDispatchOn: true,
  dispatchMode: 'A',
  reusePolicy: 'reuse',
  // Storage column for the per-session layer; maintained by the UI halves.
  sessions: '',
  // Group 2 — subagent runtime.
  subagentModel: MODEL_FOLLOW,
  subagentReasoning: MODEL_FOLLOW,
  // 主对话换模型之后，新派的子代理要不要跟着换。开=完全跟随；关=钉在
  // subagentModel 上，主对话怎么换都不动。默认开，因为「不写任何模型要求」
  // 本来就是宿主默认行为，关掉才是那个需要主动选择的例外。
  followMainModel: true,
  subagentGoalMode: false,
  meaningfulSubject: true,
  maxBlockedPerTurn: 3,
  litterNudges: true,
  redispatchNudge: true,
  // 子代理中断后是救回来还是自己接。开=先 send_message 叫它继续；关=主对话接手。
  resumeInterrupted: true,
  // 救几次才算够。1 = 发一条消息没动静就接手，3 = 多给两次机会。默认 2。
  rescueAttempts: 2,
  // 收尾闸门：需求清单还有 open 项，就不许这一轮结束。
  // 子代理还在跑不算理由——结束这一轮就是等它的正确姿势（req-135）。
  // 跟上面几个不同，它拦的不是工具调用而是 turn 的结束，所以单独一个开关。
  deliverGate: true,
  // 轮询闸门：子代理在跑的时候，不许再拿 wait_agent / list_agents 去看它完了没有。
  // 这是真的烧钱：每查一次一整轮请求，每次超时再来一次，而答案本来就会自己送进来。
  pollGuard: true,
  // Group 3 — files and ledger.
  rosterPath: DEFAULT_ROSTER,
  metricsPath: DEFAULT_METRICS,
  rosterBackupDir: DEFAULT_BACKUP,
  // Group 5 — 用户要求清单。任务板记派出去的活，这里记用户从头到尾说过的话。
  requirementTracking: true,
  requirementGate: true,
  requirementNudge: true,
  autoPurgeRequirements: false,
  requirementPurgeTiming: 'off',
  showCompletedRequirements: false,
  requirementDir: DEFAULT_REQUIREMENTS,
  // Group 4 — completed-task cleanup.
  autoPurgeCompleted: true,
  purgeTiming: 'next-turn',
  purgeNudgeLimit: 2,
  showCompletedInPanel: false,
  // 子代理表默认只列在跑的，要翻全部就在那块标题上打开。
  showIdleSubagents: false,
  purgeArchive: true,
  // 派发前先回读任务。默认关：打开之后每次派发前要多调一次 team_task_get，
  // 有人就是不想多这一步。关掉等于不检查，直接派。
  preflightCheck: false,
  // 团队规模上限：本会话最多派多少个代理，0 = 不设限。默认 12。
  // 一个方向一个代理，同类活归给同一个，十二个方向够覆盖绝大多数工程；
  // 再多就是在为每件小事新开一个，等于把并行摊成流水线。这个数被三处读：
  // 派发闸门（超了就拒）、注入文本（每轮念一遍当前值）、右键面板（改它）。
  teamCap: 12,
})

/**
 * The fields a form or a panel is allowed to show.
 *
 * `sessions` is absent on purpose: it is a storage column the UI halves maintain,
 * not something anyone edits by hand. `reusePolicy` replaces the `reuseExisting`
 * / `alwaysSpawnNew` pair the earlier build exposed as two checkboxes.
 *
 * `enabled` is absent too: it is the plugin's own on/off, which belongs on the
 * plugin list where every other plugin's switch lives. Two doors onto the same
 * switch is how a user turns it off in one place and wonders why the other still
 * shows it on.
 */
export const FORM_FIELDS = Object.freeze([
  'mode',
  'defaultDispatchOn',
  'dispatchMode',
  'teamCap',
  'reusePolicy',
  'preflightCheck',
  'followMainModel',
  'subagentModel',
  'subagentReasoning',
  'subagentGoalMode',
  'meaningfulSubject',
  'maxBlockedPerTurn',
  'litterNudges',
  'redispatchNudge',
  'resumeInterrupted',
  'rescueAttempts',
  'deliverGate',
  'pollGuard',
  'rosterPath',
  'metricsPath',
  'rosterBackupDir',
  'autoPurgeCompleted',
  'purgeTiming',
  'purgeNudgeLimit',
  'purgeArchive',
  'requirementTracking',
  'requirementGate',
  'requirementNudge',
  'autoPurgeRequirements',
  'requirementPurgeTiming',
  'requirementDir',
])

/**
 * Unwrap a volatile reference, if that is what this is.
 *
 * Deliberately structural: `isVolatile` from cosmokit keys off a private symbol
 * the plugin cannot import, and the observable contract is the same — an object
 * with a `get` function and nothing else worth reading.
 *
 * @param {unknown} value - a config value, possibly volatile.
 * @returns {unknown} the plain value.
 */
export function plainConfigValue (value) {
  if (value === null || typeof value !== 'object') return value
  if (typeof value.get !== 'function') return value
  try {
    return value.get()
  } catch {
    return undefined
  }
}

/**
 * Flatten every field of a raw config row.
 *
 * @param {unknown} raw - the row's config.
 * @returns {object} a plain object.
 */
export function plainConfig (raw) {
  const unwrapped = plainConfigValue(raw)
  if (unwrapped === null || typeof unwrapped !== 'object') return {}
  const out = {}
  for (const [key, value] of Object.entries(unwrapped)) out[key] = plainConfigValue(value)
  return out
}

/**
 * Parse the `sessions` column.
 *
 * Accepts either the JSON string the UI writes or an already-parsed object,
 * because a hand-edited patch may hold either. A column that cannot be parsed is
 * treated as empty: one broken character must not disable the whole plugin.
 *
 * @param {unknown} raw - the column value itself, not the config row.
 * @returns {Record<string, object>} session id → short-key overrides.
 */
export function parseSessions (raw) {
  const value = plainConfigValue(raw)
  if (value === null || value === undefined || value === '') return {}
  if (typeof value === 'object' && !Array.isArray(value)) return isRecordMap(value) ? value : {}
  if (typeof value !== 'string') return {}
  try {
    const parsed = JSON.parse(value)
    return isRecordMap(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function isRecordMap (value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  for (const entry of Object.values(value)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false
  }
  return true
}

/**
 * The entry for one conversation, or undefined.
 *
 * Takes the config *row* and reads its `sessions` column, because that is what
 * every caller has. `parseSessions` takes the column itself.
 */
export function sessionChoice (raw, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const entry = parseSessions(plainConfig(raw).sessions)[sessionId]
  return entry === undefined ? undefined : entry
}

/**
 * Whether dispatch is on for this conversation.
 *
 * The conversation's own entry wins over the shared default, field by field: an
 * entry that pins only `dispatchOn` still inherits `dispatchMode`, which is what
 * lets one switch be per-session without duplicating every other field.
 *
 * @param {unknown} raw - the row's config.
 * @param {string|undefined} sessionId - the conversation.
 * @returns {boolean}
 */
export function dispatchOn (raw, sessionId) {
  const own = sessionChoice(raw, sessionId)
  if (own !== undefined && typeof own.dispatchOn === 'boolean') return own.dispatchOn
  const base = plainConfig(raw).defaultDispatchOn
  return base !== false
}

/**
 * The dispatch stance (A or B) for this conversation.
 *
 * @param {unknown} raw - the row's config.
 * @param {string|undefined} sessionId - the conversation.
 * @returns {'A'|'B'}
 */
export function dispatchModeFor (raw, sessionId) {
  const own = sessionChoice(raw, sessionId)
  if (own !== undefined && DISPATCH_MODES.includes(own.dispatchMode)) return own.dispatchMode
  const base = plainConfig(raw).dispatchMode
  return DISPATCH_MODES.includes(base) ? base : 'A'
}

/**
 * How many agents this conversation may field at once. 0 means no limit.
 *
 * 会话自己的选择优先：面板改的是这一场，不是全局默认。非法值（负数、NaN、
 * 非数字）一律退回默认，不猜用户的意图——一个被读坏的上限会把整场锁死。
 *
 * @param {unknown} raw - the row's config.
 * @param {string|undefined} sessionId - the conversation.
 * @returns {number} the cap, or 0 for unlimited.
 */
export function teamCapOf (raw, sessionId) {
  const own = sessionChoice(raw, sessionId)
  const ownCap = own === undefined ? undefined : Math.trunc(Number(own.teamCap))
  if (Number.isFinite(ownCap) && ownCap >= 0) return ownCap
  const baseCap = Math.trunc(Number(plainConfig(raw).teamCap))
  if (Number.isFinite(baseCap) && baseCap >= 0) return baseCap
  return DEFAULTS.teamCap
}

/**
 * Turn a conversation's entry into the config fields it overrides.
 *
 * The short keys are what the client half writes; this is the one place that
 * maps them onto the field names the guards read.
 *
 * @param {unknown} raw - the row's config.
 * @param {string|undefined} sessionId - the conversation.
 * @returns {object|undefined} an overrides object, or undefined when empty.
 */
export function configOverridesFor (raw, sessionId) {
  const own = sessionChoice(raw, sessionId)
  if (own === undefined) return undefined
  const overrides = {}
  if (typeof own.dispatchOn === 'boolean') overrides.dispatchOn = own.dispatchOn
  if (DISPATCH_MODES.includes(own.dispatchMode)) overrides.dispatchMode = own.dispatchMode
  // 快捷面板把开关写进 sessions 这一列的 per-session 记录，这里不映射的话
  // 面板上点了就跟没点一样（0.4.x 有 6 个键就是这么哑的，现在补齐了）。
  // 新键先确认 resolveConfig 真消费再往这里加：映射只是把值送进去，读不读是另一回事。
  if (typeof own.preflightCheck === 'boolean') overrides.preflightCheck = own.preflightCheck
  if (typeof own.requirementGate === 'boolean') overrides.requirementGate = own.requirementGate
  if (REUSE_POLICIES.includes(own.reusePolicy)) overrides.reusePolicy = own.reusePolicy
  // 团队上限走同一条路：面板选了就写进 sessions，这里把它送进 resolveConfig。
  // 少了这一行，面板上选 6 和选 24 没有任何区别——用户说的「选了没效果」。
  const ownCap = Math.trunc(Number(own.teamCap))
  if (Number.isFinite(ownCap) && ownCap >= 0) overrides.teamCap = ownCap
  if (typeof own.autoPurgeCompleted === 'boolean') overrides.autoPurgeCompleted = own.autoPurgeCompleted
  if (typeof own.resumeInterrupted === 'boolean') overrides.resumeInterrupted = own.resumeInterrupted
  if (Number.isFinite(own.rescueAttempts)) overrides.rescueAttempts = own.rescueAttempts
  if (typeof own.deliverGate === 'boolean') overrides.deliverGate = own.deliverGate
  if (typeof own.followMainModel === 'boolean') overrides.followMainModel = own.followMainModel
  if (typeof own.subagentGoalMode === 'boolean') overrides.subagentGoalMode = own.subagentGoalMode
  if (typeof own.meaningfulSubject === 'boolean') overrides.meaningfulSubject = own.meaningfulSubject
  return Object.keys(overrides).length === 0 ? undefined : overrides
}

const STRING_FIELDS = Object.freeze({
  rosterPath: DEFAULT_ROSTER,
  metricsPath: DEFAULT_METRICS,
  rosterBackupDir: DEFAULT_BACKUP,
  requirementDir: DEFAULT_REQUIREMENTS,
  subagentModel: MODEL_FOLLOW,
  subagentReasoning: MODEL_FOLLOW,
})

const BOOLEAN_FIELDS = Object.freeze({
  enabled: true,
  defaultDispatchOn: true,
  followMainModel: true,
  subagentGoalMode: false,
  meaningfulSubject: true,
  litterNudges: true,
  redispatchNudge: true,
  resumeInterrupted: true,
  deliverGate: true,
  pollGuard: true,
  preflightCheck: false,
  autoPurgeCompleted: true,
  showCompletedInPanel: false,
  showIdleSubagents: false,
  purgeArchive: true,
  requirementTracking: true,
  requirementNudge: true,
  autoPurgeRequirements: false,
  showCompletedRequirements: false,
  requirementGate: true,
})

/**
 * Read the reuse policy out of a row, tolerating the two-checkbox shape.
 *
 * A patch written by the 0.2.0 build has `reuseExisting` / `alwaysSpawnNew` and no
 * `reusePolicy`. Reading it as `alwaysSpawnNew ? 'new' : 'reuse'` keeps that
 * stored setting meaning what it meant, instead of silently resetting everyone
 * who had chosen "always new" back to reuse. The old "try an existing one first"
 * state has nowhere to land now, and reuse is what it meant in practice.
 */
export function reusePolicyOf (source) {
  const value = source !== null && typeof source === 'object' ? source : {}
  if (REUSE_POLICIES.includes(value.reusePolicy)) return value.reusePolicy
  if (value.alwaysSpawnNew === true) return 'new'
  return DEFAULTS.reusePolicy
}

/**
 * The derived booleans the prompt and the ledger still speak in.
 *
 * No `preferExistingFirst`: that spelling existed for a per-conversation switch
 * that wrote the same intent a second time, once as a long-term policy and once
 * as a one-off override. One policy, one place.
 */
export function reuseFlags (policy) {
  return {
    reuseExisting: policy !== 'new',
    alwaysSpawnNew: policy === 'new',
  }
}

/**
 * The effective config for one request.
 *
 * Runtime fallback as well as merge point: the Loader validates a patch against
 * the exported `Config` when schemastery is available, and this function keeps
 * the plugin working, with defaults, when that import fails.
 *
 * `alwaysSpawnNew` is forced over `reuseExisting` here rather than at every call
 * site: the pair is mutually exclusive and "always new" wins, which is the rule
 * the panel states in words.
 *
 * @param {unknown} raw - the row's config.
 * @param {object} [overrides] - per-session fields.
 * @returns {object} the effective config.
 */
export function resolveConfig (raw, overrides) {
  const source = plainConfig(raw)
  const extra = overrides && typeof overrides === 'object' ? overrides : {}
  const merged = { ...source, ...extra }

  const resolved = {
    enabled: merged.enabled !== false,
    mode: merged.mode === 'warn' ? 'warn' : 'enforce',
    dispatchMode: DISPATCH_MODES.includes(merged.dispatchMode) ? merged.dispatchMode : 'A',
    maxBlockedPerTurn: Number.isFinite(merged.maxBlockedPerTurn) && merged.maxBlockedPerTurn >= 0
      ? Math.floor(merged.maxBlockedPerTurn)
      : DEFAULTS.maxBlockedPerTurn,
    purgeNudgeLimit: Number.isFinite(merged.purgeNudgeLimit) && merged.purgeNudgeLimit >= 0
      ? Math.floor(merged.purgeNudgeLimit)
      : DEFAULTS.purgeNudgeLimit,
    // 团队规模上限。0 是「不限」，是个合法值——所以判的是「是不是有限数且非负」，
    // 不是真假。负数、NaN、字符串一律退回默认：一个被读坏的上限会把整场锁死。
    teamCap: Number.isFinite(merged.teamCap) && merged.teamCap >= 0
      ? Math.floor(merged.teamCap)
      : DEFAULTS.teamCap,
    // 救几次。下限 1：0 次就等于「关掉救援」，那个开关是 resumeInterrupted，不该从
    // 这个数字绕过去——两个入口给出同一个答案才是可控的。夹而不丢：填 0 的人想要
    // 的是「一次都别救」，给他 1 比悄悄退回默认 2 更贴近他的意思。
    rescueAttempts: Number.isFinite(merged.rescueAttempts) && merged.rescueAttempts >= 0
      ? Math.min(5, Math.max(1, Math.floor(merged.rescueAttempts)))
      : DEFAULTS.rescueAttempts,
    purgeTiming: PURGE_TIMINGS.includes(merged.purgeTiming) ? merged.purgeTiming : DEFAULTS.purgeTiming,
    requirementPurgeTiming: REQUIREMENT_PURGE_TIMINGS.includes(merged.requirementPurgeTiming)
      ? merged.requirementPurgeTiming
      : DEFAULTS.requirementPurgeTiming,
  }
  for (const [key, fallback] of Object.entries(STRING_FIELDS)) {
    resolved[key] = typeof merged[key] === 'string' && merged[key] !== '' ? merged[key] : fallback
  }
  for (const [key, fallback] of Object.entries(BOOLEAN_FIELDS)) {
    resolved[key] = typeof merged[key] === 'boolean' ? merged[key] : fallback
  }
  resolved.reusePolicy = reusePolicyOf(merged)
  Object.assign(resolved, reuseFlags(resolved.reusePolicy))
  return resolved
}

/**
 * The route one subagent was given, if the user set one.
 *
 * Per-subagent overrides live in the same `sessions` column as the switches, so
 * there is still exactly one config source. The host's `agentTeam` projection has
 * no model field at all, which is why this has to be kept here.
 *
 * @param {unknown} raw - the row's config.
 * @param {string|undefined} sessionId - the conversation.
 * @param {string|undefined} agentName - the subagent's name.
 * @returns {{model: string, reasoning: string}|undefined}
 */
export function agentRouteFor (raw, sessionId, agentName) {
  const own = sessionChoice(raw, sessionId)
  if (own === undefined || typeof agentName !== 'string' || agentName === '') return undefined
  const agents = own.agents
  if (agents === null || typeof agents !== 'object' || Array.isArray(agents)) return undefined
  const entry = agents[agentName]
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  const model = typeof entry.model === 'string' && entry.model !== '' ? entry.model : undefined
  const reasoning = typeof entry.reasoning === 'string' && entry.reasoning !== '' ? entry.reasoning : undefined
  if (model === undefined && reasoning === undefined) return undefined
  return { model: model ?? MODEL_FOLLOW, reasoning: reasoning ?? MODEL_FOLLOW }
}

/**
 * The config field names an overrides object uses, for the ledger.
 *
 * @param {object|undefined} overrides - per-session fields.
 * @returns {string[]}
 */
export function overrideFields (overrides) {
  return overrides && typeof overrides === 'object' ? Object.keys(overrides) : []
}
