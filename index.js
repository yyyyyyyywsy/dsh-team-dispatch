/**
 * dsh-team-dispatch: makes the agent-team dispatch rules unbypassable.
 *
 * Dispatch discipline usually lives in a prompt file, where it is advice the
 * model can skip. Here it is two mechanisms that do not depend on cooperation:
 *
 * 1. A system prompt section (`team-dispatch:protocol`, order 210) the model
 *    reads on every request.
 * 2. `tools/pre-execute` refusals for the four mechanical preconditions —
 *    spawning without a task board, creating a task without write scopes,
 *    claiming without a revision, and leaving tasks half-finished.
 *
 * What it deliberately does NOT do: judge whether a task deserves a team. The
 * plugin has no information for that, and a wrong call there would block honest
 * work. Every gate checks a precondition that is either present or absent.
 *
 * Failures are never fatal: every hook body is wrapped, and a caught error calls
 * `next()` — a diagnostic must never break a request.
 *
 * @module dsh-team-dispatch
 */

import { randomUUID } from 'node:crypto'

import {
  CODE,
  PROTOCOL_ORDER,
  PROTOCOL_SECTION,
  SERIAL_REASON_CODES,
  buildDispatchAddendum,
  buildProtocolText,
} from './src/protocol.js'
import {
  DEFAULTS,
  DEFAULT_BACKUP,
  DEFAULT_METRICS,
  DEFAULT_ROSTER,
  DISPATCH_MODES,
  FORM_FIELDS,
  MODEL_FOLLOW,
  agentRouteFor,
  configOverridesFor,
  dispatchModeFor,
  dispatchOn,
  plainConfig,
  resolveConfig,
} from './src/config.js'
import {
  createLedger,
  createStore,
  countTurns,
  enterTurn,
  isHumanMessage,
  applyTeamEvent,
  clearPurge,
  completedTasks,
  notePurge,
  noteTask,
  readArguments,
  readTaskView,
  replaySession,
  seedPurgeFromBoard,
  sessionKey,
  taskStats,
  looksLikeUnknownTool,
  notePreflight,
  preflightProblems,
  noteResumeInterrupted,
  readTaskDetail,
  resumeAlreadyNotified,
  takeResumePending,
  toolAdmitted,
  toolName,
} from './src/state.js'
import {
  BOARD_CREATE,
  BOARD_UPDATE,
  SPAWN_TOOLS,
  decideSerialAck,
  decideSpawn,
  decideTaskCreate,
  decideTaskUpdate,
  litterNudge,
  purgeNudge,
  redispatchNudge,
} from './src/guard.js'
import { createRoster, rosterRows } from './src/roster.js'
import { TOOL_NAMES, buildTools } from './src/tools.js'

const TAG = '[team-dispatch]'

// Steps into a turn before asking why nothing has been dispatched. Low enough to
// catch a turn that went solo, high enough that a normal investigation clears it.
const RECHECK_STEP = 6

export const name = 'team-dispatch'

export const inject = ['tools', 'systemPrompt']

/** Where the panel reads "what is this agent doing now". */
const ROSTER_ROUTE = '/api/team-dispatch/roster'

/** The roster changes only when a tool appends; a longer window would show stale rows. */
const ROSTER_CACHE_MS = 2000

/** Every message this plugin writes is attributed to itself. */
const PLUGIN_SOURCE = Object.freeze({ kind: 'plugin:team-dispatch' })

/** The host truncates a folded notice at this many characters. */
const SUMMARY_MAX = 120

/**
 * The settings-page schema.
 *
 * The Loader reads `Config` off this module to validate the patch and to project
 * the form into the Web UI. Built lazily so a host without schemastery still
 * loads the plugin.
 *
 * Every field a form shows is `.volatile()`: that is what puts it in the
 * projected form *and* what lets an edit reach the running fiber instead of
 * forcing a remount. A non-volatile field is invisible in the form —
 * `describe()` projects through `volatileForm()`, which keeps only volatile
 * nodes, and `update()` refuses the path with "is not volatile". That is why the
 * three path fields, unmarked in the previous release, never appeared anywhere.
 *
 * @returns {object|undefined}
 */
function loadConfigSchema () {
  try {
    // Kept dynamic on purpose: a static import would make the whole plugin fail
    // to load on a host where the schema package is not resolvable.
    const module = requireSchemastery()
    if (!module) return undefined
    const z = module.default ?? module
    return z.object({
      // ---- group 1: dispatch policy ------------------------------------
      enabled: z.boolean().default(DEFAULTS.enabled).volatile().description(
        '总开关 / Master switch: 关闭时不注入协议段，所有钩子直接放行，工具栏图标、设置页条目、侧栏 tab 同时消失。',
      ),
      mode: z.union([z.const('enforce'), z.const('warn')]).default('enforce').volatile()
        .description(
          '工作模式: enforce 拒绝不合规的派发；warn 只记账不拒绝（用于观察）。要彻底停用请用插件列表里的开关。',
        ),
      defaultDispatchOn: z.boolean().default(DEFAULTS.defaultDispatchOn).volatile().description(
        '新会话的派发开关初值 / Initial dispatch switch for a conversation with no choice of its own.',
      ),
      dispatchMode: z.union([z.const('A'), z.const('B')]).default(DEFAULTS.dispatchMode).volatile().description(
        '派发模式 / Dispatch stance: A 全部派给团队、主代理只做拆解与汇总；B 主代理与团队都分配（主代理也占一条 owner 任务）。写在协议段里，每次请求重新装配，切换即时生效。',
      ),
      reusePolicy: z.union([z.const('reuse'), z.const('new')]).default(DEFAULTS.reusePolicy)
        .volatile().description(
          '怎么选执行者 / How a task picks its executor: reuse 优先唤醒花名册里职责重叠的老代理；new 每次都新派。',
        ),
      sessions: z.string().default('').volatile().description(
        '会话级覆盖（插件自动维护，请勿手动编辑）/ Per-session overrides: {"sessionId":{"dispatchOn":true,"dispatchMode":"A"}}。派发开关与模式写这里，所以刷新或重开都记得。',
      ),
      // ---- group 2: subagent runtime -----------------------------------
      followMainModel: z.boolean().default(DEFAULTS.followMainModel).volatile().description(
        '跟随主对话换模型 / Follow the main conversation model: 打开后主对话换了模型，新派的子代理也用它；关掉则钉在下面那个固定模型上。',
      ),
      subagentModel: z.string().default(MODEL_FOLLOW).volatile().description(
        '子代理默认模型 / Default subagent model. `same` 表示跟随主对话；具体值只能作为期望值写进 prompt 与台账（宿主在 tools/pre-execute 之前就深冻结了参数）。',
      ),
      subagentReasoning: z.string().default(MODEL_FOLLOW).volatile().description(
        '子代理默认推理强度 / Default subagent reasoning effort. `same` 表示跟随主对话。',
      ),
      subagentGoalMode: z.boolean().default(DEFAULTS.subagentGoalMode).volatile().description(
        '为子代理开启目标模式 / Prepend a goal-mode instruction to every dispatched prompt.',
      ),
      meaningfulSubject: z.boolean().default(DEFAULTS.meaningfulSubject).volatile().description(
        '要求子代理用有意义的名字 / Require dispatched subagents to be named for what they do, not t1/t2.',
      ),
      maxBlockedPerTurn: z.number().default(DEFAULTS.maxBlockedPerTurn).min(0).volatile().description(
        '每轮拦截上限 / Deny ceiling per turn: 超过就放行并记账，防止把任务锁死。',
      ),
      litterNudges: z.boolean().default(DEFAULTS.litterNudges).volatile().description(
        '烂尾催收提醒 / Remind when tasks are left open.',
      ),
      redispatchNudge: z.boolean().default(DEFAULTS.redispatchNudge).volatile().description(
        '回报后重新派发提醒 / Remind the lead to judge the result and dispatch the next batch.',
      ),
      resumeInterrupted: z.boolean().default(DEFAULTS.resumeInterrupted).volatile().description(
        '子代理中断后先救它 / When a subagent stops on an error, message it to carry on instead of taking the work back. 关掉则由主对话接手剩余工作。',
      ),
      preflightCheck: z.boolean().default(DEFAULTS.preflightCheck).volatile().description(
        '派发前先检查 / Read the task back and recheck it before a dispatch. 打开后 spawn 前必须先 team_task_get 把任务读回来，四项全过才放行：任务还开着、write_scopes 写了、description 写清了验收标准、blocked_by 为空。关掉等于不检查，直接派。',
      ),
      // ---- group 3: files and ledger -----------------------------------
      rosterPath: z.string().default(DEFAULT_ROSTER).volatile().description('花名册路径 / Roster path.'),
      metricsPath: z.string().default(DEFAULT_METRICS).volatile().description('调度台账路径 / Ledger path (JSONL).'),
      rosterBackupDir: z.string().default(DEFAULT_BACKUP).volatile().description(
        '花名册备份目录 / Where the pre-append roster copy goes.',
      ),
      // ---- group 4: completed-task cleanup ------------------------------
      autoPurgeCompleted: z.boolean().default(DEFAULTS.autoPurgeCompleted).volatile().description(
        '自动清理已完成任务 / Ask the model to delete a task once it completes. 关闭就始终保留在板上。',
      ),
      purgeTiming: z.union([z.const('next-turn'), z.const('immediate'), z.const('off')])
        .default(DEFAULTS.purgeTiming).volatile().description(
          '催删时机 / When to ask: next-turn 下一轮开始时提；immediate 完成那一步之后立刻提；off 只靠 prompt 里那条规矩。',
        ),
      purgeNudgeLimit: z.number().default(DEFAULTS.purgeNudgeLimit).min(0).volatile().description(
        '同一条任务最多催几次 / How many times one task may be mentioned before giving up. 0 表示只是记录不催。',
      ),
      showCompletedInPanel: z.boolean().default(DEFAULTS.showCompletedInPanel).volatile().description(
        '面板里显示已完成任务 / Keep completed rows visible in the subagent list (greyed out at the bottom).',
      ),
      purgeArchive: z.boolean().default(DEFAULTS.purgeArchive).volatile().description(
        '删前留档 / Write the full task record to the ledger before it is deleted, so the audit trail survives.',
      ),
    })
  } catch {
    return undefined
  }
}

/**
 * Read `@deepseek-ai/schemastery` without a static import.
 *
 * A plugin installed into a profile resolves the host's copy from the profile's
 * own node_modules, which is one level above this package.
 *
 * @returns {object|null}
 */
let schemasteryCache
function requireSchemastery () {
  if (schemasteryCache !== undefined) return schemasteryCache
  try {
    const { createRequire } = process.getBuiltinModule('node:module')
    schemasteryCache = createRequire(import.meta.url)('@deepseek-ai/schemastery')
  } catch {
    schemasteryCache = null
  }
  return schemasteryCache
}

export const Config = loadConfigSchema()

/**
 * Build a plugin-owned notice message.
 *
 * Session format v4 refuses a bare `kind: 'plugin'` source, so the kind is
 * `plugin:<name>`. The shape mirrors the host's user message: an id, `role:
 * 'user'`, one text block, and a source the UI folds instead of attributing to
 * the user.
 *
 * @param {string} text - the model-visible body.
 * @param {string} [summary] - the folded one-liner.
 * @returns {object} a frozen message.
 */
function createNoticeMessage (text, summary) {
  const folded = summary ?? (text.length <= SUMMARY_MAX ? text : `${text.slice(0, SUMMARY_MAX - 1)}…`)
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ ...PLUGIN_SOURCE, form: 'notice', summary: folded }),
  })
}

// 子代理停下来的几种理由，翻成主对话读得懂的那句话。
const STOP_REASONS = Object.freeze({
  aborted: '被中断了',
  error: '出错了',
  'max-tokens': '上下文塞满了',
  refusal: '拒绝了这次请求',
})

/**
 * 子代理停下来之后的那条提醒。
 *
 * 只说三件事：是谁、为什么停、下一步做什么。名字取不到就退回 id —— 子代理
 * 可能已经被拆掉了，取名字本来就是尽力而为。
 *
 * @param {{id: string, stopReason: string, label: string}} entry - 队列里的一条。
 * @returns {string}
 */
function resumeText (entry) {
  const id = String(entry && entry.id !== undefined ? entry.id : '')
  const label = entry && typeof entry.label === 'string' && entry.label !== '' ? entry.label : ''
  const why = STOP_REASONS[entry && entry.stopReason] ?? `停了（${entry && entry.stopReason ? entry.stopReason : 'unknown'}）`
  const who = label !== '' && label !== id ? `${label}（${id}）` : id
  return `子代理 ${who} ${why}。它手里的上下文还在，先 send_message 叫它接着走：说清上次之后发生了什么、卡在哪、下一步做什么，比重新开一个快得多。连发两次都救不回来，才由主对话接手。走不通就在台账里留个记号，别无限重试。`
}

/**
 * 一条用户消息的稳定指纹。
 *
 * 「用户插话了」原来靠 turn 变了来判，可宿主的 payload.turn 会在上下文压缩后
 * 卡住或回退，turn 不动这一路就永远不再触发。消息本身不会卡：同一条消息指纹
 * 不变，换了一条就变。优先用 message.id，没有 id 就按内容算长度 + FNV-1a +
 * 前 160 字，够区分两条不同的发言。
 *
 * 谁的发言由 isHumanMessage 判，不在这里再判一次——那边是白名单，只认
 * source 缺失、kind 缺失、kind: 'user'。黑名单挡不住插件：dsh-ops 注入的
 * kind 是 'dsh-ops:step-tail'，不以 plugin 开头，被当成真人发言说了整整一版。
 *
 * @param {unknown} messages - payload.messages。
 * @returns {string} 指纹，没有用户消息时是空串。
 */
function userSigOf (messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message || typeof message !== 'object') continue
    if (!isHumanMessage(message)) continue
    if (typeof message.id === 'string' && message.id !== '') return message.id
    const body = JSON.stringify(message.content) ?? ''
    let hash = 0x811c9dc5
    for (let j = 0; j < body.length; j += 1) {
      hash ^= body.charCodeAt(j)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return `${body.length}:${hash.toString(16)}:${body.slice(0, 160)}`
  }
  return ''
}

/**
 * The visible half of the protocol section.
 *
 * The section is prompt text, and prompt text produces no row the reader can
 * click, so nothing in the panel shows whether the rules are on. This notice is
 * the receipt: what the section currently says, plus the four preconditions the
 * gates refuse on. Sent once per turn, never per step — a step is often just one
 * tool call, and a line per step would bury the conversation.
 *
 * @param {object} live - the resolved config for this agent.
 * @param {'A'|'B'|undefined} mode - the dispatch mode in force.
 * @param {boolean} dispatch - whether this conversation's dispatch switch is on.
 * @returns {object} a frozen notice message.
 */
function presenceNotice (live, mode, dispatch = true, why = 'turn') {
  const modeText = mode === 'A'
    ? '模式 A（能派都派，主代理只拆解判定汇总）'
    : mode === 'B'
      ? '模式 B（主代理也占一条任务，收工同样 complete+delete）'
      : '派发模式未指定'
  const reuse = live.reusePolicy === 'new'
    ? '每次新开代理，不查花名册'
    : '复用优先，职责重叠先 send_message 唤醒老代理'
  const redispatch = live.redispatchNudge === false
    ? '连续派发（补充提醒已关，规则仍作数）'
    : '连续派发，收到一个结果就判定并立刻派下一批'
  const resume = live.resumeInterrupted === false
    ? '子代理中断后由主代理接手'
    : '子代理中断先 send_message 救，两次救不回才接手'
  const naming = live.meaningfulSubject === false
    ? '名字不作要求'
    : '子代理要有能看出在做什么的名字'
  const cap = Number.isFinite(live.maxBlockedPerTurn) && live.maxBlockedPerTurn > 0
    ? `每轮最多拦 ${Math.floor(live.maxBlockedPerTurn)} 次`
    : '每轮拦截按默认上限'
  // Four triggers, four openings. Repeating the same sentence four times a turn
  // teaches the reader to skip it; saying what just happened is what makes the
  // line worth its tokens. The body after the opening is the same on purpose —
  // it is the current configuration, and that is what the reader has to act on.
  const OPENING = {
    turn: `调度协议已注入（${TAG}）。`,
    settings: `设置变了，协议已按新配置重新装配（${TAG}）。`,
    user: `你插了话，协议按当前配置重新装配（${TAG}）。`,
    reply: `有子代理回报了结果，协议按当前配置重新装配（${TAG}）。`,
    open: `派发已打开，协议从现在起注入（${TAG}）。`,
    close: `派发已关掉，协议从现在起按空串装配（${TAG}）。`,
  }
  const opening = OPENING[why] ?? OPENING.turn
  const body = `当前生效：${modeText}、${reuse}、${redispatch}、${resume}、${naming}、${cap}。`
  const gates = '四条硬门槛：spawn 前必须先 team_task_create；create 必须带 write_scopes；claim 必须带 expected_revision；complete 之后必须 delete。'
  // A report coming back is the one trigger where the reader is about to act,
  // so this branch says what to do next instead of only what is configured.
  // Only when the reminder is on: with it off the user has said they do not
  // want to be told to fan out again.
  const afterReply = why === 'reply' && live.redispatchNudge !== false
    ? '现在做三件事，同一步做完：①判定这个结果——通过 / 不通过 / 需要补证；②重新差分手里剩下的活，哪些因为这条结果可以开工了、哪些还挡着；③立刻派出新一批能并行的（team_task_create + subagent），别攒着等全部回齐。剩下的事全是同一条依赖链、或者要改同一批文件、或者共用同一个外部状态，才不用再派——说不出属于哪一种，就是该派没派。'
    : ''
  // `OPENING.close` was dead for the same reason `HEAD.close` was: the ternary
  // below replaces the whole body when dispatch is off, so the one reason that
  // can only happen while off never got to say what just happened. It read
  // "not injected" right after the user turned injection off themselves.
  const offText = `调度协议本会话未注入（${TAG}）：派发开关关着，协议段按空串装配，不进提示词。三条催办（催收 / 连续派发 / 催删）也一并停用。打开派发后，下一次请求就会注入。`
  const text = dispatch
    ? [opening, body, afterReply, gates].join('')
    : why === 'close'
      ? OPENING.close + offText
      : offText
  const tail = `模式${mode === 'A' || mode === 'B' ? ` ${mode}` : ''} · ${live.reusePolicy === 'new' ? '每次新开' : '复用优先'} · ${live.redispatchNudge === false ? '连续派发已关' : '连续派发'}`
  const HEAD = {
    turn: '调度协议已注入',
    settings: '设置变了 · 协议已重装',
    user: '你插了话 · 协议已重装',
    reply: '子代理回报 · 协议已重装',
    open: '派发已打开 · 协议已注入',
    close: '派发已关 · 协议不注入',
  }
  // `HEAD.close` was unreachable: the ternary short-circuits the whole table
  // whenever dispatch is false, so the one reason that only happens while off
  // never got to name itself. Off for a different reason (a fresh conversation
  // that started off) still reads as plain "not injected".
  const summary = dispatch
    ? `${HEAD[why] ?? HEAD.turn} · ${tail}`
    : why === 'close'
      ? `${HEAD.close} · 本会话派发关着`
      : '调度协议未注入 · 本会话派发关着'
  return createNoticeMessage(text, summary)
}

/**
 * Insert notices right after the last claimed message.
 *
 * Appending them at the end would split the tool-call group the step just
 * produced; the claimed messages are the ones the model already saw, so the
 * notices land between them and the new step.
 *
 * @param {unknown[]} messages - the decision's message list.
 * @param {unknown[]} claimed - the messages the model has already been given.
 * @param {object[]} notices - the messages to insert.
 * @returns {unknown[]}
 */
function insertAfterClaimed (messages, claimed, notices) {
  const list = Array.isArray(messages) ? messages : []
  if (notices.length === 0) return list
  const known = Array.isArray(claimed) ? claimed : []
  let index = -1
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (known.includes(list[i])) {
      index = i
      break
    }
  }
  if (index < 0) return [...list, ...notices]
  return [...list.slice(0, index + 1), ...notices, ...list.slice(index + 1)]
}

/**
 * Mount the plugin.
 *
 * @param {object} ctx - the row's cordis context.
 * @param {object} [rawConfig] - the row's config.
 */
export function apply (ctx, rawConfig) {
  // Re-resolved on every request, never frozen at mount. The settings page
  // patches fields into this running fiber, and a snapshot taken here is exactly
  // how a switch silently does nothing until the next restart. The per-session
  // layer rides on top of the same read, so a conversation's own choice wins
  // over the shared default field by field.
  const cfgFor = (sessionId) => resolveConfig(rawConfig, configOverridesFor(rawConfig, sessionId))
  const config = cfgFor()

  if (!config.enabled) {
    ctx.logger?.info?.('%s disabled (enabled=%s mode=%s): nothing registered', TAG, config.enabled, config.mode)
    return
  }

  const store = createStore()
  const ledgerWriter = createLedger({
    path: () => cfgFor().metricsPath,
    enabled: () => {
      const live = cfgFor()
      return live.enabled
    },
    logger: ctx.logger,
  })
  const ledger = (entry) => ledgerWriter.write(entry)
  const roster = createRoster({
    path: () => cfgFor().rosterPath,
    backupDir: () => cfgFor().rosterBackupDir,
  })

  // Which session last received a spawn result, so "redispatch" can fire once.
  const spawnResultTurn = new Map()

  // ---------------------------------------------------------------------
  // Resolving "which conversation is this?" for a subagent.
  //
  // A subagent's own id is a bare UUID with no `sessions` entry, so resolving
  // its config from the id alone reads the shared default and silently ignores
  // the conversation the work belongs to — which is why a session that had the
  // switch turned off could still get the rules, and one that had it on could
  // miss them. `dsh-subagent` writes `header.parentSession` on every session it
  // creates, always together with `origin: 'subagent'`, so the walk climbs that
  // field until it reaches a header a panel write can actually reach.
  //
  // `visited` terminates a cycle; an unreadable header ends the walk at the last
  // id found rather than throwing. A fork carries no `origin` at all (the host
  // rejects any value other than 'subagent'), so it stops its own chain and
  // keeps resolving exactly as before.
  // ---------------------------------------------------------------------
  const headerOf = (agent) => {
    const header = agent && typeof agent === 'object' ? agent.session?.header : undefined
    return header && typeof header === 'object' ? header : undefined
  }
  const headerOfSession = (id) => {
    try {
      return headerOf(ctx.get('agents')?.get(id))
    } catch {
      return undefined
    }
  }
  const parentSessionOf = (agent) => {
    let header = headerOf(agent)
    if (header === undefined) return undefined
    const visited = new Set()
    let resolved
    while (header.origin === 'subagent') {
      const parentId = header.parentSession
      if (typeof parentId !== 'string' || parentId === '' || visited.has(parentId)) break
      visited.add(parentId)
      resolved = parentId
      const parent = headerOfSession(parentId)
      if (parent === undefined) break
      header = parent
    }
    return resolved
  }
  /** The config this agent's work should read: its own entry, else its parent's. */
  const cfgForAgent = (agent) => {
    const key = sessionKey(agent)
    const parent = parentSessionOf(agent)
    if (parent === undefined) return cfgFor(key)
    return resolveConfig(rawConfig, configOverridesFor(rawConfig, key) ?? configOverridesFor(rawConfig, parent))
  }
  /**
   * The conversation id whose switches this agent obeys.
   *
   * A subagent has no entry of its own, so `dispatchOn` on its bare UUID always
   * reads the shared default — which makes "this conversation is off" a lie for
   * every subagent it dispatched. The parent id is the id a panel write can
   * reach, so it is the one to ask.
   */
  const switchKeyOf = (agent) => parentSessionOf(agent) ?? sessionKey(agent)

  // ---------------------------------------------------------------------
  // Route alignment for an agent that is being reused.
  //
  // `followMainModel` used to be prose only: the prompt asked the model to
  // follow and nothing made the host do it. A subagent freezes its route when
  // it is created, so an agent spawned under one model stays on it for the rest
  // of its life however often the conversation switches. The one moment the
  // setting can bite is the call that hands that agent new work, so the work
  // happens here, right before the call goes out.
  //
  // Everything below is best-effort by design. A name that resolves to nothing,
  // an agent that is not live, a host without `model.select`: each ends as a
  // ledger line and a normal `next()`. Alignment improves a dispatch; it is
  // never a precondition for messaging a teammate.
  // ---------------------------------------------------------------------
  const routeOf = (selection) => {
    if (!selection || typeof selection !== 'object') return undefined
    const route = { provider: selection.provider, model: selection.model }
    if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== '') {
      route.reasoningEffort = selection.reasoningEffort
    }
    return route
  }
  // The follower's own `model.current()` answers "what was I created with", not
  // "what is this conversation running" — the tree root is the only place that
  // knows the second one. `rootOf` throws for a caller it cannot place, and an
  // undefined answer means "do not guess", not "there is no model".
  const mainRouteOf = (agent) => {
    try {
      const subagents = ctx.get('subagents')
      const root = subagents && typeof subagents.rootOf === 'function' ? subagents.rootOf(agent) : agent
      const selection = root && root.model && typeof root.model.current === 'function'
        ? root.model.current()
        : undefined
      if (!selection || typeof selection.model !== 'string' || selection.model === '') return undefined
      return routeOf(selection)
    } catch {
      return undefined
    }
  }
  const sameRoute = (a, b) => a !== undefined && b !== undefined &&
    a.provider === b.provider && a.model === b.model &&
    (a.reasoningEffort ?? '') === (b.reasoningEffort ?? '')

  /**
   * Install `to` on `target` when the two routes differ.
   *
   * @param {object} target - the agent whose route should move.
   * @param {object} to - the route to install.
   * @param {object} base - ledger fields shared by both outcomes.
   * @param {string} label - who this is, for the ledger.
   * @param {string} via - which hook caught it: `pre-execute` or `pre-step`.
   */
  const applyRoute = (target, to, base, label, via) => {
    const from = routeOf(typeof target.model.current === 'function' ? target.model.current() : undefined)
    // The common case: nothing changed since the last alignment. Returning
    // early is what keeps a busy conversation from writing one line per step.
    if (sameRoute(from, to)) return
    if (typeof target.model.select !== 'function') {
      ledger({ ...base, event: 'route-align-failed', agent: label, reason: 'no-select', via })
      return
    }
    // No `llm.resolveCallConfig` check: this route is already running in the
    // conversation, so validating it against the catalog would only add a way
    // for alignment to fail on a model the host is demonstrably serving.
    target.model.select(to)
    ledger({ ...base, event: 'route-aligned', agent: label, from, to, via })
  }

  /**
   * Align a subagent's own route to the main conversation's, from its own step.
   *
   * `tools/pre-execute` only covers the `send_message` path, and that path is
   * narrower than it looks: a teammate usually wakes on its own queue — the
   * next step of work it already has, a retry, a task it picked up — and none
   * of those pass through the dispatcher's pre-execute. Its own pre-step is the
   * last moment before the next request is prepared, so "the next task it
   * receives" is exactly here and nowhere else.
   *
   * Silent when the root route cannot be read: this runs on every step of every
   * child, and one unreadable root would otherwise write a ledger line forever.
   */
  const alignSelfRoute = async (agent, base) => {
    if (!agent || typeof agent !== 'object' || !agent.model) return
    const label = sessionKey(agent)
    try {
      const to = mainRouteOf(agent)
      if (to === undefined) return
      applyRoute(agent, to, base, label, 'pre-step')
    } catch (error) {
      const reason = typeof error?.code === 'string' && error.code !== '' ? error.code : 'unresolved'
      ledger({ ...base, event: 'route-align-failed', agent: label, reason, via: 'pre-step' })
    }
  }

  /**
   * Push the main conversation's route onto an agent that already exists.
   *
   * @param {object} exec - the tool execution.
   * @param {object} args - its parsed arguments.
   * @param {object} base - ledger fields shared by both outcomes.
   */
  const alignRoute = async (exec, args, base) => {
    const name = typeof args?.agent === 'string' ? args.agent.trim() : ''
    if (name === '') return
    const caller = exec?.agent
    if (!caller || typeof caller !== 'object') {
      // A host that stops handing over `agent` would silence the whole feature,
      // and "why didn't the setting do anything" deserves a row to point at.
      ledger({ ...base, event: 'route-align-failed', agent: name, reason: 'no-caller', via: 'pre-execute' })
      return
    }
    try {
      const subagents = ctx.get('subagents')
      if (!subagents || typeof subagents.resolveName !== 'function') {
        // The nasty one: without this row a missing service fails silently for
        // as long as the build stays installed, and there is no evidence at all.
        ledger({ ...base, event: 'route-align-failed', agent: name, reason: 'no-subagents-service', via: 'pre-execute' })
        return
      }
      // `resolveName` wants a signal; a call that arrives without one must still
      // resolve, so the fallback is a signal that never fires rather than a skip.
      const signal = exec?.signal ?? new AbortController().signal
      const targetId = await subagents.resolveName(caller, name, signal)
      const target = ctx.get('agents')?.get(targetId)
      // A parked child has no live Agent object to select onto. Not a failure
      // worth retrying in place: the next call that wakes it runs this again.
      //
      // The two halves of `!target || !target.model` answer different questions
      // and used to share one reason, which made the ledger useless for exactly
      // the thing it was being read for. `no-agent` is the parked case: the host
      // has not instantiated the child yet, so there is nothing to select onto
      // and its own pre-step is the moment that will do it. `no-model` is the
      // contract case: the Agent object is there but carries no model, which
      // would mean alignment can never work through this hook at all. A mixed
      // `not-live` count cannot tell those apart, and guessing wrong sends the
      // next version chasing the wrong hook.
      if (!target) {
        ledger({ ...base, event: 'route-align-failed', agent: name, reason: 'no-agent', via: 'pre-execute' })
        return
      }
      if (!target.model) {
        ledger({ ...base, event: 'route-align-failed', agent: name, reason: 'no-model', via: 'pre-execute' })
        return
      }
      const to = mainRouteOf(caller)
      if (to === undefined) {
        ledger({ ...base, event: 'route-align-failed', agent: name, reason: 'main-route-unknown', via: 'pre-execute' })
        return
      }
      applyRoute(target, to, base, name, 'pre-execute')
    } catch (error) {
      const reason = typeof error?.code === 'string' && error.code !== '' ? error.code : 'unresolved'
      ledger({ ...base, event: 'route-align-failed', agent: name, reason, via: 'pre-execute' })
    }
  }

  // ---------------------------------------------------------------------
  // The protocol section. An empty string is how a section switches off: the
  // assembler drops it, so an off plugin costs no prompt tokens at all.
  //
  // The callback's context is `assembleContextFor(agent, signal)` — `{agent,
  // scope, signal}` — and `agent` is what gives the conversation id. This is the
  // only place a per-conversation off switch can turn the prompt text off,
  // because the section is assembled once per request with that context.
  //
  // Everything the text says is resolved here, on every assembly, from the live
  // config. That is what makes a settings change land on the very next request
  // instead of the next restart: a constant string would be a snapshot, and a
  // snapshot is how a switch looks broken.
  // ---------------------------------------------------------------------
  try {
    ctx.inject(['systemPrompt'], (child) => {
      child.effect(() => child.systemPrompt.section({
        name: PROTOCOL_SECTION,
        order: PROTOCOL_ORDER,
        text: (context) => {
          try {
            const scope = context && typeof context === 'object' ? (context.agent ?? context.scope) : undefined
            if (!dispatchOn(rawConfig, switchKeyOf(scope))) return ''
            const live = cfgForAgent(scope)
            if (!live.enabled) return ''
            return buildProtocolText({
              reusePolicy: live.reusePolicy,
              resume: live.resumeInterrupted,
              preflightCheck: live.preflightCheck,
              litterNudges: live.litterNudges,
              purgeNudges: live.autoPurgeCompleted !== false && live.purgeTiming !== 'off',
              maxBlockedPerTurn: live.maxBlockedPerTurn,
            }) + buildDispatchAddendum({
              goalMode: live.subagentGoalMode,
              meaningfulSubject: live.meaningfulSubject,
              model: live.subagentModel,
              reasoning: live.subagentReasoning,
              mode: dispatchModeFor(rawConfig, switchKeyOf(scope)),
              followMainModel: live.followMainModel,
            })
          } catch {
            return ''
          }
        },
      }), 'team-dispatch: protocol section')
      ctx.logger?.info?.('%s protocol section registered at order %d (rendered per request)', TAG, PROTOCOL_ORDER)
    })
  } catch (error) {
    ctx.logger?.warn?.('%s protocol section not registered: %s', TAG, String(error?.message ?? error))
  }

  // ---------------------------------------------------------------------
  // The two tools. Registered through `ctx.inject(['tools'])` so the row loads
  // even when the tool service is not mounted yet.
  // ---------------------------------------------------------------------
  try {
    ctx.inject(['tools'], (child) => {
      const definitions = buildTools({
        roster,
        store,
        ledger: (entry, cfg) => ledger({ ...entry, mode: cfg.mode }),
        cfgFor,
        sessionKey,
      })
      for (const definition of definitions) {
        child.effect(() => child.tools.register(definition), `team-dispatch: ${definition.name}`)
      }
      ctx.logger?.info?.('%s tools registered: %s', TAG, definitions.map((d) => d.name).join(', '))
    })
  } catch (error) {
    ctx.logger?.warn?.('%s tools not registered: %s', TAG, String(error?.message ?? error))
  }

  // ---------------------------------------------------------------------
  // Read-only roster route. The panel shows each agent's spawn label, which is
  // frozen at create time and lies as soon as the agent is reused; the last
  // column of the roster file is the only thing that moves, and only this side
  // can read it. Two seconds of cache: a reused agent's new job should show up
  // on the next look, but a panel that re-reads on every render should not hit
  // the disk each time.
  // ---------------------------------------------------------------------
  let rosterCache = { at: 0, body: null }
  try {
    ctx.inject(['connection'], (child) => {
      child.effect(() => child.connection.fetch.register({
        path: ROSTER_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: () => {
          try {
            const now = Date.now()
            if (rosterCache.body !== null && now - rosterCache.at < ROSTER_CACHE_MS) {
              return Response.json(rosterCache.body)
            }
            // readRoster treats a missing file as an empty roster, so no error
            // path is needed for "never registered anything yet".
            const body = { ok: true, records: rosterRows(cfgFor().rosterPath) }
            rosterCache = { at: now, body }
            return Response.json(body)
          } catch (error) {
            return Response.json({ ok: false, error: String(error?.message ?? error) }, { status: 500 })
          }
        },
      }), 'team-dispatch: roster route')
      ctx.logger?.info?.('%s roster route registered at %s', TAG, ROSTER_ROUTE)
    })
  } catch (error) {
    ctx.logger?.warn?.('%s roster route not registered: %s', TAG, String(error?.message ?? error))
  }

  // ---------------------------------------------------------------------
  // Gate hook: the one place a tool call can be refused.
  // ---------------------------------------------------------------------
  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      const tool = toolName(exec)
      const key = sessionKey(exec?.agent)
      // The per-conversation dispatch switch is the first thing consulted: when
      // it is off, none of the four gates may fire, or the switch would be a lie.
      // This is a read of the same config layer, not a new gate.
      //
      // The switch and the settings are asked on the *conversation* the work
      // belongs to, not on the agent's bare UUID: a subagent has no entry of its
      // own, so asking its own id is how a session that is switched off still
      // gets gated. `key` stays the agent's own id below, because the snapshot
      // (turn counters, board state) really is per session.
      if (!dispatchOn(rawConfig, switchKeyOf(exec?.agent))) return next()

      const live = cfgForAgent(exec?.agent)
      if (!live.enabled) return next()

      const snap = store.snapshotFor(key)
      const args = readArguments(exec)
      // Same reason as in pre-step, and this is the call that matters most: on a
      // resumed session the first thing the model may do is spawn, and denying
      // it for "no task record" when the log has one would be a false refusal.
      replaySession(snap, exec?.agent?.session)

      // Reuse is the case `followMainModel` exists for: an agent that already
      // exists keeps the route it was created with, so the alignment has to be
      // redone on the call that hands it work. Only calls that name a teammate
      // (`args.agent`) qualify — a spawn builds a route from scratch.
      if (live.followMainModel !== false) {
        await alignRoute(exec, args, { session: key, turn: snap.turn, step: exec?.step })
      }

      if (SPAWN_TOOLS.has(tool)) {
        // A session with Team mode off has no board tools at all, so demanding
        // one would be unsatisfiable. Two independent proofs of absence: a known
        // step admission without the board tool, or a prior board call that came
        // back "unknown tool" in this session.
        const admission = toolAdmitted(exec, BOARD_CREATE)
        const boardAvailable = !snap.boardMissing && !(admission.known && !admission.admitted)
        // Gate 5 needs candidates before it can decide whether reuse was even
        // possible. Reading them here rather than asking the model to keeps the
        // gate honest: the roster is consulted on every spawn, and the model is
        // only refused when a genuine overlap exists. This read does not stamp
        // rosterMatchTurn — that stamp means "the model looked", which is what
        // the gate is asking for; the plugin looking on its behalf would make
        // the gate pass itself.
        const spawnText = typeof args.description === 'string' && args.description.trim() !== ''
          ? args.description
          : typeof args.prompt === 'string' ? args.prompt.slice(0, 300) : ''
        const reuseCandidates = live.reusePolicy === 'new' || spawnText === ''
          ? []
          : roster.match(spawnText, 5).records
        const decision = decideSpawn({
          snap,
          cfg: live,
          tool,
          owner: typeof args.name === 'string' ? args.name : undefined,
          boardAvailable,
          roster: reuseCandidates,
        })
        // Only a call that actually went out counts as a dispatch. A denied one
        // did not put anyone to work, and counting it would suppress the
        // "tasks left open" reminder for the rest of the turn.
        if (decision.kind !== 'deny') snap.lastSpawnTurn = snap.turn
        if (decision.kind === 'deny') {
          // `warn` mode never blocks: it records what would have been refused,
          // which is how the user measures the rule before trusting it.
          if (live.mode === 'warn') {
            ledger({
              session: key, turn: snap.turn, step: exec?.step, event: 'deny', mode: 'warn',
              tool, taskBoard: taskStats(snap).created, code: decision.code, reason: decision.reason,
            })
            return next()
          }
          snap.denied += 1
          snap.deniedInTurn += 1
          ledger({
            session: key, turn: snap.turn, step: exec?.step, event: 'deny',
            tool, taskBoard: taskStats(snap).created, code: decision.code, reason: decision.reason,
          })
          return { kind: 'deny', reason: decision.reason, info: { code: decision.code } }
        }
        ledger({
          session: key, turn: snap.turn, step: exec?.step, event: decision.event,
          tool, taskBoard: taskStats(snap).created, owner: decision.owner, reason: decision.reason,
          ...decision.kind === 'allow-over-cap' ? { code: 'TEAM_DENY_CAP_REACHED' } : {},
        })
        return next()
      }

      if (tool === BOARD_CREATE) {
        const decision = decideTaskCreate({ args })
        if (decision.kind === 'deny') {
          if (live.mode === 'warn') {
            ledger({
              session: key, turn: snap.turn, step: exec?.step, event: 'deny', mode: 'warn',
              tool, taskBoard: taskStats(snap).created, code: decision.info.code, reason: decision.reason,
            })
            return next()
          }
          ledger({
            session: key, turn: snap.turn, step: exec?.step, event: 'deny',
            tool, taskBoard: taskStats(snap).created, code: decision.info.code, reason: decision.reason,
          })
          return { kind: 'deny', reason: decision.reason, info: decision.info }
        }
        return next()
      }

      if (tool === BOARD_UPDATE) {
        const decision = decideTaskUpdate({ args })
        if (decision.kind === 'deny') {
          if (live.mode === 'warn') {
            ledger({
              session: key, turn: snap.turn, step: exec?.step, event: 'deny', mode: 'warn',
              tool, taskBoard: taskStats(snap).created, code: decision.info.code, reason: decision.reason,
            })
            return next()
          }
          ledger({
            session: key, turn: snap.turn, step: exec?.step, event: 'deny',
            tool, taskBoard: taskStats(snap).created, code: decision.info.code, reason: decision.reason,
          })
          return { kind: 'deny', reason: decision.reason, info: decision.info }
        }
        return next()
      }

      return next()
    } catch (error) {
      // A guard bug must never block a call it does not understand.
      ctx.logger?.warn?.('%s pre-execute skipped: %s', TAG, String(error?.message ?? error))
      return next()
    }
  })

  // ---------------------------------------------------------------------
  // Observation hook: accumulate the board's own numbers from its results, and
  // note that a spawn came back so the next step can ask for a re-dispatch.
  // ---------------------------------------------------------------------
  ctx.on('tools/post-execute', async (exec, result, next) => {
    try {
      const tool = toolName(exec)
      const key = sessionKey(exec?.agent)
      if (!dispatchOn(rawConfig, switchKeyOf(exec?.agent))) return next()
      const live = cfgForAgent(exec?.agent)
      if (!live.enabled) return next()

      const snap = store.snapshotFor(key)

      // A board call that fails as "unknown tool" is the other proof that the
      // board is not mounted in this session (Team mode off). Remember it, so
      // the spawn gate stops demanding a tool that cannot be called.
      if ((tool === BOARD_CREATE || tool === BOARD_UPDATE || tool === 'team_task_list' || tool === 'team_task_get')
        && looksLikeUnknownTool(result)) {
        snap.boardMissing = true
        ledger({
          session: key, turn: snap.turn, event: 'board_missing',
          tool, taskBoard: taskStats(snap).created, reason: 'unknown-tool',
        })
        return next()
      }

      // 派发前检查的回读落戳。读了不算，四项全过才算——所以 ok 是按
      // preflightProblems 的结果算的，不是按「读到东西了」算的。
      // 没开这个开关就不落戳：关掉等于不检查，留个戳反而会让闸门以为检查过了。
      if (tool === 'team_task_get' && live.preflightCheck === true) {
        const detail = readTaskDetail(result)
        const problems = preflightProblems(detail)
        const taskId = detail && typeof detail.id === 'string'
          ? detail.id
          : String(readArguments(exec).task_id ?? '')
        notePreflight(snap, problems.length === 0, taskId)
        ledger({
          session: key, turn: snap.turn, event: 'preflight',
          tool, taskBoard: taskStats(snap).created, reason: taskId,
          ok: problems.length === 0,
          problems: problems.length,
        })
      }

      if (tool === BOARD_CREATE) {
        const view = readTaskView(result)
        // A result that cannot be parsed simply contributes nothing: a ledger
        // line is worth less than the step it would break.
        if (view) {
          noteTask(snap, view)
          snap.lastBoardTurn = snap.turn
          ledger({
            session: key, turn: snap.turn, event: 'task_created',
            tool, taskBoard: taskStats(snap).created, reason: view.id,
          })
        }
      } else if (tool === BOARD_UPDATE) {
        const view = readTaskView(result)
        const action = readArguments(exec).action
        if (view) {
          const before = snap.tasks.get(view.id)
          noteTask(snap, view)
          if (view.status === 'completed' && action === 'complete' && (!before || before.status !== 'completed')) {
            snap.lastBoardTurn = snap.turn
            // Completing does not remove the row, so queue it for the reminder.
            // The action stays `complete` in the log: rewriting it into `delete`
            // would zero out `taskStats().completed` and take the audit trail
            // with it. The model is asked to delete; it is never overruled.
            const completedId = view.id !== '' ? view.id : String(readArguments(exec).task_id ?? '')
            if (live.autoPurgeCompleted && live.purgeTiming !== 'off' && completedId !== '') {
              notePurge(snap, completedId)
              if (live.purgeArchive) {
                ledger({
                  session: key, turn: snap.turn, event: 'purge:archived',
                  tool, taskBoard: taskStats(snap).created, reason: completedId,
                  subject: snap.tasks.get(completedId)?.subject,
                })
              }
            }
            ledger({
              session: key, turn: snap.turn, event: 'task_completed',
              tool, taskBoard: taskStats(snap).created, reason: view.id,
            })
          } else if (action === 'claim') {
            // The view sometimes omits the id on a mutation result; the call's
            // own arguments always carry it.
            const taskId = view.id !== '' ? view.id : String(readArguments(exec).task_id ?? '')
            if (taskId !== '' && !snap.claimed.has(taskId)) {
              snap.claimed.add(taskId)
              ledger({
                session: key, turn: snap.turn, event: 'task_claimed',
                tool, taskBoard: taskStats(snap).created, owner: taskId,
              })
            }
          } else if (action === 'delete') {
            // Deleted is the answer the reminder was asking for.
            clearPurge(snap, view.id !== '' ? view.id : String(readArguments(exec).task_id ?? ''))
          }
        }
      } else if (SPAWN_TOOLS.has(tool)) {
        spawnResultTurn.set(key, snap.turn)
        // What the dispatch *asked* for. The host deep-freezes a call's arguments
        // before the gate runs, so neither the route nor the prompt can be
        // rewritten from here; the honest record is the request, and the protocol
        // addendum is what tells the lead to put it in the prompt itself.
        const args = readArguments(exec)
        const owner = typeof args.name === 'string' ? args.name : undefined
        const route = agentRouteFor(rawConfig, key, owner) ?? {
          model: live.subagentModel,
          reasoning: live.subagentReasoning,
        }
        ledger({
          session: key, turn: snap.turn, event: 'dispatch',
          tool, taskBoard: taskStats(snap).created, owner,
          requestedModel: route.model, requestedReasoning: route.reasoning,
          followMainModel: live.followMainModel !== false,
          goalMode: live.subagentGoalMode === true,
          meaningfulSubject: live.meaningfulSubject !== false,
          dispatchMode: dispatchModeFor(rawConfig, key),
        })
      }

      return next()
    } catch (error) {
      ctx.logger?.warn?.('%s post-execute observation skipped: %s', TAG, String(error?.message ?? error))
      return next()
    }
  })

  // ---------------------------------------------------------------------
  // Session events: one fact the tool hooks cannot see. The board tools exist
  // only while the session's Team mode is on, and the toggle is a session event,
  // so this is the only place that can learn "the board is off" before a call.
  // ---------------------------------------------------------------------
  ctx.on('session/event', (session, event) => {
    try {
      const key = sessionKey({ session })
      if (!dispatchOn(rawConfig, switchKeyOf({ session }))) return
      const live = cfgForAgent({ session })
      if (!live.enabled) return
      if (!event || typeof event !== 'object') return
      const snap = store.snapshotFor(key)
      // `team/mode` is the only reliable "board tools exist" signal; it is also
      // what the replay reads, so live and replayed state agree.
      applyTeamEvent(snap, event)
    } catch {
      // An observer must never break the session it observes.
    }
  })

  // 名字是尽力而为：run end 到达时子代理可能已经拆掉了，取不到就退回短 id。
  const childLabelOf = (childId) => {
    try {
      const target = ctx.get('agents')?.get(childId)
      const self = target ? ctx.get('subagents')?.namesOf(target)?.self : undefined
      if (typeof self === 'string' && self !== '') return self
    } catch {
      // Fall through to the id.
    }
    return ''
  }

  // ---------------------------------------------------------------------
  // Interrupted children. `resumeInterrupted` used to be advice in the prompt,
  // and advice is exactly what a model skips when it is already deep in a task.
  // The run-end event is the only place the host says a run stopped and why, so
  // the reminder that asks for a `send_message` rescue has to start here.
  //
  // No message is delivered from this hook. It queues one note for the next
  // step, which is the right shape: the parent decides whether the child is
  // worth resuming, and a child that keeps dying gets exactly one note.
  // ---------------------------------------------------------------------
  ctx.on('subagent/end', (info) => {
    try {
      if (!info || typeof info.id !== 'string' || info.id === '') return
      const parentId = typeof info.parentSessionId === 'string' ? info.parentSessionId : ''
      if (parentId === '') return
      const key = sessionKey({ session: parentId })
      if (!dispatchOn(rawConfig, switchKeyOf({ session: parentId }))) return
      const live = cfgForAgent({ session: parentId })
      if (!live.enabled) return
      const snap = store.snapshotFor(key)
      // Counted before the rescue gate on purpose: a child finishing is a report
      // the parent owes an answer to, and that stays true when rescue is off.
      // Counting after the gate is what left the receipt saying "you spoke".
      snap.replySeq += 1
      if (live.resumeInterrupted === false) return
      // `completed` is the one reason that needs no rescue. Checked on a real
      // string so an unknown reason still gets the note — silence is worse.
      if (info.stopReason === 'completed') return
      if (resumeAlreadyNotified(snap, info.id)) return
      noteResumeInterrupted(snap, {
        id: info.id,
        stopReason: info.stopReason,
        label: childLabelOf(info.id),
      })
      ledger({
        session: key, turn: snap.turn, event: 'resume',
        reason: info.id, stopReason: info.stopReason, child: info.id,
      })
    } catch (error) {
      ctx.logger?.warn?.('%s run-end hook skipped: %s', TAG, String(error?.message ?? error))
    }
  })

  // ---------------------------------------------------------------------
  // Step hook: advance the turn, and speak only when something is owed.
  // ---------------------------------------------------------------------
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (!decision || decision.kind !== 'enter') return decision
    try {
      const key = sessionKey(payload?.agent)
      const live = cfgForAgent(payload?.agent)
      if (!live.enabled) return decision
      // The dispatch switch governs the gates and the reminders, not whether the
      // plugin exists. The presence receipt below sits outside this flag on
      // purpose: if you installed the plugin, the protocol is in the prompt and
      // you are entitled to see it — being told it is off is information, not
      // noise. So the flag reaches the three reminder blocks, nothing else.
      const dispatch = dispatchOn(rawConfig, switchKeyOf(payload?.agent))

      const snap = store.snapshotFor(key)
      // A resumed session is a new process with an empty snapshot. Its own log
      // is the only record that tasks already exist, so replay it before the
      // turn counter moves.
      replaySession(snap, payload?.agent?.session)
      // The queue lives in memory, so a resumed session starts without one even
      // though its board still has completed rows. Seeding from the replayed
      // board is what keeps the setting's promise across a restart.
      if (live.autoPurgeCompleted && live.purgeTiming !== 'off') seedPurgeFromBoard(snap)
      // The host hands us the live turn index; counting user messages instead
      // reads the batch from *before* the message that triggered this step, so
      // a message the user types mid-run never moved the counter and the
      // "you spoke" receipt never fired. Counting stays as the fallback for
      // payloads that predate the field.
      const turnNow = Number.isFinite(payload?.turn) ? payload.turn : countTurns(payload?.messages)
      enterTurn(snap, turnNow)

      // A subagent keeps the route it was created with, so a conversation that
      // switches models leaves every child it already has on the old one for
      // the rest of its life. This is the child's own step — the last moment
      // before its next request is prepared — so aligning here is what makes
      // "the next task it receives" follow the main conversation. The main
      // conversation is skipped by the parent check: its route is the target,
      // not a follower.
      if (live.followMainModel !== false && parentSessionOf(payload?.agent) !== undefined) {
        await alignSelfRoute(payload?.agent, { session: key, turn: snap.turn, step: payload?.step })
      }

      const notices = []

      // Gate 4: open tasks with nothing new dispatched. Capped at two per
      // session so it stays a correction, not background noise.
      if (dispatch && live.litterNudges) {
        const text = litterNudge({ snap })
        if (text !== '') {
          snap.litterNudges += 1
          snap.litterNudgedTurn = snap.turn
          notices.push(createNoticeMessage(text, CODE.LITTER_NUDGE))
          ledger({
            session: key, turn: snap.turn, event: 'nudge',
            tool: 'agent/pre-step', taskBoard: taskStats(snap).created, code: CODE.LITTER_NUDGE,
            reason: `open=${taskStats(snap).open} created=${taskStats(snap).created} nudge=${snap.litterNudges}`,
          })
        }
      }

      // Dispatch stance drift is not a notice: the stance lives in the protocol
      // addendum, which is re-assembled on every request. Adding a fifth message
      // channel here would also change what the existing smoke assertions count,
      // and a stance is an agreement rather than a precondition.

      // A result came back and no new work went out this turn.
      const resultTurn = spawnResultTurn.get(key)
      // The spawn tool returns as soon as the teammate starts, so a result that
      // lands in the step that dispatched says nothing about work coming back.
      // `lastSpawnTurn` is only written when the dispatch was actually allowed,
      // so the guard below skips exactly that step.
      if (resultTurn !== undefined && resultTurn === snap.turn && snap.redispatchNudgedTurn !== snap.turn) {
        const justDispatched = snap.lastSpawnTurn === snap.turn
        const boardChanged = snap.lastBoardTurn === snap.turn
        if (dispatch && live.redispatchNudge && !boardChanged && !justDispatched) {
          snap.redispatchNudgedTurn = snap.turn
          notices.push(createNoticeMessage(redispatchNudge(), 'team-dispatch: redispatch after a teammate result'))
          ledger({
            session: key, turn: snap.turn, event: 'nudge',
            tool: 'agent/pre-step', taskBoard: taskStats(snap).created, code: CODE.REDISPATCH_NUDGE,
            reason: `lastSpawnTurn=${snap.lastSpawnTurn}`,
          })
        }
      }

      // Completed-but-still-on-the-board tasks. Runs after the litter reminder
      // on purpose: litter is about work not done, purge is about bookkeeping
      // after work is done, so if only one fits the reader needs the first.
      const purge = dispatch ? purgeNudge({ snap, cfg: live }) : null
      if (purge !== null && purge.text !== '') {
        snap.purgeNudgedTurn = snap.turn
        const nudged = snap.purgeNudged instanceof Map ? snap.purgeNudged : new Map()
        for (const id of purge.ids) nudged.set(id, (nudged.get(id) ?? 0) + 1)
        snap.purgeNudged = nudged
        notices.push(createNoticeMessage(purge.text, CODE.PURGE_NUDGE))
        ledger({
          session: key, turn: snap.turn, event: 'nudge',
          tool: 'agent/pre-step', taskBoard: taskStats(snap).created, code: CODE.PURGE_NUDGE,
          reason: purge.ids.join(','),
        })
      }
      // A task that was asked about `purgeNudgeLimit` times and is still there
      // is not going to be deleted. Say so once in the ledger and stop asking:
      // a reminder nobody acts on is just noise in the context window.
      if (purge !== null && purge.gaveUp.length > 0) {
        for (const id of purge.gaveUp) {
          clearPurge(snap, id)
          snap.purgeGaveUp += 1
          ledger({
            session: key, turn: snap.turn, event: 'purge:unfulfilled',
            tool: 'agent/pre-step', taskBoard: taskStats(snap).created, reason: id,
          })
        }
      }

      // Mid-turn, not turn-start. The protocol is assembled once per request, so
      // a turn that runs for twenty steps is still reading the text it started
      // with; if the plan changed halfway through, nothing in that text says so.
      // This is the only place that speaks up inside a turn.
      //
      // Two things are worth saying, not one. "You haven't dispatched" was the
      // only case at first, and that left the more common failure uncovered: a
      // model that dispatches once at step 3 and then spends the next fifteen
      // steps doing the rest itself, which is the serial fallback the whole
      // plugin exists to prevent. So the reminder keeps firing either way and
      // only the sentence changes — nudge now, or keep going after the result.
      //
      // Repeat, don't fire once: a turn that keeps going after step 6 goes quiet
      // again, which is exactly the state this reminder exists to end.
      // `recheckStep` holds the step of the last reminder in this turn, so
      // 6, 12, 18… each get one; a new turn starts counting from 0. Every step
      // would be worse than useless — a reminder that is always on screen stops
      // being read, and it would crowd out the tool results it sits next to.
      const recheckAt = Number.isFinite(payload?.step) ? payload.step : 0
      const lastRecheck = snap.recheckTurn === snap.turn ? snap.recheckStep : 0
      // A declared serial run is an answer, not a silence. Once the model has said
      // so — for this turn or the whole session — the reminder has nothing left to
      // ask for, and repeating it would train the model to ignore this line.
      const declared = snap.soloAck !== null && snap.soloAck !== undefined
      if (dispatch && !declared && recheckAt >= RECHECK_STEP && recheckAt - lastRecheck >= RECHECK_STEP) {
        snap.recheckTurn = snap.turn
        snap.recheckStep = recheckAt
        const open = taskStats(snap).open
        const dispatched = snap.lastSpawnTurn === snap.turn
        notices.push(createNoticeMessage(
          dispatched
            ? `这一轮已经走了 ${payload.step} 步，子代理派出去了。连续派发不是派一次就完：拿到一个结果就判定它、把剩下的活重新差分、能并行的立刻派下一批；队友回报之后这一步如果没有新派发，说明你把并行又收回成串行了。剩下的活如果确实都在同一条依赖链上、或者要改同一批文件、或者共用同一个外部状态，用 team_serial_ack 声明一句，那也算交代清楚。如果你确实在收尾汇总、剩下的活没有能并行的，也用它说一句「剩下的我自己收」，别一声不响地连着走十几步。`
            : `这一轮已经走了 ${payload.step} 步，还没有派出子代理。协议里的连续派发讲的是拿到结果或接到新要求就重新差分再派：如果剩下的活确实能并行，现在就 team_task_create + subagent；如果是同一条依赖链、同一批文件、共用同一个外部状态，用 team_serial_ack 声明一句，别沉默地一个人做完。正在收尾汇总、确实没有能并行的活，也用它说一句。`,
          dispatched
            ? `连续派发 · 第 ${payload.step} 步派过之后还在跑`
            : `连续派发 · 第 ${payload.step} 步还没派发`
        ))
        ledger({
          session: key, turn: snap.turn, event: 'nudge',
          tool: 'agent/pre-step', taskBoard: taskStats(snap).created, code: CODE.RECHECK_NUDGE,
          reason: `step=${payload.step} open=${open} dispatched=${dispatched}`,
        })
      }

      // A child that died is the one thing the parent cannot see: the run ended
      // outside its own turn, so nothing in the conversation says it stopped.
      // Drained here rather than in the run-end hook because only a step can
      // deliver a message. Placed after the three reminders above and before
      // the receipt, so the ordering the panel relies on does not move.
      for (const entry of takeResumePending(snap)) {
        notices.push(createNoticeMessage(resumeText(entry), 'team-dispatch: resume interrupted child'))
      }

      // Last on purpose. The three blocks above are about work that is owed, and
      // a reader who only skims the first line has to see those first; this one
      // is a receipt for a section that never shows up in the panel. One per
      // turn, because most steps are a single tool call. Unconditional on the
      // dispatch switch (see `dispatch` above): the section is in the prompt
      // either way, and when it is empty the receipt says so.
      // When the receipt fires, and why.
      //
      // The first version keyed on the turn alone, so a conversation that changed
      // its settings mid-turn, or got a subagent report back, kept reading the
      // text assembled before the change. The user's rule is blunt: settings
      // changed → inject, they spoke → inject, a teammate reported → inject. Four
      // stamps, checked in that order, and the opening sentence says which one
      // fired so the reader can tell a re-injection from a repeat.
      const mode = dispatchModeFor(rawConfig, key)
      // Everything the receipt quotes. Stringified rather than compared field by
      // field because the point is "did anything the reader is about to be told
      // change", and that set is exactly the fields the sentence names.
      const settingsSig = JSON.stringify([
        dispatch, mode, live.reusePolicy, live.redispatchNudge, live.resumeInterrupted,
        live.preflightCheck, live.meaningfulSubject, live.maxBlockedPerTurn,
        live.autoPurgeCompleted, live.purgeTiming,
      ])
      const userSig = userSigOf(payload?.messages)
      let presenceWhy = ''
      // Set when the report branch is the one that fired, even if the dispatch
      // flip later renames the wording: the report is still spent.
      let replyOwed = false
      if (snap.presenceSettings === '') presenceWhy = 'turn'
      else if (snap.presenceSettings !== settingsSig) presenceWhy = 'settings'
      // 顺序是刻意的：设置变了要立刻重装（人正在调参），回报是事实（该派活了），
      // 插话是兜底。同一 turn 里两件都成立时，先播报「回报」那条动作指令。
      // 比计数器而不是比 turn 号，理由见 state.js 里 replySeq 那几行。
      else if (snap.replySeq > snap.replySeen) { presenceWhy = 'reply'; replyOwed = true }
      // 两条路都算插话：turn 动了（真插话的 messages 是上一步的批次，里面还没有
      // 刚打的那句），或者消息本身换了（turn 被宿主钉死时只剩这一条能走）。
      else if (snap.presenceTurn !== snap.turn || (userSig !== '' && userSig !== snap.presenceUserSig)) presenceWhy = 'user'
      if (presenceWhy !== '') {
        // The dispatch flip gets its own wording: it changes what the whole
        // paragraph means, and "协议已按新配置重新装配" reads as a tweak.
        const flipped = snap.presenceSettings !== '' && snap.presenceDispatch !== dispatch
        if (flipped) presenceWhy = dispatch ? 'open' : 'close'
        snap.presenceTurn = snap.turn
        snap.presenceSettings = settingsSig
        snap.presenceDispatch = dispatch
        // Only the stamp that fired moves. Writing all of them here is what made
        // the first "turn" receipt swallow the very next subagent report: the
        // report check then saw its own stamp already at this turn and stayed
        // quiet, so the one trigger the user asked for never fired.
        if (replyOwed) snap.replySeen = snap.replySeq
        // 首轮走 turn 的时候顺手记下当时看到的指纹，否则下一轮同一条消息会被
        // 当成「你插了话」再报一次。只有 user 和首轮 turn 写这一格。
        if (presenceWhy === 'turn' && snap.presenceUserSig === '') snap.presenceUserSig = userSig
        if (presenceWhy === 'user') snap.presenceUserSig = userSig
        notices.push(presenceNotice(live, mode, dispatch, presenceWhy))
        ledger({
          session: key, turn: snap.turn, event: 'nudge',
          tool: 'agent/pre-step', taskBoard: taskStats(snap).created,
          code: CODE.PRESENCE, reason: presenceWhy,
        })
      }

      if (notices.length === 0) return decision
      return { ...decision, messages: insertAfterClaimed(decision.messages, payload?.messages, notices) }
    } catch (error) {
      // Never let a reminder change the step it was meant to help.
      ctx.logger?.warn?.('%s pre-step notices skipped: %s', TAG, String(error?.message ?? error))
      return decision
    }
  })

  ctx.logger?.info?.('%s mounted (mode=%s, roster=%s)', TAG, config.mode, config.rosterPath)
}

export const __internals = Object.freeze({
  CODE,
  SERIAL_REASON_CODES,
  resolveConfig,
  insertAfterClaimed,
  createNoticeMessage,
  isHumanMessage,
  TOOL_NAMES,
  decideSerialAck,
})
