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
import { dispatchedTasks, pendingDirections, preflightThisTurn, reuseSkipThisTurn, reuseWakeThisTurn, rosterMatchThisTurn, runningChildren, taskStats } from './state.js'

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

/** 每轮最多拦几次。非数字就按 3 算，跟以前那行内联判断一个意思。 */
function blockCap (cfg) {
  return Number.isFinite(cfg.maxBlockedPerTurn) ? Math.max(0, Math.floor(cfg.maxBlockedPerTurn)) : 3
}

/**
 * 记下「本会话已经写过需求清单」。
 *
 * 只是内存里的快路径。真判据在磁盘上（需求文件条数 > 0），因为 snapshot 会被
 * MAX_SESSIONS 淘汰，headless 每轮还是新进程。这一格丢了不影响结论，只让下一次
 * 调用多读一个文件。
 *
 * @param {object} snap - the session snapshot.
 */
export function noteRequirementSeeded (snap) {
  if (!snap) return
  snap.requirementSeeded = true
  // 除了「写过」，还记「哪一轮写的」。两本账清空之后，光凭写过没有分不清
  // 「这轮刚梳理过」和「上个月梳理过」——收尾后接着派活那种情况，清单是空的、
  // 手上的活是真的，中间那句「你该写下来了」只有 turn 能判断（req-177）。
  if (Number.isFinite(snap.turn)) snap.requirementSeededTurn = snap.turn
}

/** A non-blocking note the hook can either honour or drop. */
export function note (kind, extra) {
  return { kind, ...extra }
}

// 内存戳和磁盘判据任一成立就算梳理过。磁盘那份由 index.js 读好传进来——
// guard 保持纯函数，不碰文件系统。
function seededAlready (snap, requirementSeeded) {
  if (requirementSeeded === true) return true
  return Boolean(snap && snap.requirementSeeded === true)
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
 * @param {boolean} [input.requirementSeeded] - 调用方从磁盘读出来的「清单已经写过」。
 *   不传就只看内存戳，那是旧行为。
 * @returns {{kind: 'allow'|'deny'|'allow-over-cap', event: string, reason?: string, code?: string, info?: object}}
 */
export function decideSpawn ({ snap, cfg, tool, owner, boardAvailable = true, roster = [], rosterSize = 0, teamCap = 0, spawnTotal = 0, requirementSeeded, readyAgents = null }) {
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
  // Gate 1.5 — 需求清单先梳理。用户要的是「先把用户需求整理好放进清单再开始
  // 下一步」，所以这里拦的是「本会话一次都没写过清单就派活」。
  // 放在串行声明之前：声明串行也不是跳过梳理需求的理由。
  // 「写过没有」认两处：内存戳，和调用方从需求文件读出来的条数。后者才是跨轮、
  // 跨进程、snapshot 被淘汰之后都还成立的那一份——只有内存戳的时候，headless
  // 每轮新进程都会重新拦一次。
  // 上限照旧生效，拦满之后放行，否则一个不知道怎么建清单的模型会被彻底锁死。
  if (cfg.requirementGate === true && !seededAlready(snap, requirementSeeded) && snap.deniedInTurn < blockCap(cfg)) {
    return {
      kind: 'deny',
      event: 'deny',
      code: CODE.REQUIREMENTS_REQUIRED,
      reason: [
        `需求清单还是空的，${tool} 被拒绝。`,
        '下一步：先用 team_requirement action=sync 把用户从头到尾提的要求一次性写进清单',
        '（items 一条一行，已经做完的加 "[x] " 前缀）。写完这一次就放行这一道；',
        '清单跟任务板是两件事：任务板记派出去的活，这里记用户说过的要求。',
        '确实没有要记的（比如这次只是问一句、没有可执行的活），用 team_requirement action=add text="..." scope=skip 标一下',
        '——它只记「看过、判定不用记」，不进上下文也不上面板，同样放行。',
      ].join(''),
      owner,
    }
  }
  // Gate 1.6 — 插了话，但这次的新要求还没写进清单。上一道管「一条都没写过」，
  // 写过之后就再不拦；用户中途补的要求就没人管了，所以单独一道。
  // 复用 REQUIREMENTS_REQUIRED 而不新开码：对模型来说这是同一个动作
  // （写清单），两种情况的差别只在措辞，新码会牵动 client 字典和既有断言。
  // 判据是内存戳：插话是当轮的事实，跨进程没有意义。上限照旧，拦满就放行。
  if (cfg.requirementGate === true && snap.requirementPending === true && snap.deniedInTurn < blockCap(cfg)) {
    return {
      kind: 'deny',
      event: 'deny',
      code: CODE.REQUIREMENTS_REQUIRED,
      reason: [
        `插话之后这次的新要求还没进清单，${tool} 被拒绝。`,
        '下一步：用 team_requirement action=add 把刚说的这条加进去',
        '（做完的加 "[x] " 前缀，例如 team_requirement action=add items=["修一下登录超时"]）。',
        '写完这一次就放行。不写的话，team_task_create 和 subagent 都会被拒——',
        '清单记用户说过的要求，任务板记派出去的活，两件事。',
        '这次确实没什么可记的，就 team_requirement action=add text="..." scope=skip 标一下，同样放行。',
      ].join(''),
      owner,
    }
  }
  if (snap.soloAck) {    return {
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

  // Gate 4.6 — 团队规模上限。判的是「这个会话一共派过几个」，不是「现在几个在
  // 跑」：要防的是流水线——一个接一个地新开，跑完就换人，并发数永远是 1，看
  // 并发数等于没设上限。数到上限就拒，并告诉他两条路：要么把活归给已有方向，
  // 要么自己去右键面板把上限调上去。
  //
  // 0 表示不设限，所以这里必须显式判 `teamCap > 0`，否则默认值被读坏成 0 时
  // 会把所有派发拒掉。
  if (teamCap > 0 && spawnTotal >= teamCap) {
    return {
      kind: 'deny',
      event: 'deny',
      code: CODE.TEAM_CAP_REACHED,
      reason: [
        `本会话已经派过 ${spawnTotal} 个代理，到了团队数量上限 ${teamCap}，${tool} 被拒绝。`,
        '下一步二选一：① 把这次的活归到已有方向，用 send_message 交给那个方向上的老代理；',
        '② 确实要扩编，就在输入框图标右键的快速设置里，或者设置页的「智能体调度」里，',
        `把团队数量上限调大（比如从 ${teamCap} 调到 ${teamCap + 4}），再派。`,
        '同类的事归给同一个代理，不是为每件小事新开一个——这才是并行，不是流水线。',
      ].join(''),
      owner,
    }
  }
  // 团队规模上限。数的是本会话累计派出去的代理数，不是当前并发：要防的是
  // 流水线——跑完一个换一个，并发永远是 1，按并发算的上限永远看不出超。
  // 0 或不设值表示不设限，那样整段跳过。
  // 排在复用闸门之前：先看该不该复用，再谈还能不能再开。反过来会把「已经到顶
  // 了该复用」错报成「先随便复用一下」，两件事的下一步动作不一样。
  const teamCapLimit = Math.trunc(Number(teamCap))
  if (Number.isFinite(teamCapLimit) && teamCapLimit > 0 && spawnTotal >= teamCapLimit && snap.deniedInTurn < blockCap(cfg)) {
    return {
      kind: 'deny',
      event: 'deny',
      code: CODE.TEAM_CAP_REACHED,
      reason: [
        `本会话已经派了 ${spawnTotal} 个子代理，团队上限是 ${teamCapLimit}，${tool} 被拒绝。`,
        '下一步：同一方向的小事归给已经在跑的那个代理，用 send_message 派给它，',
        '不要为每件小事新开一个——一个方向一个代理，同类活归同一个。',
        '这个上限在输入框图标的右键面板里可以改，改完下一次派发就按新值算。',
      ].join(''),
      info: { code: CODE.TEAM_CAP_REACHED, cap, spawnTotal },
      owner,
    }
  }
  // Gate 5 — 复用优先。这条以前只是 prompt 里的一句话：台账 72 次 dispatch 只有
  // 5 次 roster_hit，说明「先看花名册」全靠自觉。它只在调用方真给了候选时才拦：
  // 没有候选就不知道有老代理可复用，在那里拒绝等于拦住诚实的派发。
  //
  // 这一段必须排在「板子上已经有任务」那道放行之前。原来那句提前 return 写在
  // 这里，而 spawn 前建任务是硬门槛——走到 spawn 时 created 必然大于 0，于是
  // 每次都从那一行放行，下面两道复用闸门一次都执行不到。台账 11000+ 行里
  // TEAM_REUSE_REQUIRED 出现 0 次、allow 的 reason 只有 task-board-present 和
  // board-unavailable，就是这个提前返回造成的：整条规则是死代码。
  // 两道闸门判的是「要不要复用」，跟「板子上有没有任务」没有关系，不该被它短路。
  // 判的是「花名册里有没有老代理」，不是「这次文本匹配到几个」。原来用后者，
  // 于是新任务的描述只要跟历史记录措辞不像，候选就是空数组，两道闸门一起跳过——
  // 这就是五十多次派发只留下八条 skip 的原因：闸门只在措辞撞上的时候存在。
  // 空花名册照样放行：没有老代理可复用，拦下来只会逼人写假理由。
  if (rosterSize > 0 && cfg.reusePolicy !== 'new' && !rosterMatchThisTurn(snap)) {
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
        `花名册里已经有 ${rosterSize} 个老代理，职责可能跟这次重叠${named.length > 0 ? `：${named.join('、')}` : ''}，${tool} 被拒绝。`,
        '下一步：先 team_roster action=match（query 写这次的任务描述）确认候选，或直接 send_message 唤醒其中一个，',
        '并在消息里补「上次之后发生了什么 / 卡在哪 / 下一步做什么」。',
        '确实要新开，就在回复里说明为什么这些候选都不合适，然后本 turn 再派。',
      ].join(''),
      owner,
    }
  }
  // Gate 5.5 — 看过花名册、候选也找到了，却还是新开一个。前面那道只管「一眼没
  // 看过」，模型随手 match 一次就绕过去了——这就是用户说的「根本卡的不严」：闸门
  // 验的是动作，不是结论。这一道看结论：本 turn 咨询到的候选里，只要有一个的职责
  // 范围跟这次任务真重叠，就必须先说明为什么不用它。
  //
  // 出口只有一个：显式放弃（team_roster action=skip query="为什么"），或者真的
  // 唤醒了一个。以前出口是「拦过一次就放行」，模型什么都不用说也能过——用户
  // 说的「卡的不严」正是这个。理由要写成一条可核对的记录，不是回复里的一句话，
  // 因为插件读不到回复正文。
  if (cfg.reusePolicy !== 'new' && rosterSize > 0 &&
      rosterMatchThisTurn(snap) && !reuseSkipThisTurn(snap) && !reuseWakeThisTurn(snap)) {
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
        `这次要派的活跟老代理 ${named.join('、')} 的职责范围重叠，${tool} 被拒绝。`,
        '下一步二选一，不要含糊过去：',
        `① 用 send_message 唤醒 ${named[0]} 接着做，消息里补「上次之后发生了什么 / 卡在哪 / 下一步做什么」；`,
        '② 确实要新开，就调 team_roster action=skip query="为什么这些候选都不合适"，把理由写成一条记录，',
        '再派一次——本 turn 记过就放行。只写进回复不算，插件读不到回复正文。',
        '新开一个从零调研的代理，等于把老代理已经踩过的坑重新踩一遍，这是这条规则要防的浪费。',
      ].join(''),
      owner,
      forced: true,
    }
  }
  // Gate 4.7 — 派出去的新代理，方向必须当场进台账。
  //
  // 台账同一份数据喂两处：系统提示里那张「每个代理在做什么」，和面板上的
  // 方向列表。派了不记，两处都看不见它——主代理下一轮照着旧名单派活，方向
  // 和人数一起漂，用户以为插件在管方向，其实什么都没管。所以不是提醒，是拦住。
  const missingDirections = pendingDirections(snap)
  if (missingDirections.length > 0 && snap.deniedInTurn < blockCap(cfg)) {
    return {
      kind: 'deny',
      event: 'deny',
      code: CODE.DIRECTION_REQUIRED,
      reason: [
        `刚派出去的 ${missingDirections.join('、')} 还没有在台账里写方向，${tool} 被拒绝。`,
        '下一步：team_roster action=append name=<名字> scope=<这个方向负责什么> done=<这一轮干什么>，写完再继续。',
        '台账同时喂给系统提示和面板：不写，下一轮注入里就没有它，主代理会照着旧名单派活。',
        '合并过方向也一样——合并完要给空出来的代理 append 一个新方向，它才算真的在做事。',
      ].join(''),
      owner,
    }
  }
  const cap = blockCap(cfg)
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
  // 板子上已经有任务 = 「先建任务再派活」这条已经满足。放行写在两道复用闸门
  // 之后：它们判的是「要不要复用」，跟板子上有没有任务没关系。原来这一句在
  // 闸门之前，而 spawn 前建任务是硬门槛，于是它每次都短路掉下面两道，整条
  // 复用规则成了死代码。
  // Gate 4.8 — 派谁。用户要求：主代理只能派台账里已经写好方向的代理。没给
  // name、名字不在台账上、在台账上但方向是空的，三种都拒。排在放行之前，
  // 但让前面几道理由更具体的闸门先说话。
  // readyAgents 为 null 表示台账读不出来（不是「台账是空的」）：读不出来就
  // 等于不知道有哪些方向，这时拦人只是在拦诚实派发，跳过这道闸门。
  // Gate 4.9 — 名字得看得出在做什么。用户要求子代理用有意义的名字，而名字
  // 只在创建时能传一次、之后没有改名通道，所以 `t1` / `agent-3` 这种编号
  // 一旦派出去就永久挂在面板和台账上。放到这里挡，代价只在第一次。
  {
    const spawnOwner = typeof owner === 'string' ? owner.trim() : ''
    if (/^(?:t|agent)[-_]?\d+$/i.test(spawnOwner)) {
      return {
        kind: 'deny',
        event: 'deny',
        code: CODE.NAME_REQUIRED,
        reason: [
          `${tool} 用了编号名 ${spawnOwner}，被拒绝。`,
          '用户设的规矩：子代理要有能看出在做什么的名字，比如 `roster-parse`、`icon-enlarge`。',
          `下一步：把 name 换成描述这件事的名字（看它在干什么，不看它是第几个），再派一次。`,
          '名字创建后改不了，编号会让面板和台账事后读不出谁在做什么。',
        ].join(''),
        owner,
      }
    }
  }
  if (Array.isArray(readyAgents)) {
    const spawnOwner = typeof owner === 'string' ? owner.trim() : ''
    if (!readyAgents.includes(spawnOwner)) {
      return {
        kind: 'deny',
        event: 'deny',
        code: CODE.DIRECTION_REQUIRED,
        reason: [
          spawnOwner === '' ? `${tool} 没给 name，被拒绝。` : `台账里没有 ${spawnOwner} 的方向，${tool} 被拒绝。`,
          '用户设的规矩：只能派台账里已经写好方向的代理。下一步二选一——',
          '① 这个方向已经有代理，直接 send_message 唤醒它，别新开；',
          `② 确实要新开，先 team_roster action=append name=${spawnOwner === '' ? '<名字>' : spawnOwner} scope=<这个方向负责什么> done=<下一步干什么>，再派。`,
          '台账同时喂给系统提示和右侧面板：不写方向就没有这一行，下一个 spawn 会被同一道闸门挡回来。',
        ].join(''),
        owner,
      }
    }
  }
  if (taskStats(snap).created > 0) {
    return { kind: 'allow', event: 'allow', reason: 'task-board-present', owner }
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
 * @param {boolean} [input.requirementSeeded] - 调用方从磁盘读出来的「清单已经写过」。
 * @returns {{kind: 'allow'} | {kind: 'deny', reason: string, info: object}}
 */
export function decideTaskCreate ({ args, snap, cfg, boardAvailable = true, requirementSeeded }) {
  // 需求闸门先过。描述里承诺「建任务和派发都会被拒」，这里不拦就成了一句空话。
  // 团队模式关掉时连建任务工具都没有，板子不可用就跳过这道。
  // 判据跟 spawn 那条一样：内存戳或磁盘条数，任一成立就算写过。
  if (boardAvailable && cfg && cfg.requirementGate === true && snap &&
      !seededAlready(snap, requirementSeeded) && snap.deniedInTurn < blockCap(cfg)) {
    return {
      kind: 'deny',
      event: 'deny',
      code: CODE.REQUIREMENTS_REQUIRED,
      reason: [
        '需求清单还是空的，team_task_create 被拒绝。',
        '下一步：先用 team_requirement action=sync 把用户从头到尾提的要求写进清单',
        '（items 一条一行，已经做完的加 "[x] " 前缀），再回来建任务。',
        '任务板记派出去的活，清单记用户说过的要求——先把要求对齐了，任务才建得对。',
        '确实没有要记的，用 team_requirement action=add text="..." scope=skip 标一下，同样放行。',
      ].join(''),
      info: { code: CODE.REQUIREMENTS_REQUIRED },
    }
  }
  // 插话之后那道，跟 spawn 同一套判据。板子不可用时不拦——团队模式关掉时
  // 连建任务工具都没有，那道闸门无从满足。
  if (boardAvailable && cfg && cfg.requirementGate === true && snap &&
      snap.requirementPending === true && snap.deniedInTurn < blockCap(cfg)) {
    return {
      kind: 'deny',
      event: 'deny',
      code: CODE.REQUIREMENTS_REQUIRED,
      reason: [
        '插话之后这次的新要求还没进清单，team_task_create 被拒绝。',
        '下一步：用 team_requirement action=add 把刚说的这条加进去',
        '（做完的加 "[x] " 前缀），再回来建任务。',
        '写完这一次就放行。不写的话，建任务和派人都过不去。',
        '这次确实没什么可记的，就 team_requirement action=add text="..." scope=skip 标一下。',
      ].join(''),
      info: { code: CODE.REQUIREMENTS_REQUIRED },
    }
  }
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
  // A teammate still running is not litter, it is work in flight. Asking to
  // "close out the batch" while a child is mid-run turns a wait into a chore:
  // the lead cannot complete a task whose worker has not reported yet.
  if (runningChildren(snap).length > 0) return ''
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
 * 静止态起跑时的那条：任务板上有派出去的活，子代理却一个都没在跑。
 *
 * 用户报的就是这个场景：DSH 崩了一次，所有会话都断了，他给主对话发「继续」，
 * 主对话去看任务板——板上写着 in_progress，于是它以为队友还在跑，继续等或者
 * 干脆不管了。任务板在这里是骗人的：只要派出去过，无论干活的那个还在不在，
 * 状态都停在 in_progress。
 *
 * 所以这条不判断死活（判不了，快照可能整个是新的），只做一件事：把「去看子代理
 * 的真实状态」这个动作钉在它下一步上。一 turn 一条，`runningChildren` 有人就不发
 * ——插话时队友还在跑，那不是静止态。
 *
 * @param {object} input
 * @param {object} input.snap - the session snapshot.
 * @returns {string} the notice text, or '' when this is not a cold start.
 */
export function coldStartNudge ({ snap }) {
  if (!snap) return ''
  if (snap.coldNudgedTurn === snap.turn) return ''
  // 有队友在跑就不是静止态。这一条专治「一个人都不在，板上却全是进行中」。
  if (runningChildren(snap).length > 0) return ''
  const waiting = dispatchedTasks(snap)
  if (waiting.length === 0) return ''
  const who = waiting.slice(0, 4).map((task) => {
    const subject = typeof task.subject === 'string' && task.subject !== '' ? `「${task.subject}」` : task.id
    return `${subject}→${task.owner}`
  }).join('、')
  const more = waiting.length > 4 ? `等 ${waiting.length} 条` : ''
  return [
    `任务板上有 ${waiting.length} 条已经派出去、还挂着进行中的活（${who}${more}），但现在一个子代理都没在跑。`,
    '任务板上的「进行中」只说明派出去过，不说明干活的那个还活着——DSH 重启、进程被掐、会话断开之后，',
    '板子照旧显示进行中，而子代理早就没了。所以这一轮开头先去看子代理的真实运行状态：',
    'list_agents 读一遍，按名字对上面这几个 owner。',
    '还在跑的继续等它；不在的那些，按「中断」处理——send_message 带上「上次之后发生了什么 / 卡在哪 / 下一步做什么」',
    '把它救回来，救不回来再由你自己接手。别拿任务板的状态当子代理的心跳。',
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

/**
 * Tools that ask "are we there yet".
 *
 * `wait_agent` is the worst of them: it blocks until the child reports, so a
 * model that calls it in a loop spends every step timing out instead of ending
 * the turn — and ending the turn is how you wait in this host, because the
 * result arrives as a new message. `list_agents` is cheap but the same mistake:
 * it answers a question the plugin already answered.
 *
 * Reuse of a finished teammate is a different call and stays allowed: that
 * `send_message` has a job to do, and it is not a poll.
 */
export const POLL_TOOLS = Object.freeze(new Set(['wait_agent', 'list_agents']))

/**
 * Refuse a poll while a teammate is still running.
 *
 * The rule this enforces is the host's own: a running child is waited on by
 * ending the turn, not by watching it. Watching costs a full request per check,
 * and every check that times out costs another — money spent to learn nothing,
 * because the answer arrives on its own either way.
 *
 * Silence when nothing is running: `list_agents` on an idle tree is a honest
 * question with a real answer, and blocking it would break roster lookup.
 *
 * @param {object} input
 * @param {string} input.tool - the tool name being called.
 * @param {object} input.snap - the session snapshot.
 * @returns {{kind: string, reason?: string, info?: object}} allow or deny.
 */
export function decidePoll ({ tool, snap } = {}) {
  if (!POLL_TOOLS.has(tool)) return { kind: 'allow' }
  const running = runningChildren(snap)
  if (running.length === 0) return { kind: 'allow' }
  const who = running.slice(0, 3).join('、')
  return {
    kind: 'deny',
    reason: `子代理 ${who} 还在跑，不用查它。`
      + '这一轮直接结束就是等待——它的结果会作为一条新消息送进来，那时候你自然就知道结果了。'
      + '现在每一步查一次，查到的还是「还没完」，白烧一次请求。'
      + '真要收尾就把话说清楚：还在等谁、等它回来之后接什么，然后把这一轮结束掉。',
    info: { code: 'TEAM_POLL_BLOCKED' },
  }
}

/** Tools whose call mutates the board. */
export const BOARD_CREATE = 'team_task_create'
export const BOARD_UPDATE = 'team_task_update'
export const BOARD_LIST = 'team_task_list'
export const BOARD_GET = 'team_task_get'
