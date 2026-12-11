/**
 * Per-session dispatch state and the JSONL ledger.
 *
 * One snapshot per session tracks whether the task board has been used this
 * turn, how many tasks were created and completed, which spawns were denied, and
 * whether serial execution was declared. The ledger is append-only so the user
 * can answer "did the rule actually fire" after the fact.
 *
 * @module dsh-team-dispatch/state
 */

import { appendFileSync } from 'node:fs'

/** How many sessions to remember before dropping the oldest. */
const MAX_SESSIONS = 200

/** A fresh snapshot for one session. */
function emptySnapshot () {
  return {
    // Task id → its latest known state. The ledger's counters are derived from
    // this map rather than incremented, so replaying the same event twice, or
    // learning a task from both its tool result and its session event, cannot
    // double count.
    tasks: new Map(),
    // Task ids seen claimed, so a re-claim is not double-counted in the ledger.
    claimed: new Set(),
    // Whether the session log has been replayed into this snapshot.
    replayed: false,
    // Set once a board call came back "unknown tool" for this session.
    boardMissing: false,
    // How many spawns were denied in this session.
    denied: 0,
    // How many spawns were denied in the current turn.
    deniedInTurn: 0,
    // The user turn index this session is on, and the value `deniedInTurn` belongs to.
    turn: 0,
    deniedTurn: 0,
    // 本会话写过需求清单没有。只是内存快路径，闸门的真判据是磁盘上的清单文件——
    // snapshot 被淘汰或换进程之后这一格会回到 false，那时靠读文件恢复。
    requirementSeeded: false,
    // 用户插过话、还没把这次的新要求写进清单。只在内存里——插话是当轮的事实，
    // 跨进程没有意义；防死锁靠 deniedInTurn 的上限。
    requirementPending: false,
    // 本会话最近一次写清单发生在哪个 turn。清单被清空之后，光看「写过没有」
    // 已经分不清「这轮梳理过」和「上个月梳理过」——两本账都空了却还在派活，
    // 说明模型心里有活没写下来（req-177）。记 turn 而不是时间戳：turn 只前进，
    // 回放和窗口化都不会让它倒退。
    requirementSeededTurn: -1,
    // A standing serial declaration: { reason, detail, scope } or null.
    soloAck: null,
    // Turn index of the last spawn, used by the "keep working" reminder.
    lastSpawnTurn: -1,
    // 本会话一共派出去多少个代理。团队上限读的就是这一格——记住「派过几个」
    // 而不是「现在几个在跑」，因为要防的是流水线：一个接一个地新开，跑完就换人，
    // 并发数永远是 1，看并发数等于没设上限。只在派发放行时加一。
    spawnTotal: 0,
    // 本 turn 有没有用 send_message 把一个老代理真的叫起来过。这是复用闸门的
    // 另一个出口：文案写着「① 用 send_message 唤醒」，那就得认——不认的话，
    // 真去复用的人反而被拦，只能再写一条 skip 才能过。
    reuseWakeTurn: -1,
    // Turn index of the last board mutation, so a new batch resets the nudge.
    lastBoardTurn: -1,
    // How many litter nudges were sent this session (cap 2).
    litterNudges: 0,
    // Turn index of the last litter nudge.
    litterNudgedTurn: -1,
    // Turn index of the last "redispatch" reminder (throttled to one per turn).
    redispatchNudgedTurn: -1,
    // Turn index of the last "keep busy" reminder.
    busyNudgedTurn: -1,
    // Turn index of the last "cold start, go check the real subagents" notice.
    // 一 turn 一条：DSH 崩完接着聊，这条要出现，但不该每步都念一遍。
    coldNudgedTurn: -1,
    // Task ids that completed but are still on the board, waiting for the model
    // to delete them. A Set so the same id completing twice is one entry.
    pendingPurge: new Set(),
    // Task id → how many purge reminders already mentioned it.
    purgeNudged: new Map(),
    // Whether the completed tasks already on the board were queued. Once per
    // process: re-seeding every turn would resurrect a task we gave up on.
    purgeSeeded: false,
    // Turn index of the last purge reminder, so one turn cannot nag twice.
    purgeNudgedTurn: -1,
    // How many purge batches were given up on in this session.
    purgeGaveUp: 0,
    // Turn index of the last "protocol is loaded" notice. The protocol lives in
    // the prompt, which leaves no row to look at, so this one notice per turn is
    // the only proof the reader gets that the rules are on.
    // Not a turn counter any more: the receipt now also fires when the settings
    // change, when the user speaks, and after a subagent reports back. Three
    // separate stamps because they answer three different questions and a single
    // one would make any two of them cancel the third.
    presenceTurn: -1,
    presenceSettings: '',
    // 收到一次子代理回报就 +1，replySeen 是已经播报到的位置。用计数器而不是 turn
    // 号：回报落在 spawn 之后的新 turn，按 turn 比永远不相等——这就是「你插了话」
    // 误报的真正原因。
    replySeq: 0,
    replySeen: 0,
    // 最后一次见到的那条用户消息的指纹。turn 会被宿主钉住，消息不会，
    // 所以「用户插话了」看这一格。只有 user 由头（和首轮 turn）写它。
    presenceUserSig: '',
    // What the dispatch switch was when the receipt last fired. A flip is worth
    // its own sentence: "re-assembled with the new config" reads like a tweak,
    // while "dispatch is off from now on" is the whole paragraph changing.
    presenceDispatch: true,
    // Turn index of the last mid-turn "still nothing dispatched" check. The
    // protocol is assembled once per request, so a long turn keeps running on
    // the text it started with; if the plan changed halfway through, nothing
    // in that text says so. This is the one place that speaks up inside a turn.
    //
    // 这两个字段一起表示「上次在哪个 turn 的哪一步说过」：只说一次是不够的，
    // 一轮跑二十步的话第一次说完之后剩下的十几步又回到没人提的状态。
    // 改成按 step 间距重复（见 RECHECK_STEP），换 turn 时 step 从头数。
    recheckTurn: -1,
    recheckStep: 0,
    // 本 turn 有没有调过 team_roster action=match，以及那次咨询到的高分候选名。
    // per-turn 不是 per-session：闸门管的是「这一次派发之前有没有先看一眼花名册」。
    // 一个 turn 里看一次就够，下一轮换了任务就得重新看；做成 per-session 的话，
    // 第一个 turn 咨询过之后整场都放行，等于又退回靠自觉。
    rosterMatchTurn: -1,
    rosterMatchedNames: [],
    // 看过花名册、也知道有候选，却还是新开了一个。闸门为这种情况只拦一次：
    // 拦第二次就等于禁止新开，而新开是正当的——模型说不清理由才是问题，
    // 所以做法是逼它显式承认一次，不是永久禁止。
    reuseForcedTurn: -1,
    // 本 turn 已经显式放弃复用（team_roster action=skip query="为什么"）。
    // 「拦过一次就放行」等于拦一次就完事——模型什么都不说也能过去，用户说的
    // 「卡的不严」正是这个。所以真正的出口只有一个：要么唤醒老代理，要么把
    // 「为什么这些候选都不合适」写成一条可核对的记录。
    reuseSkipTurn: -1,
    // 派发前检查：开了 preflightCheck 时，同一 turn 里必须先把任务读回来
    // 核对过一次，否则 decideSpawn 不放行。
    preflightTurn: -1,
    preflightOk: false,
    preflightedTask: '',
    // 已经提醒过的中断子代理。key 是子会话 id，value 是那次的 stopReason。
    // 只做去重：同一个子代理反复报错，只喊第一次，剩下的交给主对话判断。
    resumeNotified: new Map(),
    // 正在跑的子代理，key 是子会话 id，value 是它起跑时的显示名。
    // `subagent/start` 记进来、`subagent/end` 划掉，交付闸门问的就是这张表。
    // 用事件维护而不是每次问宿主：闸门在 turn 收尾那一刻同步执行，没机会
    // await 一个 listDescendants，而宿主那个接口本来就是异步的。
    runningChildren: new Map(),
    // 本 turn 因为「清单没清空」被拦了几次。per-turn 计数，
    // 跟工具闸门那个 deniedInTurn 分开：两件事各有各的上限，混用一个会让
    // 一边的拦截吃掉另一边的额度。
    deliverBlockedTurn: -1,
    deliverBlockedInTurn: 0,
    // 上一次驳回念的是哪份清单。清单一个字没变就不再念第二遍：同样的话说两遍
    // 换不来新动作，只会让模型去调没用的工具凑步数。
    deliverObjectionRows: '',
    // 排着的提醒。pre-step 之外发不出消息，所以 subagent/end 只能先排进来，
    // 下一步再带出去；取走即清空。
    resumePending: [],
    // 面板上显示「还在跑」、但宿主已经把它划成 inactive 的子代理。
    // key 是子会话 id，value 是最后一次核对时看到的 activity 值。
    // 存下来是为了只说一次：核实是异步的，每个 step 都喊一遍就成噪音了。
    // 它跟 runningChildren 不是一回事——那张表是本进程事件累出来的，
    // 这张表是问宿主问出来的事实，两者不一致正是要提醒的那件事。
    staleChildren: new Map(),
  }
}

/**
 * The session store.
 *
 * Keyed by session id; sessions with no id fall back to a single global key so
 * a plugin with no session context still cannot bypass the guard by accident.
 */
export function createStore () {
  /** @type {Map<string, ReturnType<typeof emptySnapshot>>} */
  const sessions = new Map()

  const snapshotFor = (key) => {
    let snap = sessions.get(key)
    if (!snap) {
      snap = emptySnapshot()
      sessions.set(key, snap)
      // Bound the map: a long-lived host process sees thousands of sessions and
      // only the current one is read, so drop the oldest insertion.
      while (sessions.size > MAX_SESSIONS) {
        const oldest = sessions.keys().next()
        if (oldest.done) break
        sessions.delete(oldest.value)
      }
    }
    return snap
  }

  return {
    snapshotFor,
    /** Forget one session, used when a turn finally completes everything. */
    drop (key) {
      sessions.delete(key)
    },
    size () {
      return sessions.size
    },
  }
}

/**
 * Whether a `role: 'user'` message came from the person rather than from a
 * plugin that injected one.
 *
 * This has to be a whitelist. The blacklist that used to live here skipped any
 * `source.kind` starting with `plugin`, which covers our own notices and
 * fast-mode's, but plugin namespaces share no prefix: dsh-ops injects
 * `dsh-ops:step-tail`, and that got read as a real user message, so every
 * injected tail looked like the person had spoken. The host reaches the same
 * conclusion the other way round in its `fromUser`: a missing source, a missing
 * kind, and `kind: 'user'` are the person; everything else is machinery.
 *
 * @param {unknown} message - one entry of `payload.messages`.
 * @returns {boolean} true when the message came from the person.
 */
export function isHumanMessage (message) {
  if (!message || typeof message !== 'object') return false
  if (message.role !== 'user') return false
  const source = message.source
  if (!source || typeof source !== 'object') return true
  return source.kind === undefined || source.kind === 'user'
}

/**
 * Count the human turns a session has taken.
 *
 * `agent/pre-step` carries no turn number, so the boundary has to be derived:
 * the number of messages the person actually wrote, as judged by
 * isHumanMessage. Injected notices (this one's reminders included) must not
 * advance it, or every reminder would pretend to be a new turn and reset the
 * per-turn caps.
 *
 * @param {unknown} messages - `payload.messages`.
 * @returns {number} how many claimed user messages there are.
 */
export function countTurns (messages) {
  if (!Array.isArray(messages)) return 0
  let turns = 0
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    if (message.role !== 'user') continue
    if (!isHumanMessage(message)) continue
    turns += 1
  }
  return turns
}

/**
 * Advance a snapshot to the given turn, resetting the counters that are
 * per-turn rather than per-session.
 *
 * @param {object} snap - the session snapshot.
 * @param {number} turn - the current human turn index.
 */
export function enterTurn (snap, turn) {
  if (!Number.isFinite(turn) || turn < 0) return
  // Turns only move forward. A step can report a shorter `messages` array (a
  // compacted or windowed history), and treating that as "back to turn 0"
  // would reset the per-turn deny counter — which is exactly the cap that keeps
  // a model from being locked out.
  if (turn <= snap.turn) return
  snap.turn = turn
  snap.deniedInTurn = 0
  snap.deniedTurn = turn
  // A `this_turn` serial declaration expires with the turn that made it; a
  // `this_session` one survives on purpose.
  if (snap.soloAck && snap.soloAck.scope === 'turn') snap.soloAck = null
}

/**
 * 记下本 turn 咨询过花名册，以及咨询到的候选名。
 *
 * 写的是 `snap.turn` 而不是时间戳：turn 由 `enterTurn` 推进，回放和压缩都不会
 * 让它倒退，所以「同一 turn」这个判断不会被一次重放或一次窗口化打乱。
 *
 * @param {object} snap - the session snapshot.
 * @param {string[]} [names] - 这次 match 命中的候选名。
 */
/**
 * 本 turn 唤醒过哪些老代理。
 *
 * 合并方向的前提是「转接做完」：被合并的那个把干过什么、进度、近况、结果交代给
 * 留下的那个。这件事没有第二种证据能读到——插件看不见消息正文，只看得见调用。
 * 所以判据定在「这个 turn 里确实给保留方发过消息」，而不是「模型说发过了」。
 *
 * @param {object} snap - the session snapshot.
 * @param {string} name - the agent that was messaged.
 */
export function noteWoke (snap, name) {
  if (!snap || typeof name !== 'string' || name.trim() === '') return
  if (snap.wokeTurn !== snap.turn) {
    snap.wokeTurn = snap.turn
    snap.wokeTargets = []
  }
  const target = name.trim()
  if (!snap.wokeTargets.includes(target)) snap.wokeTargets.push(target)
}

/**
 * @param {object} snap - the session snapshot.
 * @returns {string[]} agents messaged this turn.
 */
export function wokeThisTurn (snap) {
  if (!snap || snap.wokeTurn !== snap.turn) return []
  return Array.isArray(snap.wokeTargets) ? snap.wokeTargets : []
}

/**
 * 派出去的代理，方向还没进台账。
 *
 * 用户要的是门禁不是提醒：方向没写进花名册，下一次派发就过不去。派出去那一刻
 * 记名字，`team_roster append` 写到这个名字就销账——不写到就一直挂着。
 *
 * @param {object} snap - the session snapshot.
 * @param {string} name - the agent just dispatched.
 */
export function noteDirectionPending (snap, name) {
  if (!snap || typeof name !== 'string' || name.trim() === '') return
  if (!Array.isArray(snap.pendingDirections)) snap.pendingDirections = []
  const target = name.trim()
  if (!snap.pendingDirections.includes(target)) snap.pendingDirections.push(target)
}

/**
 * @param {object} snap - the session snapshot.
 * @returns {string[]} dispatched agents whose direction is not on the roster.
 */
export function pendingDirections (snap) {
  return snap && Array.isArray(snap.pendingDirections) ? snap.pendingDirections : []
}

/**
 * @param {object} snap - the session snapshot.
 * @param {string} name - the agent whose direction was just recorded.
 */
export function clearDirectionPending (snap, name) {
  if (!snap || !Array.isArray(snap.pendingDirections)) return
  const target = typeof name === 'string' ? name.trim() : ''
  if (target === '') {
    snap.pendingDirections = []
    return
  }
  snap.pendingDirections = snap.pendingDirections.filter((entry) => entry !== target)
}

/**
 * 记下「本 turn 跟哪个代理说过话」。
 *
 * 方向合并的前置条件：被合并的那个要先把干过什么、进度、近况、结果交给留下的
 * 那个。插件读不到消息正文，但能核对「这一轮到底有没有跟它说话」——没有就是
 * 没转接，合并等于把活凭空丢掉。
 *
 * @param {object} snap - the session snapshot.
 * @param {string} name - the agent that was messaged.
 */
export function noteRosterMatch (snap, names) {
  if (!snap) return
  snap.rosterMatchTurn = snap.turn
  snap.rosterMatchedNames = Array.isArray(names)
    ? names.filter((name) => typeof name === 'string' && name !== '')
    : []
}

/**
 * 本 turn 是否咨询过花名册。
 *
 * 只认同一 turn：上一轮看过不算，下一轮换任务要重新看。
 *
 * @param {object} snap - the session snapshot.
 * @returns {boolean}
 */
export function rosterMatchThisTurn (snap) {
  if (!snap || !Number.isFinite(snap.rosterMatchTurn)) return false
  return snap.rosterMatchTurn >= 0 && snap.rosterMatchTurn === snap.turn
}

/**
 * 记下「本 turn 已经显式放弃复用」。
 *
 * 这是复用闸门唯一的正当出口。以前出口是「拦过一次就放行」，等于模型什么都
 * 不用说也能新开，用户的原话是「根本卡的不严」。
 *
 * @param {object} snap - the session snapshot.
 */
export function noteReuseSkip (snap) {
  if (!snap) return
  snap.reuseSkipTurn = snap.turn
}

/**
 * 记下「本 turn 唤醒过一个老代理」。
 *
 * 这是复用闸门承认的第二种交代：不是放弃复用，而是真的复用了。
 *
 * @param {object} snap - the session snapshot.
 */
export function noteReuseWake (snap) {
  if (!snap) return
  snap.reuseWakeTurn = snap.turn
}

/**
 * 本 turn 是否已经唤醒过老代理。
 *
 * @param {object} snap - the session snapshot.
 * @returns {boolean}
 */
export function reuseWakeThisTurn (snap) {
  if (!snap || !Number.isFinite(snap.reuseWakeTurn)) return false
  return snap.reuseWakeTurn >= 0 && snap.reuseWakeTurn === snap.turn
}

/**
 * 记下「又派出去一个」。只该在派发放行之后调用。
 *
 * @param {object} snap - the session snapshot.
 */
export function noteSpawn (snap) {
  if (!snap) return
  snap.spawnTotal = (Number.isFinite(snap.spawnTotal) ? snap.spawnTotal : 0) + 1
}

/**
 * 本 turn 是否显式放弃过复用。
 *
 * @param {object} snap - the session snapshot.
 * @returns {boolean}
 */
export function reuseSkipThisTurn (snap) {
  if (!snap || !Number.isFinite(snap.reuseSkipTurn)) return false
  return snap.reuseSkipTurn >= 0 && snap.reuseSkipTurn === snap.turn
}

/**
 * 派发前检查最少要多少字的描述才算「写清了验收标准」。
 *
 * 二十字是个不高不低的地方：少到「改一下」这种糊话过不去，多到不逼人写小作文。
 */
export const PREFLIGHT_MIN_DESC = 20

/**
 * 记下一次派发前回读的结论。
 *
 * 按 turn 记而不是按 step：一次检查在这一轮里都算数。按 step 记的话，模型回读
 * 完走了两步又被要求回读一次，那不是在催它检查，是在教它无视这个闸门。
 *
 * @param {object} snap - the session snapshot.
 * @param {boolean} ok - 四项检查是否全过。
 * @param {string} [taskId] - 读的是哪一条任务。
 */
export function notePreflight (snap, ok, taskId) {
  if (!snap) return
  snap.preflightTurn = snap.turn
  snap.preflightOk = ok === true
  snap.preflightedTask = typeof taskId === 'string' ? taskId : ''
}

/**
 * 记下一个刚停下来的子代理，等下一步带出去。
 *
 * 落戳和排队在同一次调用里完成，中间没有 await：子代理连着报两次错也只排一次。
 *
 * @param {object} snap - the session snapshot.
 * @param {{id: string, stopReason: string, label: string}} entry - 谁、为什么停。
 */
export function noteResumeInterrupted (snap, entry) {
  if (!snap || !entry || typeof entry.id !== 'string' || entry.id === '') return
  const notified = snap.resumeNotified instanceof Map ? snap.resumeNotified : new Map()
  const stopReason = typeof entry.stopReason === 'string' && entry.stopReason !== ''
    ? entry.stopReason
    : 'unknown'
  notified.set(entry.id, stopReason)
  snap.resumeNotified = notified
  const pending = Array.isArray(snap.resumePending) ? snap.resumePending : []
  pending.push({
    id: entry.id,
    stopReason,
    label: typeof entry.label === 'string' ? entry.label : '',
  })
  snap.resumePending = pending
}

/**
 * 这个子代理是不是已经提醒过（或者已经排着队了）。
 *
 * 排队时就落戳，所以问「提醒过没有」和问「排过队没有」是同一个答案。
 *
 * @param {object} snap - the session snapshot.
 * @param {string} childId - 子会话 id。
 * @returns {boolean}
 */
export function resumeAlreadyNotified (snap, childId) {
  if (!snap || typeof childId !== 'string' || childId === '') return false
  return snap.resumeNotified instanceof Map && snap.resumeNotified.has(childId)
}

/**
 * 取走待发的中断提醒。
 *
 * 取走就清空：提醒一次就够，重复的提醒在上下文里只是噪音。
 *
 * @param {object} snap - the session snapshot.
 * @returns {object[]} 上次之后攒下的条目。
 */
export function takeResumePending (snap) {
  if (!snap || !Array.isArray(snap.resumePending) || snap.resumePending.length === 0) return []
  const list = snap.resumePending
  snap.resumePending = []
  return list
}

/**
 * 记下一个开始跑的子代理。
 *
 * 只存名字，不存 id 之外的东西：闸门要说的那句话是「谁还在跑」，名字就是
 * 全部信息。`subagent/start` 那一刻 `agents.get(id)` 还能解析到它，取名字
 * 成功率高过 run end 那一刻。
 *
 * @param {object} snap - the session snapshot.
 * @param {string} childId - 子会话 id。
 * @param {string} [label] - 显示名，取不到就留空。
 */
export function noteChildStart (snap, childId, label) {
  if (!snap || typeof childId !== 'string' || childId === '') return
  const running = snap.runningChildren instanceof Map ? snap.runningChildren : new Map()
  running.set(childId, typeof label === 'string' && label !== '' ? label : childId.slice(0, 8))
  snap.runningChildren = running
}

/**
 * 划掉一个已经结束的子代理。
 *
 * 不判断它是不是还在跑：`subagent/end` 说结束了就是结束了，重复划掉是幂等的。
 * 一个子代理被中途 interrupt 掉也会走这条路，所以这里不能挑剔 stopReason。
 *
 * @param {object} snap - the session snapshot.
 * @param {string} childId - 子会话 id。
 */
export function noteChildEnd (snap, childId) {
  if (!snap || typeof childId !== 'string' || childId === '') return
  if (!(snap.runningChildren instanceof Map)) return
  snap.runningChildren.delete(childId)
}

/**
 * 把宿主报回来的活状态并进我们的表里（req-154）。
 *
 * 抽成纯函数是因为判定逻辑原来长在 index.js 的闭包里，碰不到宿主的测试只能
 * 靠读代码猜它对不对。真正需要的只有两件事：拿一份「谁还活着」的名单，
 * 和一张我们自己的表。
 *
 * 三条规矩：
 * - 只认 `kind === 'child'`。`diagnostic` 是宿主自己的簿记，不是主代理在等的活，
 *   把它们算进来会让一个没有欠账的会话永远收不了尾。
 * - 名单里 `activity === 'running'` 才算活着；查不到同样算死了。这一条是用户报
 *   的那个 bug 的正解：表比事实旧的时候，信名单不信表。
 * - 活着的清掉僵死记号（它可能被 send_message 唤醒过），死的记账并从在跑表里划掉。
 *
 * @param {object} snap - the session snapshot.
 * @param {Array<{id: string, kind: string, activity: string}>} rows - 宿主报的子孙名单。
 * @param {(childId: string) => string} labelOf - 拿子代理名字，取不到时自己退回 id。
 * @returns {{stale: string[], cleared: string[]}} 这次判死的与这次清掉的记号。
 */
export function applyChildActivity (snap, rows, labelOf) {
  const stale = []
  const cleared = []
  if (!snap || !(snap.runningChildren instanceof Map) || snap.runningChildren.size === 0) {
    return { stale, cleared }
  }
  if (!Array.isArray(rows)) return { stale, cleared }
  const activityOf = new Map()
  for (const row of rows) {
    if (!row || row.kind !== 'child') continue
    if (typeof row.id !== 'string' || row.id === '') continue
    activityOf.set(row.id, typeof row.activity === 'string' ? row.activity : '')
  }
  for (const childId of [...snap.runningChildren.keys()]) {
    if (activityOf.get(childId) === 'running') {
      // forgetStaleChild 不返回有没有删掉，所以先看一眼再调。
      if (snap.staleChildren instanceof Map && snap.staleChildren.has(childId)) {
        forgetStaleChild(snap, childId)
        cleared.push(childId)
      }
      continue
    }
    const label = typeof labelOf === 'function' ? labelOf(childId) : ''
    noteStaleChild(snap, childId, label, activityOf.get(childId) ?? 'absent')
    stale.push(childId)
    noteChildEnd(snap, childId)
  }
  return { stale, cleared }
}

/**
 * 还在跑的子代理名字。
 *
 * 交付闸门已经不用它了（req-135：子代理在跑可以空手收尾）。留着是因为
 * `checkChildLiveness` 拿它当「我以为是活的那些是谁」的名单，去问宿主状态。
 *
 * 排序是为了让同一批的两次拦截说同一句话：Map 的插入序取决于事件到达顺序，
 * 一次重放可能给出不同的次序，而闸门的文本要能被比对。
 *
 * @param {object} snap - the session snapshot.
 * @returns {string[]} 还在跑的名字，空的表示没有。
 */
export function runningChildren (snap) {
  if (!snap || !(snap.runningChildren instanceof Map) || snap.runningChildren.size === 0) return []
  return [...snap.runningChildren.values()].sort()
}

/**
 * 记一个「面板说在跑、宿主说停了」的子代理。
 *
 * 判死活的依据只能是宿主给的活动状态，不是我们自己那张 runningChildren 表：
 * 那张表靠事件累出来，子代理被外部掐掉、进程重启、事件丢失，它都还挂着。
 * 同一个子代理只喊一次，喊过就记进来，之后不再重复。
 *
 * @param {object} snap - the session snapshot.
 * @param {string} childId - 子会话 id。
 * @param {string} label - 显示名，取不到就留空。
 * @param {string} activity - 宿主报的活动状态。
 * @returns {boolean} 这次是不是新记的（false 表示之前已经喊过）。
 */
export function noteStaleChild (snap, childId, label, activity) {
  if (!snap || typeof childId !== 'string' || childId === '') return false
  const seen = snap.staleChildren instanceof Map ? snap.staleChildren : new Map()
  snap.staleChildren = seen
  if (seen.has(childId)) return false
  seen.set(childId, {
    id: childId,
    label: typeof label === 'string' ? label : '',
    activity: typeof activity === 'string' ? activity : 'inactive',
    notified: false,
  })
  return true
}

/**
 * 取走还没播报过的僵死子代理。
 *
 * 只是把它们标成已播报，不删记录：下一个 step 还会再核对一遍，删了就会
 * 把同一个死掉的队友重复播报十几次。真要它彻底消失，得等它从宿主列表里
 * 消失（`subagent/end` 或名单里查不到），那时由 forgetStaleChild 收尾。
 *
 * @param {object} snap - the session snapshot.
 * @returns {{id: string, label: string, activity: string}[]}
 */
export function takeStaleChildren (snap) {
  if (!snap || !(snap.staleChildren instanceof Map) || snap.staleChildren.size === 0) return []
  const out = []
  for (const entry of snap.staleChildren.values()) {
    if (entry.notified) continue
    entry.notified = true
    out.push({ id: entry.id, label: entry.label, activity: entry.activity })
  }
  return out
}

/**
 * 一个子代理重新活过来（或彻底离开名单），把它的僵死记录清掉。
 *
 * @param {object} snap - the session snapshot.
 * @param {string} childId - 子会话 id。
 */
export function forgetStaleChild (snap, childId) {
  if (!snap || !(snap.staleChildren instanceof Map) || typeof childId !== 'string') return
  snap.staleChildren.delete(childId)
}

/**
 * 本 turn 还能不能拦一次。
 *
 * 到上限就放行并记账——这是防死锁，不是许可。跟工具闸门同一个语义：
 * `maxBlockedPerTurn: 0` 表示不设上限，不是「一次都不拦」。
 *
 * @param {object} snap - the session snapshot.
 * @param {number} cap - 每轮上限，0 或不合法表示不设上限。
 * @returns {{allowed: boolean, spent: number}}
 */
export function deliverBudget (snap, cap) {
  if (!snap) return { allowed: false, spent: 0 }
  // 换 turn 就清零。写在这里而不是 enterTurn 里，是因为 enterTurn 只管工具闸门
  // 那套计数；把交付闸门的也塞进去，两套上限就绑在一起了。
  if (snap.deliverBlockedTurn !== snap.turn) {
    snap.deliverBlockedTurn = snap.turn
    snap.deliverBlockedInTurn = 0
  }
  const spent = Number.isFinite(snap.deliverBlockedInTurn) ? snap.deliverBlockedInTurn : 0
  const ceiling = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 0
  return { allowed: ceiling === 0 || spent < ceiling, spent }
}

/**
 * 记一次交付拦截。
 *
 * @param {object} snap - the session snapshot.
 */
export function noteDeliverBlocked (snap) {
  if (!snap) return
  if (snap.deliverBlockedTurn !== snap.turn) {
    snap.deliverBlockedTurn = snap.turn
    snap.deliverBlockedInTurn = 0
  }
  snap.deliverBlockedInTurn = (Number.isFinite(snap.deliverBlockedInTurn) ? snap.deliverBlockedInTurn : 0) + 1
}

/**
 * 本 turn 是否已经通过派发前检查。
 *
 * 只认同一 turn，且只认通过的：回读了但没通过，闸门照样拦——读一遍不等于改好了。
 *
 * @param {object} snap - the session snapshot.
 * @returns {boolean}
 */
export function preflightThisTurn (snap) {
  if (!snap || !Number.isFinite(snap.preflightTurn)) return false
  return snap.preflightTurn >= 0 && snap.preflightTurn === snap.turn && snap.preflightOk === true
}

/**
 * 从 team_task_get 的结果里抽出完整任务对象。
 *
 * `readTaskView` 只留 `status` 和 `id`（它服务的是状态流转），而派发前检查要看
 * 写作用域、描述、阻塞关系，所以这里另开一条。读不出来返回 null——读不到就不
 * 算通过，闸门该拦还是拦。
 *
 * @param {unknown} result - the `tools/post-execute` result.
 * @returns {object|null}
 */
export function readTaskDetail (result) {
  if (!result || typeof result !== 'object') return null
  if (result.isError === true) return null
  const candidates = []
  if (result.structured !== undefined) candidates.push(result.structured)
  if (result.value !== undefined) candidates.push(result.value)
  if (result.output !== undefined) candidates.push(result.output)
  const content = Array.isArray(result.content) ? result.content : []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (typeof block.text === 'string' && block.text.trim() !== '') {
      try {
        candidates.push(JSON.parse(block.text))
      } catch {
        // 不是 JSON 就算了，这一段没东西可读。
      }
    }
    if (block.json !== undefined) candidates.push(block.json)
  }
  for (const candidate of candidates) {
    const detail = unwrapTaskDetail(candidate)
    if (detail) return detail
  }
  return null
}

/**
 * 任务详情可能是裸对象、包在 `{ task }` 里、或者包在 `{ tasks: [...] }` 的第一条。
 *
 * @param {unknown} value - a candidate payload.
 * @returns {object|null}
 */
function unwrapTaskDetail (value) {
  if (!value || typeof value !== 'object') return null
  if (typeof value.status === 'string' && value.status !== '') return value
  if (value.task && typeof value.task === 'object') return unwrapTaskDetail(value.task)
  if (Array.isArray(value.tasks) && value.tasks.length > 0) {
    for (const task of value.tasks) {
      const detail = unwrapTaskDetail(task)
      if (detail) return detail
    }
  }
  return null
}

/**
 * 派发前那四项检查。
 *
 * 返回问题清单而不是布尔：拒绝理由要把问题原样说给模型听，否则它只知道「被拦
 * 了」，不知道该改哪一样。清单为空就是全过。
 *
 * @param {object|null} detail - the task read back by `team_task_get`.
 * @returns {string[]} 问题描述，空数组表示四项全过。
 */
// 宿主 team_task_get 吐出来的是驼峰（writeScopes / blockedBy），而工具入参是
// 菱形（write_scopes / blocked_by）。只认一种就永远读不到，闸门会一直拦——这条
// 曾经把「派发前先检查」拦死所有 spawn。两个名字都认。
function pickList (detail, snake, camel) {
  if (!detail || typeof detail !== 'object') return []
  if (Array.isArray(detail[snake])) return detail[snake]
  if (Array.isArray(detail[camel])) return detail[camel]
  return []
}

export function preflightProblems (detail) {
  if (!detail) return ['team_task_get 没读回任务，可能 id 不对或者这条任务已经不在板上。']
  const problems = []
  const status = typeof detail.status === 'string' ? detail.status : ''
  if (status === 'completed' || status === 'deleted') {
    problems.push(`这条任务已经是 ${status}，别再派出去——换一条，或者先把它 reopen。`)
  }
  const scopes = pickList(detail, 'write_scopes', 'writeScopes')
  if (scopes.length === 0) {
    problems.push('write_scopes 是空的。写清楚这次要动哪些文件或目录，不然两个人同时改同一个文件没人发现。')
  }
  const description = typeof detail.description === 'string' ? detail.description.trim() : ''
  if (description.length < PREFLIGHT_MIN_DESC) {
    problems.push(`description 只有 ${description.length} 个字，验收标准写不清。补到 ${PREFLIGHT_MIN_DESC} 字以上：做完什么样算完、拿什么验。`)
  }
  const blockedBy = pickList(detail, 'blocked_by', 'blockedBy')
  if (blockedBy.length > 0) {
    problems.push(`还被 ${blockedBy.join('、')} 挡着。上游没做完就派出去，回来的东西没法验收——先做上游，或者把这条的阻塞关系改掉。`)
  }
  return problems
}

/**
 * Resolve the session key for a hook payload.
 *
 * @param {unknown} agent - `exec.agent` or `payload.agent`.
 * @returns {string} the session key.
 */
export function sessionKey (agent) {
  const id = agent && typeof agent === 'object' ? agent.id : undefined
  if (typeof id === 'string' && id !== '') return id
  const session = agent && typeof agent === 'object' ? agent.session : undefined
  if (typeof session === 'string' && session !== '') return session
  const sid = session && typeof session === 'object' ? session.id : undefined
  return typeof sid === 'string' && sid !== '' ? sid : '__global__'
}

/**
 * Whether another tool is admitted for this step.
 *
 * `exec.toolSet` is the step's admission. The view is only trusted when it
 * already contains the tool being executed — that proves the lookup key is the
 * right one. A view that cannot even see the running tool is a failed lookup,
 * not evidence that the other tool is missing, and guessing "missing" there
 * would silently disable the gates.
 *
 * @param {unknown} exec - the tool execution.
 * @param {string} tool - the tool to look for.
 * @returns {{known: boolean, admitted: boolean}}
 */
export function toolAdmitted (exec, tool) {
  const toolSet = exec && typeof exec === 'object' ? exec.toolSet : undefined
  if (!toolSet || typeof toolSet !== 'object' || typeof toolSet.view !== 'function') {
    return { known: false, admitted: true }
  }
  try {
    const scope = exec && exec.agent && typeof exec.agent === 'object' ? exec.agent : undefined
    const view = toolSet.view(scope)
    if (!view || typeof view.has !== 'function') return { known: false, admitted: true }
    const self = exec && typeof exec.name === 'string' ? exec.name : ''
    if (self === '' || !view.has(self)) return { known: false, admitted: true }
    return { known: true, admitted: view.has(tool) }
  } catch {
    return { known: false, admitted: true }
  }
}

/**
 * Record one task's latest state.
 *
 * Called from two places that both describe the same fact — the mutation's tool
 * result and the session's own `team/task` event — so it must be idempotent.
 *
 * @param {object} snap - the session snapshot.
 * @param {{id?: string, status?: string}} task - the task view.
 */
export function noteTask (snap, task) {
  if (!snap || !task) return
  const id = typeof task.id === 'string' && task.id !== '' ? task.id : ''
  if (id === '') return
  const status = typeof task.status === 'string' ? task.status : ''
  if (status === '') return
  const previous = snap.tasks.get(id)
  const next = { status }
  // Keep the subject for the purge reminder and the archive row: the reminder
  // reads better with a name, and an archived task with no title is not worth
  // keeping. Absent on a `team/task` event that only carries a status change,
  // so inherit what was already known instead of overwriting with nothing.
  const subject = typeof task.subject === 'string' && task.subject !== ''
    ? task.subject
    : previous && typeof previous.subject === 'string' ? previous.subject : undefined
  if (subject !== undefined) next.subject = subject
  // 派给谁了。这是「这条活已经派出去了」唯一的持久证据：任务板上的 in_progress
  // 只说明有人接了，不说明那个人还活着。宿主给的名字两种写法都见过
  // （工具入参是 owner 语义的 name，事件里是 ownerName），一起认。
  const owner = typeof task.ownerName === 'string' && task.ownerName !== ''
    ? task.ownerName
    : typeof task.owner === 'string' && task.owner !== ''
      ? task.owner
      : previous && typeof previous.owner === 'string' ? previous.owner : undefined
  if (owner !== undefined) next.owner = owner
  snap.tasks.set(id, next)
}

/**
 * 已经派给子代理、还没关掉的任务。
 *
 * 任务板上写着 in_progress 只代表「有人接过」，不代表那个人还在跑——DSH 崩一次，
 * 子代理全没了，任务板照旧显示进行中。所以要判死活只能看子代理，这张名单是
 * 「该去核实谁」的输入，不是答案本身。
 *
 * @param {object} snap - the session snapshot.
 * @returns {Array<{id: string, subject?: string, owner: string}>}
 */
export function dispatchedTasks (snap) {
  const tasks = snap && snap.tasks instanceof Map ? snap.tasks : new Map()
  const claimed = snap && snap.claimed instanceof Set ? snap.claimed : new Set()
  const out = []
  for (const [id, task] of tasks) {
    if (task.status === 'completed' || task.status === 'deleted') continue
    const owner = typeof task.owner === 'string' && task.owner !== ''
      ? task.owner
      : claimed.has(id) ? '（记不清名字了）' : ''
    if (owner === '') continue
    out.push({ id, subject: task.subject, owner })
  }
  return out
}

/**
 * The tasks still standing on the board.
 *
 * The panel and the row list render this instead of the raw map. `taskStats` is
 * deliberately left alone: `litterNudge` reads `stats.open` to decide whether
 * work is outstanding, and teaching it about a view filter would change what the
 * gate means.
 *
 * @param {object} snap - the session snapshot.
 * @returns {Array<{id: string, status: string, subject?: string}>}
 */
export function openTasks (snap) {
  const tasks = snap && snap.tasks instanceof Map ? snap.tasks : new Map()
  const out = []
  for (const [id, task] of tasks) {
    if (task.status === 'completed' || task.status === 'deleted') continue
    out.push({ id, ...task })
  }
  return out
}

/**
 * The completed tasks the model has not cleaned up yet.
 *
 * @param {object} snap - the session snapshot.
 * @returns {Array<{id: string, status: string, subject?: string}>}
 */
export function completedTasks (snap) {
  const tasks = snap && snap.tasks instanceof Map ? snap.tasks : new Map()
  const out = []
  for (const [id, task] of tasks) {
    if (task.status !== 'completed') continue
    out.push({ id, ...task })
  }
  return out
}

/**
 * Remember that a task completed and now needs deleting.
 *
 * @param {object} snap - the session snapshot.
 * @param {string} taskId - the task that just completed.
 */
export function notePurge (snap, taskId) {
  if (!snap || typeof taskId !== 'string' || taskId === '') return
  if (!(snap.pendingPurge instanceof Set)) snap.pendingPurge = new Set()
  snap.pendingPurge.add(taskId)
}

/** Drop a task from the purge queue — either it was deleted, or we gave up. */
export function clearPurge (snap, taskId) {
  if (!snap || !(snap.pendingPurge instanceof Set)) return
  snap.pendingPurge.delete(taskId)
  if (snap.purgeNudged instanceof Map) snap.purgeNudged.delete(taskId)
}

/**
 * How many tasks the board has in each state.
 *
 * Derived, not counted: a session that reconnects mid-conversation replays its
 * own log, and a session that was resumed after a restart has its whole history
 * there. An incrementing counter would either double count the replay or start
 * from zero and forget that the board has records — and the latter would make
 * the dispatch gate reject a session that had already built tasks.
 *
 * @param {object} snap - the session snapshot.
 * @returns {{created: number, completed: number, open: number}}
 */
export function taskStats (snap) {
  const tasks = snap && snap.tasks instanceof Map ? snap.tasks : new Map()
  let completed = 0
  for (const task of tasks.values()) {
    if (task.status === 'completed') completed += 1
  }
  const created = tasks.size
  return { created, completed, open: created - completed }
}

/**
 * Replay a session's own log into its snapshot.
 *
 * The plugin's state lives in the host process, and a headless run is a new
 * process every time. Without this, resuming a session with `--session-id`
 * starts with an empty snapshot: the gate would demand a task the session had
 * already created, and the litter reminder would never fire.
 *
 * Only the task/mode events are read — the same ones this plugin already
 * observes live — so a replay reconstructs exactly the state the live observer
 * would have produced.
 *
 * @param {object} snap - the session snapshot.
 * @param {unknown} session - the host session (`session.events` / `snapshotEvents`).
 * @returns {boolean} whether a replay actually happened.
 */
export function replaySession (snap, session) {
  if (!snap || snap.replayed) return false
  snap.replayed = true
  if (!session || typeof session !== 'object') return false
  let events
  try {
    if (Array.isArray(session.events)) events = session.events
    else if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents()
  } catch {
    return false
  }
  if (!Array.isArray(events)) return false
  for (const event of events) {
    applyTeamEvent(snap, event)
  }
  return true
}


/**
 * Fold one session event into the snapshot.
 *
 * @param {object} snap - the session snapshot.
 * @param {unknown} event - a session event.
 */
export function applyTeamEvent (snap, event) {
  if (!snap || !event || typeof event !== 'object') return
  const data = event.data && typeof event.data === 'object' ? event.data : undefined
  if (event.type === 'team/mode') {
    // Team mode is a prerequisite for the board tools to exist at all.
    snap.boardMissing = !(data && data.enabled === true)
    return
  }
  if (event.type === 'team/task') {
    const task = data && typeof data === 'object' ? data.task : undefined
    if (!task || typeof task !== 'object') return
    // A deleted task is gone from the board, not completed.
    if (task.status === 'deleted') {
      snap.tasks.delete(task.id)
      // Deleting is exactly what the purge reminder asks for, so a delete
      // retires the entry without waiting for the next turn to notice.
      clearPurge(snap, task.id)
    } else {
      noteTask(snap, task)
    }
  }
}

/**
 * Queue every task the board already shows as completed.
 *
 * Only needed once per process: a resumed session replays its log, and the
 * earlier process's in-memory queue died with it. Without this the reminder
 * stops after a restart and completed tasks stay on the board forever — the
 * opposite of what the setting promises.
 *
 * Once per process, not once per turn. A task that was asked about and given up
 * on is still `completed` on the board, so re-seeding every turn would queue it
 * again and nag forever — which is exactly what the limit exists to prevent.
 *
 * @param {object} snap - the session snapshot.
 * @returns {number} how many ids were queued.
 */
export function seedPurgeFromBoard (snap) {
  if (!snap || snap.purgeSeeded) return 0
  snap.purgeSeeded = true
  if (!(snap.pendingPurge instanceof Set)) snap.pendingPurge = new Set()
  let queued = 0
  for (const task of completedTasks(snap)) {
    if (snap.pendingPurge.has(task.id)) continue
    snap.pendingPurge.add(task.id)
    queued += 1
  }
  return queued
}

/**
 * Whether a tool result says the tool does not exist in this session.
 *
 * The board tools are only registered while the session's Team mode is on, so a
 * call to one on a Team-off session fails as an unknown tool. That failure is
 * the only reliable evidence from inside a tool hook that the board is not
 * there — and demanding a tool the session cannot call would block every honest
 * dispatch.
 *
 * @param {unknown} result - the `tools/post-execute` result.
 * @returns {boolean}
 */
export function looksLikeUnknownTool (result) {
  if (!result || typeof result !== 'object') return false
  const code = result.error && typeof result.error === 'object' ? result.error.code : undefined
  if (typeof code === 'string' && /UNKNOWN_TOOL|UNKNOWN TOOL|NOT_FOUND/i.test(code)) return true
  const text = []
  const walk = (value, depth) => {
    if (depth > 3 || value === null || value === undefined) return
    if (typeof value === 'string') { text.push(value); return }
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return }
    if (typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        if (key === 'content' || key === 'text' || key === 'message' || key === 'error') walk(item, depth + 1)
      }
    }
  }
  walk(result, 0)
  return /unknown tool|未注册|not a known tool/i.test(text.join(' '))
}

/**
 * The tool's arguments, whether the host handed over an object or raw JSON.
 *
 * @param {unknown} exec - the tool execution.
 * @returns {object} a plain object; empty when the arguments cannot be read.
 */
export function readArguments (exec) {
  const args = exec && typeof exec === 'object' ? exec.arguments : undefined
  if (args && typeof args === 'object' && !Array.isArray(args)) return args
  if (typeof args === 'string' && args !== '') {
    try {
      const parsed = JSON.parse(args)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }
  return {}
}

/** The tool name of an execution, or an empty string. */
export function toolName (exec) {
  const name = exec && typeof exec === 'object' ? exec.name : undefined
  return typeof name === 'string' ? name : ''
}

/**
 * Read a task status out of a tool result, tolerating every shape the host
 * might use.
 *
 * The board returns a task view with `status` and `revision`. A result that
 * cannot be parsed simply contributes nothing: a ledger line is worth less than
 * the step it would break.
 *
 * @param {unknown} result - the `tools/post-execute` result.
 * @returns {{status: string, id: string} | null}
 */
export function readTaskView (result) {
  if (!result || typeof result !== 'object') return null
  if (result.isError === true) return null
  const candidates = []
  if (result.structured !== undefined) candidates.push(result.structured)
  if (result.value !== undefined) candidates.push(result.value)
  if (result.output !== undefined) candidates.push(result.output)
  const content = Array.isArray(result.content) ? result.content : []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (typeof block.text === 'string' && block.text.trim() !== '') {
      try {
        candidates.push(JSON.parse(block.text))
      } catch {
        // Not JSON: nothing to read from this block.
      }
    }
    if (block.json !== undefined) candidates.push(block.json)
  }
  for (const candidate of candidates) {
    const view = unwrapTaskView(candidate)
    if (view) return view
  }
  return null
}

/**
 * Accept a task view whether it is bare, wrapped in `{ task }`, or wrapped in a
 * page (`{ tasks: [...] }`) whose first entry is the mutation's own result.
 *
 * @param {unknown} value - a candidate payload.
 * @returns {{status: string, id: string} | null}
 */
function unwrapTaskView (value) {
  if (!value || typeof value !== 'object') return null
  if (typeof value.status === 'string' && value.status !== '') {
    return { status: value.status, id: typeof value.id === 'string' ? value.id : '' }
  }
  if (value.task && typeof value.task === 'object') return unwrapTaskView(value.task)
  if (Array.isArray(value.tasks) && value.tasks.length > 0) {
    for (const task of value.tasks) {
      const view = unwrapTaskView(task)
      if (view) return view
    }
  }
  return null
}

/**
 * The append-only ledger.
 *
 * One JSON object per line. Writes are best-effort: a ledger that cannot be
 * written must never fail the tool call it describes.
 *
 * @param {{path: () => string, enabled: () => boolean, logger?: object}} options
 */
export function createLedger ({ path, enabled, logger }) {
  return {
    /**
     * @param {object} entry - fields to record; `ts` is added here.
     */
    write (entry) {
      try {
        if (!enabled()) return
        const target = path()
        if (typeof target !== 'string' || target === '') return
        appendFileSync(target, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`)
      } catch (error) {
        logger?.warn?.('[team-dispatch] ledger write failed: %s', String(error?.message ?? error))
      }
    },
  }
}


/**
 * 台账里这个会话派过多少次。内存计数活不过一个进程，headless 每轮新进程
 * 都会把它清零，上限就永远到不了；台账是跨进程的，所以按行数再数一遍。
 */
/** 本会话派过的代理名（台账 owner 列），展示按会话过滤用。 */
export function dispatchOwners (text, session) {
  const names = new Set()
  if (typeof text !== 'string' || text === '' || typeof session !== 'string' || session === '') return names
  const bare = (value) => (value.startsWith('session-') ? value.slice(8) : value)
  const target = bare(session)
  for (const line of text.split('\n')) {
    if (!line.includes('"event":"dispatch"')) continue
    try {
      const row = JSON.parse(line)
      const rowSession = typeof row.session === 'string' ? row.session : ''
      if (bare(rowSession) !== target) continue
      if (typeof row.owner === 'string' && row.owner !== '') names.add(row.owner)
    } catch {}
  }
  return names
}

export function countDispatches (text, session) {
  if (typeof text !== 'string' || text === '' || typeof session !== 'string' || session === '') return 0
  const tag = `"session":"${session}"`
  let count = 0
  for (const line of text.split('\n')) {
    if (line.includes(tag) && line.includes('"event":"dispatch"')) count += 1
  }
  return count
}
