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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  CODE,
  PROTOCOL_ORDER,
  PROTOCOL_SECTION,
  SERIAL_REASON_CODES,
  buildDispatchAddendum,
  buildProtocolText,
  subagentSection,
} from './src/protocol.js'
import {
  DEFAULTS,
  DEFAULT_BACKUP,
  DEFAULT_METRICS,
  DEFAULT_REQUIREMENTS,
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
  noteChildStart,
  noteChildEnd,
  takeStaleChildren,
  forgetStaleChild,
  applyChildActivity,
  runningChildren,
  deliverBudget,
  noteDeliverBlocked,
  toolAdmitted,
  toolName,
  noteSpawn,
  countDispatches,
  dispatchOwners,
  noteReuseWake,
  noteWoke,
  noteDirectionPending,
} from './src/state.js'
import {
  BOARD_CREATE,
  BOARD_UPDATE,
  POLL_TOOLS,
  SPAWN_TOOLS,
  decideSerialAck,
  decideSpawn,
  decidePoll,
  decideTaskCreate,
  decideTaskUpdate,
  noteRequirementSeeded,
  litterNudge,
  coldStartNudge,
  purgeNudge,
  redispatchNudge,
} from './src/guard.js'
import { createRoster, rosterRows } from './src/roster.js'
import { TOOL_NAMES, buildTools } from './src/tools.js'
import { backgroundItems, emptyBook, encodeBook, moveRequirement, notesPath, openNeeds, openRequirements, parseBook, removeDoneRequirements, requirementPath, requirementStats } from './src/requirements.js'
import { decideDeliver, deliverObjection, deliverSignature, requirementRow } from './src/deliver.js'

const TAG = '[team-dispatch]'

// Steps into a turn before asking why nothing has been dispatched. Low enough to
// catch a turn that went solo, high enough that a normal investigation clears it.
const RECHECK_STEP = 6

export const name = 'team-dispatch'

export const inject = ['tools', 'systemPrompt']

/** Where the panel reads "what is this agent doing now". */
const ROSTER_ROUTE = '/api/team-dispatch/roster'

/** 用户要求清单的只读通道：面板读它，跟任务板是两份账。 */
const REQUIREMENTS_ROUTE = '/api/team-dispatch/requirements'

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
/**
 * 这一次 team_requirement 调用到底写成了没有。
 *
 * 只认 ok === true：失败的结果也带 ok:false，把它当成功就等于闸门自己骗自己。
 * 结果形状按宿主那几种兜一遍，读不出来就当没写成——宁可多拦一次。
 *
 * @param {unknown} result - the `tools/post-execute` result.
 * @returns {boolean}
 */
function requirementWritten (result) {
  if (!result || typeof result !== 'object' || result.isError === true) return false
  const candidates = [result.structured, result.value, result.output]
  const content = Array.isArray(result.content) ? result.content : []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (typeof block.text === 'string' && block.text.trim() !== '') {
      try {
        candidates.push(JSON.parse(block.text))
      } catch {
        // 不是 JSON 就没什么可读的
      }
    }
    if (block.json !== undefined) candidates.push(block.json)
  }
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && candidate.ok === true) return true
  }
  return false
}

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
          '工作模式: enforce 拒绝不合规的派发；warn 只记账不拒绝（用于观察）。',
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
      rescueAttempts: z.number().default(DEFAULTS.rescueAttempts).min(1).max(5).volatile().description(
        '救子代理的次数 / How many times to message a stopped subagent before taking the work back. 1 表示发一条没动静就接手，5 表示多给几轮机会。只在上一个开关打开时有用。',
      ),
      deliverGate: z.boolean().default(DEFAULTS.deliverGate).volatile().description(
        '没干完不许收尾 / Refuse to close the turn while the requirement list still has open items. 打开后模型想说「都做完了」时会被顶回去再跑一步，直到清单清空。子代理还在跑不拦——结束这一轮就是等它，宿主会把结果作为新消息送进来。关掉等于不拦。',
      ),
      pollGuard: z.boolean().default(DEFAULTS.pollGuard).volatile().description(
        '不许轮询子代理状态 / Block wait_agent and list_agents while a subagent is still running. 打开后等子代理时反复查状态会被拒（错误码 TEAM_POLL_BLOCKED）：等它结束是被动的，它的结果会自己送进来，反复查只会一次次超时烧钱。没有子代理在跑时照常放行。',
      ),
      preflightCheck: z.boolean().default(DEFAULTS.preflightCheck).volatile().description(
        '派发前先检查 / Read the task back and recheck it before a dispatch. 打开后 spawn 前必须先 team_task_get 把任务读回来，四项全过才放行：任务还开着、write_scopes 写了、description 写清了验收标准、blocked_by 为空。关掉等于不检查，直接派。',
      ),
      requirementGate: z.boolean().default(DEFAULTS.requirementGate).volatile().description(
        '先梳理需求再开工 / Block team_task_create and spawn until the requirement list has been written once with team_requirement action=sync. 打开后没写过清单就建任务或派发会被拒，错误码 TEAM_REQUIREMENTS_REQUIRED；关掉等于不拦。',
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
      showIdleSubagents: z.boolean().default(DEFAULTS.showIdleSubagents).volatile().description(
        '子代理表显示未运行的 / List every subagent, including the ones that already settled. 关着只列在跑的。',
      ),
      purgeArchive: z.boolean().default(DEFAULTS.purgeArchive).volatile().description(
        '删前留档 / Write the full task record to the ledger before it is deleted, so the audit trail survives.',
      ),
      // ---- group 5: 用户要求清单 ----------------------------------------
      requirementTracking: z.boolean().default(DEFAULTS.requirementTracking).volatile().description(
        '记用户要求清单 / Track what the user asked for across the conversation. 打开才会读写清单、才会往 prompt 里注入。',
      ),
      requirementNudge: z.boolean().default(DEFAULTS.requirementNudge).volatile().description(
        '清单没做完时每轮提醒 / Remind once per turn while the list still has open items. 关掉只是不催，清单照样注入。',
      ),
      autoPurgeRequirements: z.boolean().default(DEFAULTS.autoPurgeRequirements).volatile().description(
        '自动清理已做完的需求 / Drop finished requirements from the list. 关掉就一直留着，只能手动删。',
      ),
      requirementPurgeTiming: z.string().default(DEFAULTS.requirementPurgeTiming).volatile().description(
        '需求清单清理时机 / When to purge: off 不清理；next-turn 下一轮开始时清；immediate 做完那一步立刻清。',
      ),
      showCompletedRequirements: z.boolean().default(DEFAULTS.showCompletedRequirements).volatile().description(
        '面板里显示已做完的需求 / Keep done items visible in the panel. 关掉只显示没做完的。',
      ),
      requirementDir: z.string().default(DEFAULT_REQUIREMENTS).volatile().description(
        '需求清单目录 / Where the per-session requirement files live.',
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
 * @param {number} [attempts] - 救几次才放弃，跟设置里那个数字走。
 * @returns {string}
 */
function resumeText (entry, attempts) {
  const id = String(entry && entry.id !== undefined ? entry.id : '')
  const label = entry && typeof entry.label === 'string' && entry.label !== '' ? entry.label : ''
  const why = STOP_REASONS[entry && entry.stopReason] ?? `停了（${entry && entry.stopReason ? entry.stopReason : 'unknown'}）`
  const who = label !== '' && label !== id ? `${label}（${id}）` : id
  const tries = Number.isFinite(attempts) && attempts >= 1 ? Math.floor(attempts) : 2
  const tail = tries >= 2
    ? `连发 ${tries} 次都救不回来，才由主对话接手。`
    : '发过一条没动静就由主对话接手。'
  return `子代理 ${who} ${why}。它手里的上下文还在，先 send_message 叫它接着走：说清上次之后发生了什么、卡在哪、下一步做什么，比重新开一个快得多。${tail}走不通就在台账里留个记号，别无限重试。`
}

/**
 * 「面板上还在转，其实已经停了」那一条。
 *
 * 这不是中断救援，救援是 `subagent/end` 报上来的，有 stopReason 可说。
 * 这一条说的是另一种情况：run-end 事件根本没送到，或者送了但被别的路径吞了，
 * 于是面板还挂着「运行中」，而宿主那边这个子代理早就不是 running 了。
 * 主对话看不到这个差异——它能看到的只有面板，而面板正是错的那一方。
 *
 * 所以话得说死：去核实，别接着等。真活着就继续等，死了就走救援或者接手。
 *
 * @param {{id: string, label: string, activity: string}[]} stale - 核对出来的子代理。
 * @returns {string}
 */
function staleText (stale) {
  const who = stale.map((entry) => {
    const id = String(entry && entry.id !== undefined ? entry.id : '')
    const label = entry && typeof entry.label === 'string' && entry.label !== '' ? entry.label : ''
    return label !== '' && label !== id ? `${label}（${id}）` : id
  }).filter((name) => name !== '').join('、')
  if (who === '') return ''
  return `面板上还挂着「运行中」的子代理 ${who}，宿主报的活动状态已经不是 running 了——它很可能已经停了，只是结束事件没送到主对话。先核实：list_agents 看一遍，还活着就继续等它；真停了就按中断处理，send_message 带上「上次之后发生了什么 / 卡在哪 / 下一步做什么」把它救回来，救不回来再由你接手。别对着一个已经死掉的队友空等。`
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
 * 最后一条真人消息的正文。content 既可能是字符串，也可能是 text 块数组。
 *
 * @param {unknown} messages - payload.messages。
 * @returns {string} 正文，没有用户消息时是空串。
 */
function lastHumanText (messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message || typeof message !== 'object') continue
    if (!isHumanMessage(message)) continue
    const content = message.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
      .filter((block) => block && typeof block === 'object' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
  }
  return ''
}

// 明确的续接语。「继续」这句话不带新要求，以前每一条真人消息都算插话，
// 模型为了解锁只能把它当需求记一条，清单上就多一行「继续」——用户看到的是
// 「我又没说什么，怎么清单里多了一条」。只认这份白名单，拿不准的一律当有要求：
// 判错的方向是「多记一条」，不是「漏记一条」。
const BARE_CONTINUATIONS = new Set([
  '继续', '继续吧', '继续做', '继续干', '接着', '接着做', '接着来', '往下', '往下做', '往下走',
  '好', '好的', '好滴', '行', '可以', '嗯', '嗯嗯', '收到', '知道了', '对的', '是的', '没问题',
  'ok', 'okay', 'go', 'goon', 'continue', 'next', 'nextstep',
])

/**
 * 这条用户消息是不是「只是叫我继续」。
 *
 * @param {unknown} messages - payload.messages。
 * @returns {boolean} true 表示不带新要求，不该逼模型往清单里写一条。
 */
function isBareContinuation (messages) {
  const text = lastHumanText(messages).trim().toLowerCase()
  if (text === '') return false
  const bare = text.replace(/[\s。，、！？.,!?~…·]+/gu, '')
  if (bare === '' || bare.length > 8) return false
  return BARE_CONTINUATIONS.has(bare)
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
function presenceNotice (live, mode, dispatch = true, why = 'turn', book = undefined) {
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
    : `子代理中断先 send_message 救，${Number.isFinite(live.rescueAttempts) ? Math.floor(live.rescueAttempts) : 2} 次救不回才接手`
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
  // 需求清单走系统提示，UI 上看不见。可见回执不带一句，用户就只能看见调度规矩，
  // 然后以为清单没注入。只列前三条，多的指向 list，别把回执撑长。
  // 关掉跟踪时调用点传的是 undefined，这里自然读成空清单，不用再判一次开关。
  // 只数真需求。清单里剩下的全是方向/说明/约束时，说「还差 3 条没做完」是假话——
  // 那几条没有可执行的动作，做不完也不该挡交付。
  const open = openNeeds(book)
  const reqLine = open.length === 0
    ? ''
    : `需求清单：还差 ${open.length} 条没做完（${open.slice(0, 3).map((it) => it.id).join(' / ')}），完整清单在系统提示里，用 team_requirement action=list 看全。`
  const gates = '四条硬门槛：spawn 前必须先 team_task_create；create 必须带 write_scopes；claim 必须带 expected_revision；complete 之后必须 delete。'
  // A report coming back is the one trigger where the reader is about to act,
  // so this branch says what to do next instead of only what is configured.
  // Only when the reminder is on: with it off the user has said they do not
  // want to be told to fan out again.
  const afterReply = why === 'reply' && live.redispatchNudge !== false
    ? '现在做三件事，同一步做完：①判定这个结果——通过 / 不通过 / 需要补证；②重新差分手里剩下的活，哪些因为这条结果可以开工了、哪些还挡着；③立刻派出新一批能并行的（team_task_create + subagent），别攒着等全部回齐。剩下的事全是同一条依赖链、或者要改同一批文件、或者共用同一个外部状态，才不用再派——说不出属于哪一种，就是该派没派。'
    : ''
  // 插话之后补一句：光说「协议重装了」模型不知道该干什么。只有插话这一路有，
  // 而且闸门关掉时不能说——那时写了也不拦，这句话就成了假承诺。
  // 这是聊天里的通知，不是协议段，不受那段的行数预算约束。
  const afterUser = why === 'user' && live.requirementGate !== false
    ? '你插了话。带新要求就先用 team_requirement action=add 写进清单再动手，不写的话 team_task_create 和 subagent 都会被拒；这条插话确实没带要求（子代理回报、只叫你继续、你在补充背景），用 team_requirement action=add text="..." scope=skip 记一句就放行——skip 只留一句「看过、不用记」，不进上下文也不上面板。'
    : ''
  // `OPENING.close` was dead for the same reason `HEAD.close` was: the ternary
  // below replaces the whole body when dispatch is off, so the one reason that
  // can only happen while off never got to say what just happened. It read
  // "not injected" right after the user turned injection off themselves.
  const offText = `调度协议本会话未注入（${TAG}）：派发开关关着，协议段按空串装配，不进提示词。三条催办（催收 / 连续派发 / 催删）也一并停用。打开派发后，下一次请求就会注入。`
  const text = dispatch
    ? [opening, body, reqLine, afterUser, afterReply, gates].join('')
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
  // 折行只显示这一段，需求条数不写进来，用户不展开就还是看不见。
  const reqTail = open.length === 0 ? '' : `需求还差 ${open.length} 条 · `
  const summary = dispatch
    ? `${HEAD[why] ?? HEAD.turn} · ${reqTail}${tail}`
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

  // 两份清单，同一套读写：用户说的那份（req-）和模型自己梳理的那份（note-）。
  // 分开存是需求本身：用户的原话一旦被模型的复述混进去，就分不清哪句能当真了。
  const bookStore = (fileName) => ({
    read: (sessionId) => {
      try {
        const file = fileName(cfgForAgent({ session: sessionId }).requirementDir, sessionId)
        if (!existsSync(file)) return emptyBook()
        return parseBook(readFileSync(file, 'utf8'))
      } catch {
        return emptyBook()
      }
    },
    write: (sessionId, book) => {
      const file = fileName(cfgForAgent({ session: sessionId }).requirementDir, sessionId)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, encodeBook(book))
      return book
    },
  })

  const requirements = bookStore(requirementPath)
  const notes = bookStore(notesPath)

  // done 条目的自动清理。跟任务板那套 autoPurgeCompleted + purgeTiming 是同一个
  // 语义，只是对象换成了需求清单：autoPurgeRequirements 是总开关，
  // requirementPurgeTiming 决定什么时候动手。
  //   at='done'  刚把某条标成 done —— immediate 在这里动手
  //   at='other' 其它任意 team_requirement 调用 —— next-turn 在这里补做
  //   at='turn'  新的一轮开始 —— next-turn 也在这里补做
  // off 和总开关关闭都是什么都不做，但两个键各管各的，不是一个替另一个。
  const purgeDoneRequirements = (sessionId, live, at) => {
    if (!live.autoPurgeRequirements) return []
    const timing = live.requirementPurgeTiming
    if (timing === 'off') return []
    if (timing === 'immediate' && at !== 'done') return []
    if (timing === 'next-turn' && at === 'done') return []
    try {
      const removed = []
      for (const [store, name] of [[requirements, 'requirements'], [notes, 'notes']]) {
        const { book, removed: gone } = removeDoneRequirements(store.read(sessionId))
        if (gone.length === 0) continue
        store.write(sessionId, book)
        removed.push(...gone.map((id) => `${name}:${id}`))
      }
      return removed
    } catch (error) {
      // 清不掉就当没清，绝不连累调用它的那一步
      ctx.logger?.warn?.('%s requirement purge skipped: %s', TAG, String(error?.message ?? error))
      return []
    }
  }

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
   * 主对话刚换了模型：现在就把树上的子代理全部切过去（req-156）。
   *
   * 另外两条路都不够快。`alignSelfRoute` 要等子代理自己下一次 pre-step，
   * 而一个闲着的子代理根本没有下一步；`alignRoute` 只在派活那次调用里跑，
   * 等用户再次派活时它已经被旧模型带着跑了一轮——旧模型下线的场景里，
   * 那一轮就是失败的第一次。
   *
   * `request/header` 且 `reason === 'change'` 是宿主唯一一次明说「路由变了」。
   * 只有主对话自己会走到这里，子代理的 header 也会来，所以先用
   * `parentSessionOf` 把自己排除掉：子代理换模型不该反推给整棵树。
   *
   * 一个都切不动的常见原因是子代理已经被回收（session 还在，Agent 没了）。
   * 那不是错误，静默跳过即可——真出错的时候 `applyRoute` 自己会记账。
   */
  const followMainRouteNow = async (session, snap, key) => {
    try {
      if (parentSessionOf({ session }) !== undefined) return
      // 同一个形状，跟这个处理器上面算 key 的那行保持一致。
      const sessionId = sessionKey({ session })
      if (sessionId === '__global__') return
      const root = ctx.get('agents')?.get(sessionId)
      if (!root || typeof root !== 'object' || !root.model) return
      const to = mainRouteOf(root)
      if (to === undefined) return
      const subagents = ctx.get('subagents')
      if (!subagents || typeof subagents.listDescendants !== 'function') return
      const rows = await subagents.listDescendants(root.id, undefined)
      if (!Array.isArray(rows)) return
      const base = { session: key, turn: snap.turn }
      for (const row of rows) {
        if (!row || row.kind !== 'child') continue
        const child = ctx.get('agents')?.get(row.id)
        // 闲着的子代理也切：它下一步不该因为旧模型下线而失败。
        if (!child || typeof child !== 'object' || !child.model) continue
        applyRoute(child, to, base, childLabelOf(row.id) || String(row.id), 'model-change')
      }
    } catch (error) {
      ctx.logger?.warn?.('%s model-change follow skipped: %s', TAG, String(error?.message ?? error))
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
            // 子代理只要角色和边界，不要派发纪律。派发纪律整套是主代理的职责
            // 描述，塞给子代理就会把「去建任务、去派活」变成它的任务——上一版
            // 真的在子代理会话里催过「连续派发·第 N 步还没派发」。
            if (parentSessionOf(scope) !== undefined) return subagentSection()
            // 关掉跟踪就整段不注入；开着才按当前会话读那两份清单。
            const book = live.requirementTracking === false ? undefined : requirements.read(sessionKey(scope))
            const own = live.requirementTracking === false ? undefined : notes.read(sessionKey(scope))
            return buildProtocolText({
              reusePolicy: live.reusePolicy,
              resume: live.resumeInterrupted,
              rescueAttempts: live.rescueAttempts,
              preflightCheck: live.preflightCheck,
              requirementGate: live.requirementGate,
              deliverGate: live.deliverGate !== false,
              pollGuard: live.pollGuard !== false,
              litterNudges: live.litterNudges,
              purgeNudges: live.autoPurgeCompleted !== false && live.purgeTiming !== 'off',
              maxBlockedPerTurn: live.maxBlockedPerTurn,
              teamCap: live.teamCap,
              directions: rosterRows(live.rosterPath).map(({ name, scope }) => ({ name, scope })),
              requirements: book,
              notesBook: own && encodeBook(own),
              requirementNudge: live.requirementNudge !== false,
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
        requirements,
        notes,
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
  // 缓存按会话分：面板只该显示本会话派过的代理，跨会话的花名册整份倒出来
  // 会把别的对话的 t1/t2 一起显示（req-19）。
  let rosterCache = { at: 0, bySession: new Map() }
  try {
    ctx.inject(['connection'], (child) => {
      child.effect(() => child.connection.fetch.register({
        path: ROSTER_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => {
          try {
            const sessionId = new URL(request.url).searchParams.get('session') ?? ''
            const now = Date.now()
            // 没带会话就没有过滤依据：整份返回，客户端自己按 createdAt 收窄。
            // 以前这里直接 400，面板会整块空掉，比多显示几行更糟。
            if (sessionId === '') {
              const all = { ok: true, records: rosterRows(cfgFor().rosterPath) }
              return Response.json(all)
            }
            const hit = rosterCache.bySession.get(sessionId)
            if (hit !== undefined && now - rosterCache.at < ROSTER_CACHE_MS) {
              return Response.json(hit)
            }
            // 只留本会话派过的名字；台账读不到时退回「什么都没派过」，
            // 面板空着比显示别人的代理诚实。
            let mine = new Set()
            let text = ''
            try {
              text = readFileSync(cfgFor().metricsPath, 'utf8')
              mine = dispatchOwners(text, sessionId)
            } catch {}
            // 方向也按会话取：花名册是跨会话共用的一个文件，同名 t1 在不同
            // 对话里各是一件事，只有台账知道这条方向是谁写的（req-22）。
            const directions = {}
            {
              const bare = (value) => (value.startsWith('session-') ? value.slice(8) : value)
              const target = bare(sessionId)
              for (const line of text.split('\n')) {
                if (!line.includes('"event":"roster_append"') && !line.includes('"event":"roster_merge"')) continue
                try {
                  const row = JSON.parse(line)
                  if (bare(typeof row.session === 'string' ? row.session : '') !== target) continue
                  const name = typeof row.owner === 'string' ? row.owner : ''
                  const scope = typeof row.scope === 'string' ? row.scope.trim() : ''
                  if (name !== '' && scope !== '') directions[name] = scope
                } catch {}
              }
            }
            // readRoster treats a missing file as an empty roster, so no error
            // path is needed for "never registered anything yet".
            //
            // 整份花名册都发过去：方向块要列「主代理登记过方向的每一个代理」，
            // 不只是本会话派过的那些（按会话过滤只用于展示本次派发，方向是
            // 长期约定，跨会话也得看得见）。
            const records = rosterRows(cfgFor().rosterPath)
            const body = { ok: true, records, directions }
            rosterCache = { at: now, bySession: new Map([[sessionId, body]]) }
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
  // 需求清单的只读通道。跟花名册那条同一个形状：GET + query 取会话 id，
  // 缺了就是 400。读的是同一份文件，所以面板看到的和注入的是同一张清单。
  // ---------------------------------------------------------------------
  try {
    ctx.inject(['connection'], (child) => {
      child.effect(() => child.connection.fetch.register({
        path: REQUIREMENTS_ROUTE,
        // POST 只干一件事：把一条挪上或挪下，顺序就是优先级（req-182）。
        // 不加单独的 priority 字段——数组顺序已经是注入时用的顺序，两套
        // 顺序并存迟早对不上。
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            if (request.method === 'POST') {
              const payload = await request.json()
              const sessionId = typeof payload?.session === 'string' ? payload.session : ''
              const id = typeof payload?.id === 'string' ? payload.id : ''
              if (sessionId === '' || id === '') {
                return Response.json({ ok: false, error: 'session-and-id-required' }, { status: 400 })
              }
              const store = payload?.list === 'notes' ? notes : requirements
              // neighbor 是面板上看得见的隔壁那条。用户清单只画 need，
              // 中间夹的约束/方向不显示，按数组相邻位置换会换到看不见的行（req-193）。
              const neighbor = typeof payload?.neighbor === 'string' ? payload.neighbor : ''
              const moved = moveRequirement(store.read(sessionId), id, payload?.direction, neighbor)
              if (moved.error !== undefined) {
                return Response.json({ ok: false, error: moved.error }, { status: 400 })
              }
              store.write(sessionId, moved.book)
              return Response.json({
                ok: true,
                list: payload?.list === 'notes' ? 'notes' : 'user',
                items: moved.book.items.filter((item) => item.scope !== 'skip').map((item) => ({
                  id: item.id,
                  text: item.text,
                  status: item.status,
                  kind: item.kind,
                  ts: item.ts,
                })),
              })
            }
            const sessionId = new URL(request.url).searchParams.get('session') ?? ''
            if (sessionId === '') {
              return Response.json({ ok: false, error: 'session-required' }, { status: 400 })
            }
            // 两本账走同一条路由，靠 list 参数分：同一个面板要并排显示两份，
            // 开两条路由只会让前端多写一遍同样的解析。
            const which = new URL(request.url).searchParams.get('list') === 'notes' ? 'notes' : 'user'
            const book = which === 'notes' ? notes.read(sessionId) : requirements.read(sessionId)
            return Response.json({
              ok: true,
              list: which,
              stats: requirementStats(book),
              // 跳过标记不进面板：它们不是清单的一部分，只是「判过」的凭据。
              items: book.items.filter((item) => item.scope !== 'skip').map((item) => ({
                id: item.id,
                text: item.text,
                status: item.status,
                kind: item.kind,
                ts: item.ts,
              })),
            })
          } catch (error) {
            return Response.json({ ok: false, error: String(error?.message ?? error) }, { status: 500 })
          }
        },
      }), 'team-dispatch: requirements route')
      ctx.logger?.info?.('%s requirements route registered at %s', TAG, REQUIREMENTS_ROUTE)
    })
  } catch (error) {
    ctx.logger?.warn?.('%s requirements route not registered: %s', TAG, String(error?.message ?? error))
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

      // Polling a running teammate gets refused here rather than discouraged in
      // the prompt. A role=user reminder can be read and then overridden by the
      // next step's own reasoning; a denial cannot. `wait_agent` in particular
      // blocks until the child reports, so a loop of it burns a whole request
      // per check to learn nothing — the result arrives by itself either way.
      if (live.pollGuard !== false) {
        // 只在这一类调用上核对死活：别的工具不受这张表影响，为它们多读一次
        // 子代理名单是纯浪费。核对过的表才是真的，否则拒绝的就是一个死掉的队友。
        if (POLL_TOOLS.has(tool)) await reconcileChildren(exec?.agent, snap, key)
        const poll = decidePoll({ tool, snap })
        if (poll.kind === 'deny') {
          if (live.mode === 'warn') {
            ledger({
              session: key, turn: snap.turn, step: exec?.step, event: 'deny', mode: 'warn',
              tool, taskBoard: taskStats(snap).created, code: CODE.POLL_BLOCKED,
              reason: runningChildren(snap).join(','),
            })
          } else {
            ledger({
              session: key, turn: snap.turn, step: exec?.step, event: 'deny',
              tool, taskBoard: taskStats(snap).created, code: CODE.POLL_BLOCKED,
              reason: runningChildren(snap).join(','),
            })
            return { kind: 'deny', reason: poll.reason, info: poll.info }
          }
        }
      }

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
          : await reachableOnly(roster.match(spawnText, 5).records, exec)
        // 花名册一共多少条。闸门判的是「有没有老代理可复用」，不是「这次的措辞
        // 像不像旧记录」——所以这个数必须来自整份花名册。读失败按 0 算：读不出
        // 花名册就等于不知道有老代理，那种情况下拦人只是在拦诚实派发。
        let rosterSize = 0
        try {
          rosterSize = rosterRows(live.rosterPath).length
        } catch {
          rosterSize = 0
        }
        // 需求清单写过没有，读磁盘算。只认内存戳的话，snapshot 被淘汰或换进程
        // （headless 每轮新进程）都会重新拦一次，「一个会话只拦一次」就废了。
        const seededNow = snap.requirementSeeded === true || requirementStats(requirements.read(key)).recorded > 0
        // 累计派过多少个。内存计数只活在一个进程里，headless 每轮新进程会让它
        // 从 0 重新数，上限就永远到不了——用户看到的就是「设了 12 还能一直派」。
        // 所以再按台账里这个会话的 dispatch 条数取大值：台账是跨进程的。
        let spawnTotal = Number.isFinite(snap.spawnTotal) ? snap.spawnTotal : 0
        try {
          const counted = countDispatches(readFileSync(live.metricsPath, 'utf8'), key)
          if (counted > spawnTotal) spawnTotal = counted
        } catch {}
        // 台账里写好方向的代理名单。读不出来、或者台账一行都没有，都给 null，
        // 闸门跳过：一个还没有任何记录的花名册，拦下来只会把第一次派发也堵死。
        let readyAgents = null
        try {
          const rows = rosterRows(live.rosterPath)
          const named = rows
            .filter((record) => typeof record?.name === 'string' && record.name.trim() !== '' &&
              typeof record?.scope === 'string' && record.scope.trim() !== '')
            .map((record) => record.name.trim())
          readyAgents = named.length > 0 ? named : null
        } catch {
          readyAgents = null
        }
        const decision = decideSpawn({
          snap,
          cfg: live,
          tool,
          owner: typeof args.name === 'string' ? args.name : undefined,
          boardAvailable,
          roster: reuseCandidates,
          rosterSize,
          teamCap: live.teamCap,
          spawnTotal,
          requirementSeeded: seededNow,
          readyAgents,
        })
        // Only a call that actually went out counts as a dispatch. A denied one
        // did not put anyone to work, and counting it would suppress the
        // "tasks left open" reminder for the rest of the turn.
        if (decision.kind !== 'deny') {
          snap.lastSpawnTurn = snap.turn
          // 派出去一个就记一个。团队上限数的是累计值，不是当前并发：要防的是
          // 流水线（跑完一个换一个，并发永远是 1），不是并行。
          noteSpawn(snap)
          // 派完必须当场把方向写进台账：台账同一份数据喂系统提示和面板，不写
          // 两处都看不见它，下一个 spawn 会被 Gate 4.7 挡回来。
          const spawnedName = typeof args.name === 'string' ? args.name.trim() : ''
          if (spawnedName !== '') noteDirectionPending(snap, spawnedName)
        }
        // 第二道复用闸门（看过花名册却还是新开）现在只有一个出口：显式放弃
        // （team_roster action=skip）。以前是「拦一次就放行」，模型什么都不说也能
        // 过——用户说的「卡的不严」就是它。所以这里不再记「已拦过一次」的戳。
        if (decision.kind === 'deny' && decision.forced === true) {
          ledger({
            session: key, turn: snap.turn, step: exec?.step, event: 'reuse_blocked',
            tool, taskBoard: taskStats(snap).created, code: decision.code,
            reason: reuseCandidates.map((record) => record?.name ?? '').filter((name) => name !== '').join(','),
          })
        }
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
        // 板子可用性在这里自己算一遍：spawn 分支那个变量出不了那个作用域，
        // 而且建任务这条路径本来就在板子上，判据是同一个。
        const createAdmission = toolAdmitted(exec, BOARD_CREATE)
        const createBoardAvailable = !snap.boardMissing && !(createAdmission.known && !createAdmission.admitted)
        // 跟 spawn 那条同源：磁盘上清单有内容就算梳理过，不必等内存戳。
        const createSeeded = snap.requirementSeeded === true || requirementStats(requirements.read(key)).recorded > 0
        const decision = decideTaskCreate({
          args,
          snap,
          cfg: live,
          boardAvailable: createBoardAvailable,
          requirementSeeded: createSeeded,
        })
        if (decision.kind === 'deny') {
          if (live.mode === 'warn') {
            ledger({
              session: key, turn: snap.turn, step: exec?.step, event: 'deny', mode: 'warn',
              tool, taskBoard: taskStats(snap).created, code: decision.info.code, reason: decision.reason,
            })
            return next()
          }
          // 跟 spawn 那条路径同一套计数，否则 maxBlockedPerTurn 对建任务失效。
          snap.denied += 1
          snap.deniedInTurn += 1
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

      // 真把老代理叫起来了，就算已经交代过复用。拒绝文案里写的第一条路就是
      // 「用 send_message 唤醒」，不认这条路的话，真去复用的人反而被拦，只能
      // 再补一条 skip 才过得去——那闸门就成了逼人写字，不是逼人复用。
      // 只认成功：失败的那次还会再被拦，它自己会看到 unavailable 的错误。
      if (tool === 'send_message' && (result === null || typeof result !== 'object' || result.isError !== true)) {
        noteReuseWake(snap)
        // 同一次成功也给方向门禁用：把哪个老代理叫起来，就等于跟它说过话。
        // 合并方向前要求「先交代给留下的那个」，那道核对读的就是这里记下的名字。
        const wokeArgs = readArguments(exec)
        const wokeName = [wokeArgs?.agent, wokeArgs?.to, wokeArgs?.name]
          .find((value) => typeof value === 'string' && value.trim() !== '')
        if (wokeName !== undefined) noteWoke(snap, wokeName.trim())
      }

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

      // 需求清单写过一次就够。add 和 sync 都算：sync 是一次性梳理，
      // add 是中途补一条，两者都证明「模型真的把要求写下来了」。
      // list / done / reopen / delete 不算——那些没写新要求。
      // 主动问用户，就是在等用户——这一轮到这里可以停。工具层能确定性看见的
      // 只有这一种「在等用户」，所以戳记在 post-execute，收尾门再读。
      if (tool === 'ask_user_question') snap.awaitingUserTurn = snap.turn
      if (tool === TOOL_NAMES.REQUIREMENT) {
        const action = readArguments(exec).action
        // 工具层直接返回裸 {ok:true}，requirementWritten 只认宿主包装过的形状，
        // 所以这里补一条兜底，否则 add 成功了戳也清不掉。
        const wrote = requirementWritten(result) ||
          (result !== null && typeof result === 'object' && result.isError !== true && result.ok === true)
        if ((action === 'add' || action === 'sync') && wrote) {
          noteRequirementSeeded(snap)
          // 插话之后补上清单了，那道闸门就该放过。done/list/reopen/delete 不清——
          // 那些没写新要求。
          snap.requirementPending = false
          ledger({
            session: key, turn: snap.turn, event: 'requirement_seeded',
            tool, taskBoard: taskStats(snap).created, reason: action,
          })
        }
        // done 那一刻清（immediate），或者这一次别的 action 顺手清上一次留下的
        // （next-turn）。失败的那次调用不清，清单可能根本没变。
        if (wrote) {
          const removed = purgeDoneRequirements(key, live, action === 'done' ? 'done' : 'other')
          if (removed.length > 0) {
            ledger({
              session: key, turn: snap.turn, event: 'requirement_purged',
              tool, taskBoard: taskStats(snap).created, reason: live.requirementPurgeTiming,
              removed: removed.join(','),
            })
          }
        }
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
  ctx.on('session/event', async (session, event) => {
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
      // 主对话换了模型：这一刻就把树上的子代理切过去（req-156）。
      if (event.type === 'request/header' && event.data && event.data.reason === 'change') {
        await followMainRouteNow(session, snap, key)
      }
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

  /**
   * 只留下这个会话树里真能唤醒的候选。
   *
   * 花名册是跨会话的，`send_message` 不是——它只认当前会话树里的 agent。于是
   * 「复用优先」拿花名册记录当必须唤醒的候选时是条死路：闸门要求 send_message
   * 唤醒老代理，一唤就报 `subagent "x" is unavailable`（跨会话），模型只能新开，
   * 又被拦一次。用户看到的就是「一直在派、根本不复用」。
   *
   * 所以候选先按可达性过滤：唤不醒的不能当「必须复用」的理由。过滤掉它们不等于
   * 放行——真能唤醒的重叠候选照样拦，只是不再拿一个叫不应的名字去逼模型。
   *
   * 名单读不到时原样返回。把读失败当成「一个都唤不醒」会让闸门整条失效，
   * 那种误判比不拦更贵。
   *
   * @param {object[]} records - 花名册命中的记录。
   * @param {object} exec - 这次工具调用，用来定位调用方的会话树。
   * @returns {Promise<object[]>} 仍然作为候选的记录。
   */
  const reachableOnly = async (records, exec) => {
    if (!Array.isArray(records) || records.length === 0) return []
    try {
      const subagents = ctx.get('subagents')
      const rootId = typeof exec?.agent?.id === 'string' ? exec.agent.id : ''
      if (!subagents || typeof subagents.listDescendants !== 'function' || rootId === '') return records
      const rows = await subagents.listDescendants(rootId, undefined)
      if (!Array.isArray(rows)) return records
      const live = new Set()
      for (const row of rows) {
        if (!row || row.kind !== 'child') continue
        // 行上自带名字时直接用：那是宿主当场给的，比再回查 agent 对象可靠。
        const own = typeof row.name === 'string' && row.name !== '' ? row.name : childLabelOf(row.id)
        if (own !== '') live.add(own)
      }
      // 名单读到了、就是空的，那是确定性事实：这棵树里一个都唤不醒，候选全砍。
      // 别在这里回退成「全留着」——用户撞见的正是这个：新会话花名册里一堆跨会话
      // 记录，闸门逼它去 send_message，换来 subagent "x" is unavailable，只能新派。
      return records.filter((record) => record && typeof record.name === 'string' && live.has(record.name))
    } catch {
      return records
    }
  }

  /**
   * 在任何一个闸门读 `runningChildren` 之前，先把它跟宿主对齐一次（req-154）。
   *
   * 三个闸门（收尾、轮询、催派）判「有没有队友在跑」都读这张事件累计表。
   * 表本身没问题，问题是它只能靠 `subagent/end` 收缩：事件丢了、run 被外部
   * 掐了、进程重启了，表上那个名字就一直在。用户看到的正是这一面——队友早
   * 就死了，主对话还在等，一轮一轮被顶回去。
   *
   * 所以读之前先问宿主。这里只是把 `checkChildLiveness` 包一层「绝不抛」，
   * 因为它现在跑在三条闸门的必经路径上，一次读名单失败不能把闸门带崩。
   */
  const reconcileChildren = async (agent, snap, key) => {
    try {
      await checkChildLiveness(agent, snap, key)
    } catch (error) {
      ctx.logger?.warn?.('%s liveness reconcile skipped: %s', TAG, String(error?.message ?? error))
    }
  }

  /**
   * 问宿主：我以为还在跑的那些子代理，现在到底是什么状态。
   *
   * 判死活只能看宿主给的活动状态，不能看我们自己那张表。`runningChildren`
   * 是 `subagent/start` / `subagent/end` 两个事件累出来的，事件漏了、进程重启
   * 了、run 被外部掐掉了，它都还挂着「运行中」——面板读的是同一批事件的投影，
   * 于是两边一起错，主对话就一直等一个已经不存在的队友。
   *
   * 名单读失败时什么都不说。把一次读失败当成「它死了」，会把还活着的队友
   * 误判成僵死，那种误报比不报更贵。
   *
   * @param {object} agent - 主对话的 Agent。
   * @param {object} snap - 该会话的快照。
   * @param {string} key - 会话 key。
   */
  const checkChildLiveness = async (agent, snap, key) => {
    const subagents = ctx.get('subagents')
    if (!subagents || typeof subagents.listDescendants !== 'function') return
    const rootId = typeof agent?.id === 'string' ? agent.id : ''
    if (rootId === '') return
    const tracked = snap.runningChildren instanceof Map ? [...snap.runningChildren.keys()] : []
    if (tracked.length === 0) return
    let rows
    try {
      rows = await subagents.listDescendants(rootId, undefined)
    } catch (error) {
      ctx.logger?.warn?.('%s liveness check skipped: %s', TAG, String(error?.message ?? error))
      return
    }
    if (!Array.isArray(rows)) return
    // 「拿名单判死活」的规矩全在 applyChildActivity 里，能单独测。
    applyChildActivity(snap, rows, childLabelOf)
  }

  // ---------------------------------------------------------------------
  // Running children. `subagent/end` was already here for the rescue note; the
  // pair is what makes "is anyone still running" a fact instead of a guess.
  //
  // Only a real activation counts. `subagent/start` also fires for diagnostic
  // children, and those are host bookkeeping, not work the lead is waiting on —
  // counting them would block a turn that has nothing outstanding.
  // ---------------------------------------------------------------------
  ctx.on('subagent/start', (info) => {
    try {
      if (!info || typeof info.id !== 'string' || info.id === '') return
      const parentId = typeof info.parentSessionId === 'string' ? info.parentSessionId : ''
      if (parentId === '') return
      const key = sessionKey({ session: parentId })
      if (!dispatchOn(rawConfig, switchKeyOf({ session: parentId }))) return
      const live = cfgForAgent({ session: parentId })
      if (!live.enabled) return
      // Tracked even when the gate is off: the list is a fact about the session,
      // and a user who turns the gate on mid-turn should not see it start empty.
      noteChildStart(store.snapshotFor(key), info.id, childLabelOf(info.id))
    } catch (error) {
      ctx.logger?.warn?.('%s run-start hook skipped: %s', TAG, String(error?.message ?? error))
    }
  })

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
      // The teammate is done; it stops counting as running whatever the reason,
      // and whether or not this conversation has the gate switched on. Clearing
      // it inside the gated path below would leave a dead child listed as running
      // forever the moment someone toggles a setting mid-turn.
      noteChildEnd(store.snapshotFor(key), info.id)
      // A real run-end is the authoritative "it stopped" and the rescue note
      // already covers it, so the stale marker has nothing left to say.
      forgetStaleChild(store.snapshotFor(key), info.id)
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
  // Delivery gate. Every other gate in this plugin guards a tool call; this one
  // guards the end of the turn, which is the moment "I'm done" becomes a claim
  // the user acts on.
  //
  // The host contract (dsh-agent-loop, `agent/turn-stopping`) is data-driven:
  // the listener cannot return a verdict. It objects by calling
  // `agent.steer(message)`, which puts a message in the next-step inbox; the
  // loop then sees a non-empty inbox and runs another step instead of closing.
  // So the block is real — the turn does not end — not a banner the model can
  // scroll past.
  //
  // One fact blocks: the requirement list still has open rows.
  //
  // A running teammate used to block too, and the user asked for that to stop.
  // In this host a subagent's result arrives as a message that opens a new turn,
  // so ending the turn is precisely how you wait for it. Blocking the end left
  // the lead nothing to do — it filled the forced steps with tool calls that
  // changed nothing, which is token burn, not diligence. So: while a teammate
  // runs, the lead may close the turn doing nothing at all. The "don't claim it's
  // done" half of that signal is carried by the injected protocol text instead,
  // which is read every turn rather than once at the moment of ending.
  //
  // This listener must never throw: `turn-stopping` is a serial event, and a
  // rejected listener aborts the turn and records an error turn. A gate that
  // breaks the session it guards is worse than no gate.
  // ---------------------------------------------------------------------
  ctx.on('agent/turn-stopping', async (payload) => {
    try {
      const agent = payload?.agent
      if (!agent || typeof agent.steer !== 'function') return
      // Only the lead closes a turn the user acts on. A subagent's own turn must
      // be allowed to end: it has no children to wait for and no requirement
      // list of its own, and steering it would keep it running forever.
      if (parentSessionOf(agent) !== undefined) return
      const live = cfgForAgent(agent)
      if (!live.enabled || live.deliverGate === false) return
      if (!dispatchOn(rawConfig, switchKeyOf(agent))) return

      const key = sessionKey(agent)
      const snap = store.snapshotFor(key)

      // 收尾这一刻最重要的一次核对：这张表说「还有人在跑」就直接放行，
      // 放行之后这一轮就结束了，没有第二次机会纠正。所以判之前先问宿主。
      await reconcileChildren(agent, snap, key)

      // 核对出来「以为在跑、其实已经停了」的队友，就在这一刻说出去。
      //
      // 从前只在 pre-step 播报，可收尾之后再没有 pre-step——这一轮结束了。
      // 于是最该被看见的那一条（「你等的那个已经死了」）恰好永远发不出去，
      // 用户看到的就是主对话对着一个死掉的队友一直等（req-154）。
      // 播报完这一轮由模型自己接着走：救它，或者接手。
      for (const entry of takeStaleChildren(snap)) {
        const text = staleText([entry])
        if (text === '') continue
        agent.steer(createNoticeMessage(text, 'team-dispatch: stale child'))
        ledger({
          session: key, turn: snap.turn, event: 'stale-child',
          tool: 'agent/turn-stopping', taskBoard: taskStats(snap).created,
          reason: entry.id, activity: entry.activity,
        })
      }

      const sessionId = typeof agent.id === 'string' ? agent.id : ''
      let open = []
      let own = []
      let background = []
      if (sessionId !== '' && live.requirementTracking) {
        // 只数真需求（req-149）。约束和方向永远没有「做完」这一档，把它们算进
        // 欠账，模型就只剩两条路：撒谎标 done，或者永远收不了尾。
        // 它们该在过时的时候被删掉，不该在收尾时被催着「完成」。
        const mine = requirements.read(sessionId)
        const theirs = notes.read(sessionId)
        open = openNeeds(mine).map(requirementRow).filter((row) => row !== '')
        own = openNeeds(theirs).map(requirementRow).filter((row) => row !== '')
        // 背景只在文案里提一句，不参与判定——它得让模型知道那几条别去动。
        background = backgroundItems(mine, theirs).map(requirementRow).filter((row) => row !== '')
      }

      // 有子代理在跑：这一轮结束就是等它，不是最终回复，放行。
      const waiting = runningChildren(snap)
      const budget = deliverBudget(snap, live.maxBlockedPerTurn)
      const decision = decideDeliver({
        openRequirements: open,
        openNotes: own,
        running: waiting,
        blocked: budget.spent,
        cap: live.maxBlockedPerTurn,
        awaitingUser: snap.awaitingUserTurn === snap.turn,
        lastRows: snap.deliverObjectionRows,
      })
      if (!decision.block) return

      noteDeliverBlocked(snap)
      // 记住这次念的是哪份清单。清单一个字没变还拦第二次，换来的只是又一轮
      // 工具空转——用户看到的正是「怎么一直收不了」。
      snap.deliverObjectionRows = deliverSignature(open, own)
      ledger({
        session: key, turn: snap.turn, event: 'deliver',
        reason: decision.reason, blocked: snap.deliverBlockedInTurn,
      })
      const text = deliverObjection({
        openRequirements: open,
        openNotes: own,
        background,
        blocked: snap.deliverBlockedInTurn,
        cap: live.maxBlockedPerTurn,
      })
      agent.steer(createNoticeMessage(text, '这一轮还不能收'))
    } catch (error) {
      // Never let the gate take the turn down with it.
      ctx.logger?.warn?.('%s deliver gate skipped: %s', TAG, String(error?.message ?? error))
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
      // 子代理没有任务板、没有团队，下面这一整串提醒（催派、催收、催删、
      // 静止态起跑）对它全是误报——它收到「连续派发·第 N 步还没派发」只会
      // 去找一个它根本没有的工具。所有派发类提醒一律只对主对话生效。
      const isChild = parentSessionOf(payload?.agent) !== undefined
      const dispatchMine = dispatch && !isChild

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

      // next-turn 的时机就是这里：上一轮标完的 done 条目，这一轮开头收掉。
      const removedAtTurn = purgeDoneRequirements(key, live, 'turn')
      if (removedAtTurn.length > 0) {
        ledger({
          session: key, turn: snap.turn, event: 'requirement_purged',
          tool: 'agent/pre-step', taskBoard: taskStats(snap).created,
          reason: live.requirementPurgeTiming, removed: removedAtTurn.join(','),
        })
      }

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

      // 先问宿主「我以为还在跑的那些，现在到底怎么样」，再做任何用到这份名单
      // 的判定（req-154）。顺序反了就成了用户报的那个：事件丢了、进程重启了、
      // run 被外部掐掉了，`runningChildren` 还挂着，交付闸门拿着这张旧表一直
      // 判「在等队友」，而真正能纠正它的那次核对排在所有判定后面——永远轮不到。
      //
      // 放在这里而不是更早：上面那些步骤（replay、对齐模型）不读这张表，
      // 而 checkpoint 要用的 `payload.agent` 这一刻才齐。
      // 只绑 dispatch，不绑 pollGuard：pollGuard 关掉的是「拒绝你去轮询」，
      // 不是「别告诉你队友已经死了」。有人关了轮询保护，就该更能看到这条通知。
      //
      // 但子代理除外：它没有子代理，「你等的那个已经停了」对它是无意义的噪声，
      // 更糟的是它会去找一个自己没有的等待对象。核对本身也不必为它跑一遍。
      if (dispatchMine) {
        await checkChildLiveness(payload?.agent, snap, key)
        for (const entry of takeStaleChildren(snap)) {
          const text = staleText([entry])
          if (text === '') continue
          notices.push(createNoticeMessage(text, 'team-dispatch: stale child'))
          ledger({
            session: key, turn: snap.turn, event: 'stale-child',
            tool: 'agent/pre-step', taskBoard: taskStats(snap).created,
            reason: entry.id, activity: entry.activity,
          })
        }
      }

      // 静止态起跑：任务板上有派出去的活，却一个子代理都没在跑。
      //
      // 这条和上面那条 stale 是两件事。stale 是「我以为它在跑、宿主说它停了」，
      // 前提是快照里还留着它；DSH 崩过一次之后快照是空的，什么都不知道，上面
      // 那条永远不会触发——而用户看到的正是这一幕：板上全是进行中，人一个都没了。
      // 所以这里不看快照里的死活，只看「板上还有活 + 没人在跑」这个组合，把
      // 「去读子代理真实状态」这个动作直接钉在下一步。
      if (dispatchMine) {
        const text = coldStartNudge({ snap })
        if (text !== '') {
          snap.coldNudgedTurn = snap.turn
          notices.push(createNoticeMessage(text, 'team-dispatch: cold start'))
          ledger({
            session: key, turn: snap.turn, event: 'nudge',
            tool: 'agent/pre-step', taskBoard: taskStats(snap).created,
            code: CODE.COLD_START, reason: `dispatched=${taskStats(snap).open} running=0`,
          })
        }
      }

      // Gate 4: open tasks with nothing new dispatched. Capped at two per
      // session so it stays a correction, not background noise.
      if (dispatchMine && live.litterNudges) {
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
        if (dispatchMine && live.redispatchNudge && !boardChanged && !justDispatched) {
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
      const purge = dispatchMine ? purgeNudge({ snap, cfg: live }) : null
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
      // A serial declaration answers the interval it was made in, not the turn.
      //
      // It used to silence the reminder for every remaining step of the turn, and
      // the result was a whole turn going quiet: declare serial at step 6 to get
      // past the gate, then work alone for another hundred steps with nothing
      // asking why. That is exactly the failure this reminder exists for, and the
      // declaration had become the way to switch it off. So it now buys one
      // interval and the next one speaks again.
      const declared = snap.soloAck !== null && snap.soloAck !== undefined
      // A child still running is the answer, not the silence this reminder was
      // built for. Waiting on a teammate burns steps without dispatching, so the
      // step counter alone reads exactly like a model doing the work itself —
      // and telling that model to "go dispatch" is what turns a wait into a
      // spin: it has nothing to dispatch until the result lands, so it calls
      // team_serial_ack or something equally useless to satisfy the reminder.
      // Do not advance recheckStep either: the clock should restart once the
      // last child is gone, not count the waiting time against the next one.
      const busy = runningChildren(snap).length > 0
      if (dispatchMine && !busy && recheckAt >= RECHECK_STEP && recheckAt - lastRecheck >= RECHECK_STEP) {
        snap.recheckTurn = snap.turn
        snap.recheckStep = recheckAt
        // 声明过串行只买一个间隔，不是整轮闭嘴。旧行为是整轮安静，于是「声明一句」
        // 就成了关掉这条提醒的开关：第 6 步为了过闸门说一句，之后一个人干一百步
        // 也没人问——那正是这条提醒存在的意义被抹掉的样子。
        // 计在轮上：同一轮只免一次，跨轮重来。挂会话级的声明要靠这一条才不会永久静音。
        const bought = declared && snap.soloAck.nudgedTurn !== snap.turn
        if (bought) snap.soloAck.nudgedTurn = snap.turn
        const open = taskStats(snap).open
        const dispatched = snap.lastSpawnTurn === snap.turn
        if (!bought) notices.push(createNoticeMessage(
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
          reason: `step=${payload.step} open=${open} dispatched=${dispatched}${bought ? ' serial=1' : ''}`,
        })
      }

      // A child that died is the one thing the parent cannot see: the run ended
      // outside its own turn, so nothing in the conversation says it stopped.
      // Only a step can deliver a message, so the notice goes out here.
      //
      // The liveness check itself moved up to the top of this hook (req-154):
      // it has to run before anything reads `runningChildren`, because that
      // table is exactly what is out of date when an end event never arrived.
      // This block only drains the result.
      // 同样的道理：「队友被打断了，去 send_message 救它」是主代理的活。
      // 子代理收到这条只会去做一件它做不到的事。队列照常清空，只是不投递。
      for (const entry of takeResumePending(snap)) {
        if (!dispatchMine) continue
        notices.push(createNoticeMessage(resumeText(entry, live.rescueAttempts), 'team-dispatch: resume interrupted child'))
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
        live.rescueAttempts,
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
      // 先抓下来再进下面：flipped 会把 presenceWhy 改写成 open/close，
      // 直接判 presenceWhy === 'user' 会漏掉「插话同时开关了派发」那一路。
      const userSpoke = presenceWhy === 'user'
      if (presenceWhy !== '' && !isChild) {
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
        // 插话就把「这次的要求还没写」立起来。写成标记而不是当场读文件：
        // 这一刻模型还没动手，清单里有没有新要求得等它自己写。
        // 只有「继续 / 好 / 可以」这类续接语不算插话——它没带新要求，
        // 逼模型为它写一条，清单上就多出一行谁也没提过的条目。
        if (userSpoke && !isBareContinuation(payload?.messages)) snap.requirementPending = true
        notices.push(presenceNotice(live, mode, dispatch, presenceWhy, live.requirementTracking === false ? undefined : requirements.read(key)))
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
