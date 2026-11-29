/**
 * The four mechanical gates.
 *
 * Every function here is pure: it takes a snapshot and the tool's arguments and
 * returns a decision. The hooks in `index.js` do the I/O; this module is what
 * the smoke test exercises without a host.
 *
 * The gates only check preconditions. They never judge whether a task deserves
 * a team — this plugin does not have enough information for that, and a wrong
 * judgement would block honest work.
 *
 * @module dsh-team-dispatch/guard
 */

import { CODE, SERIAL_REASONS } from './protocol.js'
import { preflightThisTurn, rosterMatchThisTurn, taskStats } from './state.js'

/**
 * A deny decision, in the exact shape `tools/pre-execute` expects.
 *
 * `reason` always says what to do next: a refusal that only says "not allowed"
 * makes the model retry blindly.
 *
 * @param {string} code - one of the four gate codes.
 * @param {string} reason - the executable next step.
 * @returns {{kind: 'deny', reason: string, info: {code: string}}}
 */
export function deny (code, reason) {
  return { kind: 'deny', reason, info: { code } }
}

/** A non-blocking note the hook can either honour or drop. */
export function note (kind, extra) {
  return { kind, ...extra }
}

/**
 * Gate 1 — a spawn needs the task board, unless serial execution was declared.
 *
 * Order matters and is fixed here rather than by listener registration order:
 * board availability first (never demand a tool the session does not have),
 * then serial declaration, then any board record, then deny.
 *
 * @param {object} input
 * @param {object} input.snap - the session snapshot.
 * @param {object} input.cfg - resolved config.
 * @param {string} input.tool - the tool being called.
 * @param {string} [input.owner] - a spawn target name, recorded in the ledger.
 * @param {boolean} [input.boardAvailable] - whether the board tools exist in this step.
 * @param {Array<{name?: string, scope?: string}>} [input.roster] - 花名册里与本任务职责重叠的候选。
 *   不传就是没有候选，闸门永不触发——这是这一版接线前的默认行为。
 * @returns {{kind: 'allow'|'deny'|'allow-over-cap', event: string, reason?: string, code?: string, info?: object}}
 */
export function decideSpawn ({ snap, cfg, tool, owner, boardAvailable = true, roster = [] }) {
  if (!boardAvailable) {
    // Team mode is off: the four board tools are not registered at all. A gate
    // that demands one would be impossible to satisfy and would block every
    // honest dispatch, so the requirement is dropped and the fact recorded.
    return {
      kind: 'allow',
      event: 'allow',
      reason: 'board-unavailable',
      owner,
    }
  }
  if (snap.soloAck) {
    return {
      kind: 'allow',
      event: 'serial_ack',
      reason: `serial:${snap.soloAck.reason}`,
      info: { code: codeOrNull(snap.soloAck) },
      owner,
    }
  }
  // 派发前检查。用户要的是「派之前先看一眼这活有没有问题」，所以拦的条件是
  // 「这一轮还没成功回读过任务」。回读了但没过不落 ok 戳，闸门照样拦——读一遍
  // 不等于改好了。
  // 放在「板子上有任务」那道放行之前：板子空的时候这条闸门无从满足（没有任务可
  // 读），那种情况应该落到下面那条「还没有任何团队任务板记录」上，理由更直白。
  if (cfg.preflightCheck === true && !preflightThisTurn(snap)) {
    return {
      kind: 'deny',
      event: 'deny',
      code: CODE.PREFLIGHT_REQUIRED,
      reason: [
        `本会话打开了「派发前先检查」，${tool} 被拒绝。`,
        '下一步：用 team_task_get 把这次要派的任务读回来。读回来会核对四件事——',
        '任务还在（不是 completed / deleted）、write_scopes 非空、description 写清了',
        '验收标准、blocked_by 为空。四项全过才算检查完，闸门才放行。',
        '有问题先 team_task_update action=edit 改好再派，不要带着一条缺写作用域、',
        '或者被上游挡着的任务派出去。',
      ].join(''),
      owner,
    }
  }

  if (taskStats(snap).created > 0) {
    return { kind: 'allow', event: 'allow', reason: 'task-board-present', owner }
  }
  // Gate 5 — 复用优先。这条以前只是 prompt 里的一句话：台账 72 次 dispatch 只有
  // 5 次 roster_hit，说明「先看花名册」全靠自觉。它只在调用方真给了候选时才拦：
  // 没有候选就不知道有老代理可复用，在那里拒绝等于拦住诚实的派发。index.js 目前
  // 不传 roster，所以这一版的行为与今天逐字节一致。
  if (Array.isArray(roster) && roster.length > 0 && cfg.reusePolicy !== 'new' && !rosterMatchThisTurn(snap)) {
    const named = roster.slice(0, 5).map((record) => {
      const name = record && typeof record.name === 'string' && record.name !== '' ? record.name : '(未命名)'
      const scope = record && typeof record.scope === 'string' ? record.scope.trim() : ''
      return scope === '' ? name : `${name}（${scope.slice(0, 40)}）`
    })
    return {
      kind: 'deny',
      event: 'deny',
      code: CODE.REUSE_REQUIRED,
      reason: [
        `花名册里有 ${roster.length} 个职责重叠的老代理：${named.join('、')}，${tool} 被拒绝。`,
        '下一步：先 team_roster action=match（query 写这次的任务描述）确认候选，或直接 send_message 唤醒其中一个，',
        '并在消息里补「上次之后发生了什么 / 卡在哪 / 下一步做什么」。',
        '确实要新开，就在回复里说明为什么这些候选都不合适，然后本 turn 再派。',
      ].join(''),
      owner,
    }
  }
  const cap = Number.isFinite(cfg.maxBlockedPerTurn) ? Math.max(0, Math.floor(cfg.maxBlockedPerTurn)) : 3
  if (snap.deniedInTurn >= cap) {
    // Hard stop on blocking: a plugin that keeps refusing turns a stuck model
    // into a stuck user. Past the cap it allows and records, which is a
    // deadlock escape valve, not a permission.
    return {
      kind: 'allow-over-cap',
      event: 'allow',
      reason: `over-cap:${snap.deniedInTurn}`,
      owner,
    }
  }
  return {
    kind: 'deny',
    event: 'deny',
    code: CODE.DISPATCH_REQUIRED,
    reason: [
      `本会话还没有任何团队任务板记录，${tool} 被拒绝。`,
      '下一步：先调用 team_task_create 建任务（subject + description 写验收标准 + write_scopes 写预期改动的文件/目录前缀），',
      '再用 team_task_list 拿到 id，然后 spawn 子代理，owner 用 subagent 返回的 name。',
      '如果这件事确实必须串行，先调用 team_serial_ack 声明属于哪一条例外：real_dependency（真实依赖）/ same_files（改同一批文件）/ shared_state（共用外部状态），detail 里说明具体原因。',
    ].join(''),
    owner,
  }
}

/**
 * Gate 2 — a task must declare write scopes.
 *
 * Only presence and non-emptiness are checked. Whether a path is sensible is a
 * judgement for a human or a later tool; a wrong path check here would block
 * legitimate tasks.
 *
 * @param {object} input
 * @param {object} input.args - `team_task_create` arguments.
 * @returns {{kind: 'allow'} | {kind: 'deny', reason: string, info: object}}
 */
export function decideTaskCreate ({ args }) {
  const scopes = args ? args.write_scopes : undefined
  if (Array.isArray(scopes) && scopes.some((scope) => typeof scope === 'string' && scope.trim() !== '')) {
    return { kind: 'allow' }
  }
  return deny(
    CODE.TASK_NEEDS_SCOPE,
    [
      'team_task_create 缺少 write_scopes，被拒绝。',
      '下一步：在参数里加 write_scopes，写这份任务预期改动的文件或目录前缀（工作区相对路径），例如 ["src/runner/", "tests/runner.test.ts"]。',
      '一个执行者都不知道自己要写哪些文件，就没法判断它和别人的任务会不会撞车。',
    ].join(''),
  )
}

/**
 * Gate 3 — a claim must carry a positive integer revision.
 *
 * The actual revision is not compared here: the plugin cannot read the board's
 * current revision, and a stale local copy would reject valid claims. The host
 * already enforces the CAS; this gate only refuses a claim that could not be one.
 *
 * @param {object} input
 * @param {object} input.args - `team_task_update` arguments.
 * @returns {{kind: 'allow'} | {kind: 'deny', reason: string, info: object}}
 */
export function decideTaskUpdate ({ args }) {
  const action = args && typeof args.action === 'string' ? args.action : ''
  if (action !== 'claim') return { kind: 'allow' }
  const revision = args ? args.expected_revision : undefined
  if (typeof revision === 'number' && Number.isInteger(revision) && revision > 0) return { kind: 'allow' }
  const seen = revision === undefined ? '没有传' : JSON.stringify(revision)
  return deny(
    CODE.CLAIM_NEEDS_REVISION,
    [
      `team_task_update action=claim 的 expected_revision 不是正整数（实际 ${seen}），被拒绝。`,
      '下一步：先 team_task_get task_id=<id> 读回当前的 revision，再 team_task_update action=claim expected_revision=<那个正整数>。',
      'claimer 拿到的 revision 就是它承诺的起点，宿主用它做 CAS。',
    ].join(''),
  )
}

/**
 * Validate a serial declaration.
 *
 * @param {object} input
 * @param {object} input.args - `team_serial_ack` arguments.
 * @returns {{kind: 'allow', ack: object} | {kind: 'deny', reason: string, info: object}}
 */
export function decideSerialAck ({ args }) {
  const reason = args && typeof args.reason === 'string' ? args.reason : ''
  if (!Object.prototype.hasOwnProperty.call(SERIAL_REASONS, reason)) {
    return {
      kind: 'deny',
      reason: [
        `team_serial_ack 的 reason 必须是三条例外之一（实际 ${JSON.stringify(reason)}）。`,
        '下一步：reason 选 real_dependency / same_files / shared_state，detail 里写清为什么。',
      ].join(''),
      info: { code: CODE.DISPATCH_REQUIRED },
    }
  }
  const detail = args && typeof args.detail === 'string' ? args.detail.trim() : ''
  const scope = args && args.scope === 'session' ? 'session' : 'turn'
  return {
    kind: 'allow',
    ack: { reason, detail, scope, ts: new Date().toISOString() },
  }
}

/**
 * Gate 4 — task litter.
 *
 * A session that created tasks and completed none, and did not start a new
 * batch this turn, gets one reminder per turn, at most twice per session. This
 * never denies: the point is to stop half-finished work, not to trap the model.
 *
 * @param {object} input
 * @param {object} input.snap - the session snapshot.
 * @returns {string} the reminder text, or '' when nothing is owed.
 */
export function litterNudge ({ snap }) {
  const stats = taskStats(snap)
  // Nothing on the board, or everything on it is already closed.
  if (stats.open <= 0) return ''
  // The batch went out this turn: let it run before asking for completion.
  if (snap.lastSpawnTurn === snap.turn) return ''
  if (snap.lastBoardTurn >= snap.turn) return ''
  if (snap.litterNudges >= 2) return ''
  if (snap.litterNudgedTurn === snap.turn) return ''
  return [
    '任务板上还有没关闭的任务，而且这一轮没有派出新活。',
    '下一步：把手上这批收口——team_task_list status=in_progress 看谁在跑，',
    '有结果的 team_task_update action=complete（expected_revision 用刚读到的值），',
    '做不下去的 action=release 并把阻塞原因写回 description。别留烂尾。',
  ].join('')
}

/**
 * The reminder shown when a teammate reports back and nothing new went out.
 *
 * Named for what it asks for (re-dispatch), not for what it dislikes (idling):
 * an earlier "don't idle" reading made this look like it overlapped the session's
 * A/B stance, when it is actually about noticing a returned result at all.
 */
export function redispatchNudge () {
  return [
    '队友回报了结果，但这一步没有新的派发。',
    '下一步：先判定手上这个结果（通过/不通过/需要补证），再把剩余任务重新差分一遍，能并行的立刻派下一批。',
    '别攒齐了再统一处理——那是把并行收回成串行。',
  ].join('')
}

/**
 * The reminder that asks the model to clear completed tasks off the board.
 *
 * Not a gate: it denies nothing and blocks nothing. It exists because `complete`
 * leaves the row on the board — the board is a work queue, and a queue with
 * finished rows in it stops being readable at about the fifth task.
 *
 * Deliberately does not touch `team_task_update`'s arguments: rewriting a
 * `complete` call into a `delete` call would make every completed task vanish
 * from the counters, which is exactly the audit trail this plugin is supposed
 * to keep. The model is asked; the model decides.
 *
 * @param {object} input
 * @param {object} input.snap - the session snapshot.
 * @param {object} input.cfg - the effective config.
 * @returns {{text: string, ids: string[], gaveUp: string[]}|null} what to send, or null.
 */
export function purgeNudge ({ snap, cfg }) {
  if (!snap || !cfg || cfg.autoPurgeCompleted === false) return null
  if (cfg.purgeTiming === 'off') return null
  const pending = snap.pendingPurge instanceof Set ? [...snap.pendingPurge] : []
  if (pending.length === 0) return null

  const limit = Number.isFinite(cfg.purgeNudgeLimit) ? cfg.purgeNudgeLimit : 2
  const nudged = snap.purgeNudged instanceof Map ? snap.purgeNudged : new Map()
  const tryAgain = []
  const gaveUp = []
  for (const id of pending) {
    if ((nudged.get(id) ?? 0) < limit) tryAgain.push(id)
    else gaveUp.push(id)
  }
  if (tryAgain.length === 0) return { text: '', ids: [], gaveUp }
  // One reminder per turn: the model may be halfway through a batch.
  if (snap.purgeNudgedTurn === snap.turn) return { text: '', ids: [], gaveUp: [] }

  const named = tryAgain.map((id) => {
    const task = snap.tasks instanceof Map ? snap.tasks.get(id) : undefined
    const subject = task && typeof task.subject === 'string' && task.subject !== '' ? `（${task.subject}）` : ''
    return `${id}${subject}`
  })
  const text = [
    '这几条任务已经完成了，但还挂在任务板上：' + named.join('、') + '。',
    '下一步：把它们清掉——team_task_get 读出最新 expected_revision，',
    '再逐条 team_task_update action=delete。',
    '清完这一批，板子上只留还在跑的活。',
  ].join('')
  return { text, ids: tryAgain, gaveUp }
}

/**
 * The code to record for a serial declaration, if any.
 *
 * @param {object} ack - a validated serial declaration.
 * @returns {string} a ledger code.
 */
function codeOrNull (ack) {
  return ack && ack.reason ? `serial:${ack.reason}` : undefined
}

/** Tools whose call means "dispatch work to someone else". */
export const SPAWN_TOOLS = Object.freeze(new Set(['subagent', 'subagent_fork']))

/** Tools whose call mutates the board. */
export const BOARD_CREATE = 'team_task_create'
export const BOARD_UPDATE = 'team_task_update'
export const BOARD_LIST = 'team_task_list'
export const BOARD_GET = 'team_task_get'
