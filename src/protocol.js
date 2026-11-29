/**
 * The dispatch protocol text injected as a system prompt section.
 *
 * This is the main deliverable of the plugin: the rules the model reads on
 * every request. Kept under 60 lines because it is paid on every turn.
 *
 * @module dsh-team-dispatch/protocol
 */

export const PROTOCOL_SECTION = 'team-dispatch:protocol'

// Order 210 sits before fast-mode's 520, so the scheduling rules are read
// before the speed rules that tell the model to fan out.
export const PROTOCOL_ORDER = 210

export const CODE = Object.freeze({
  DISPATCH_REQUIRED: 'TEAM_DISPATCH_REQUIRED',
  TASK_NEEDS_SCOPE: 'TEAM_TASK_NEEDS_SCOPE',
  CLAIM_NEEDS_REVISION: 'TEAM_CLAIM_NEEDS_REVISION',
  LITTER_NUDGE: 'TEAM_LITTER_NUDGE',
  PURGE_NUDGE: 'TEAM_PURGE_NUDGE',
  REDISPATCH_NUDGE: 'TEAM_REDISPATCH_NUDGE',
  RECHECK_NUDGE: 'TEAM_RECHECK_NUDGE',
  PRESENCE: 'TEAM_PRESENCE',
  REUSE_REQUIRED: 'TEAM_REUSE_REQUIRED',
  PREFLIGHT_REQUIRED: 'TEAM_PREFLIGHT_REQUIRED',
})

/** The three closed exceptions where working serially is legitimate. */
export const SERIAL_REASONS = Object.freeze({
  real_dependency: '真实依赖：B 的输入是 A 的产出，无法同时开始',
  same_files: '改同一批文件：两个执行者会写同一个文件',
  shared_state: '共用外部状态：同一个端口、同一登录态、同一份正在被写的产物',
})

export const SERIAL_REASON_CODES = Object.freeze(Object.keys(SERIAL_REASONS))

const RULE_TEXT = `# 调度纪律（由 dsh-team-dispatch 强制）

规则不是建议。下面每一条都对应一个钩子，违反会被工具层拒绝，不是被提醒。

## 团队是什么
团队 = 共享任务板 + subagent 当执行者。不是"拉一堆 subagent"。
四个任务板工具：team_task_create / team_task_list / team_task_get / team_task_update。
subagent / subagent_fork 返回的 name 就是任务的 owner。

## 派发顺序（不许跳级）
1. 先 team_task_create 建任务，description 写验收标准，write_scopes 写预期改动的文件/目录前缀。
2. 再 subagent / subagent_fork，prompt 里的 owner 用返回的 name。
3. 执行者自己 claim：team_task_get 拿 revision，team_task_update action=claim + expected_revision。
4. 收工 team_task_update action=complete。
5. 收工之后立刻清：completed 只是标记，任务还留在板上。同一步里再 team_task_update action=delete 把它删掉。
   板子是待办队列，不是完成记录，留着已完成的行会让后面的派发看不清还剩什么。

## 会被拒绝 / 会被催的情况
- 本会话没有建过任何任务就 spawn 子代理 → TEAM_DISPATCH_REQUIRED
- team_task_create 不带 write_scopes 或空数组 → TEAM_TASK_NEEDS_SCOPE
- team_task_update action=claim 的 expected_revision 不是正整数 → TEAM_CLAIM_NEEDS_REVISION
- 建了任务没 complete 又开新一批 → 下一步收到催收提醒（TEAM_LITTER_NUDGE，不阻断）
- 完成了却没 delete → 下一步收到催删提醒（TEAM_PURGE_NUDGE，不阻断；催满配置的上限后不再提）
- 队友回报了结果、这一步却没有新派发 → 下一步收到重新派发提醒（TEAM_REDISPATCH_NUDGE，不阻断）

## 只有三种情况允许自己串行
① 真实依赖 ② 改同一批文件 ③ 共用外部状态。
说不出属于哪一种，就是该拆没拆。
要串行必须先调用 team_serial_ack 声明理由（reason 选三种之一 + detail 说明），否则 spawn 会被拒。

## 关不掉的部分
enabled=false 时本段不注入、钩子直接放行。除此之外没有"这次就算了"。
本会话没有任务板工具（Team 模式关闭）时，拦截自动失效并在台账记 board-unavailable——
插件不要求一个你根本没有的工具。此时直接派发即可。`

/**
 * 复用策略那一段。写给模型的措辞必须和面板上选的策略一致：用户点了
 * 「始终新派」，再在 prompt 里催他复用，等于把设置读成废话。
 *
 * @param {'reuse'|'new'} policy
 * @returns {string}
 */
export function reuseSection (policy) {
  if (policy === 'new') {
    return `## 每次新派
本会话的策略是每次都新开子代理，不复用旧对话。派发前**不要**为了复用去翻花名册；
直接 subagent / subagent_fork 开新的。仍然要登记：派完当场 team_roster action=append 写清
代理名 | 职责范围 | 干过什么 | 产物路径 | 时间，下一个人靠它认人。`
  }
  return `## 复用优先
派发前先 team_roster action=match 或 list 读花名册；职责范围重叠必须用 send_message 唤醒老代理，
并在消息里补"上次之后发生了什么"。说不出"为什么不派给它"，就是该复用没复用。
派完当场 team_roster action=append 登记：代理名 | 职责范围 | 干过什么 | 产物路径 | 时间。
这一条有闸门：花名册里有职责重叠的老代理时，spawn 会被拒（TEAM_REUSE_REQUIRED），
直到你调 team_roster action=match 或直接 send_message 唤醒其中一个。`
}

/**
 * 连续派发那一段。这是**主动规则**，不是"等提醒"：队友一回报就必须先判定再
 * 重新差分，把还能并行的活立刻派出去。用户看的就是这一条有没有真的进 prompt。
 *
 * 它不受 `redispatchNudge` 控制——开关管的是运行期的催办提醒，这条规则本身是
 * 用户明确要求的行为，只在 enabled=false 时随整段一起消失。
 *
 * @returns {string}
 */
export function redispatchSection () {
  return `## 连续派发（主动，不等提醒）
队友回报结果的那一刻，做三件事，在同一步里做完，不要等下一步的提醒：
1. **判定**这个结果：通过 / 不通过 / 需要补证。
2. **重新差分**手里剩下的活：哪些因为这条结果变得可以开工了，哪些还是挡着的。
3. **立刻派出**新一批能并行的任务（team_task_create + subagent），别攒着等全部回齐。
接到用户新要求时同理：那条要求可能让之前挡着的活解锁，先差分再派。
把并行收回成串行是最贵的错误——一个回合一件事，和一个人做没有区别。
什么情况下确实不该再派：剩下的事全都是同一条依赖链、或者要改同一批文件、或者共用同一个外部状态。
说不出属于哪一种，就是该派没派。`
}

/**
 * 子代理中断了怎么办。
 *
 * 一个子代理因为报错、卡住或被中断停下，不等于这个任务没人干——它手里的上下文还在，
 * 一次 send_message 就能接着走。让主代理重新捡起来做，等于把已经读过的文件、已经踩过
 * 的坑全部作废，重来一遍。默认先救；用户明确选了「我自己接手」才写另一套。
 *
 * @param {boolean} resume
 * @returns {string}
 */
export function resumeSection (resume) {
  if (resume === false) {
    return `## 子代理中断：主对话接手
子代理报错、卡住或被中断时，不要叫它继续——本会话的策略是由你自己接手。
先读它的产出和这一步的证据（它已经写下的文件和结论都算数），再接着往下做，
不要从零重来。接手之后记得在任务板上把那条任务 reassign 给自己，并在花名册补一行。`
  }
  return `## 子代理中断：先救它
子代理因为报错、卡住或被中断停下来，先别自己接手——它手里的上下文还在，一次
send_message 带上「上次之后发生了什么 / 卡在哪 / 下一步做什么」通常就能接着走。
判断顺序：① 先 send_message 说明现状并要求继续；② 没动静就再发一次，换更具体的指令；
③ 两次都救不回来才由主对话接手，接手时先读它已经写下的文件，别从零重来。
救回来之后它是老代理，花名册那行更新掉，不要另开一个。不该救的情况：它的失败是任务
本身不成立（需求错了、数据没有），这时该改需求或问用户，不是催它再试一遍。`
}

/**
 * 派发前检查那一段。
 *
 * 关掉时返回空串，一个字都不占——用户要的是「关闭就是不检查」，不是「关掉了但
 * prompt 里还留着一段讲检查的话」。留着那段话等于让模型自己决定听不听。
 *
 * @param {boolean} on
 * @returns {string}
 */
export function preflightSection (on) {
  if (on !== true) return ''
  return `## 派发前先回读任务
本会话打开了「派发前先检查」：spawn 之前必须先用 team_task_get 把要派的任务读回来。
读回来核对四件事——任务还在（不是 completed / deleted）、write_scopes 非空、
description 写得清验收标准、blocked_by 为空。四项全过才算检查完，闸门才放行。
任何一项不过，先用 team_task_update action=edit 改好它再派。带着一条缺写作用域、
或者被上游挡着的任务派出去，回来的东西你没法验收。`
}

/**
 * The model-visible rule text.
 *
 * 按会话的实际选项拼装，而不是返回一个常量：用户改一个开关，下一次请求装配
 * 出来的 text 就必须换掉（section 的 text 是每次装配都调用的函数，所以这条
 * 路径天然即时，不需要重载插件）。
 *
 * @param {object} [options]
 * @param {'reuse'|'new'} [options.reusePolicy] - 复用策略。
 * @param {boolean} [options.redispatch] - 连续派发规则是否写进去。
 * @param {boolean} [options.resume] - 子代理中断后先救还是自己接手。
 * @param {boolean} [options.preflightCheck] - 派发前是否要先回读任务。
 * @param {boolean} [options.litterNudges] - 催收提醒是否开着。
 * @param {boolean} [options.purgeNudges] - 催删提醒是否开着。
 * @param {number} [options.maxBlockedPerTurn] - 每轮拦截上限，写进"关不掉的部分"。
 * @returns {string} the section body.
 */
export function buildProtocolText ({
  reusePolicy,
  redispatch,
  resume,
  preflightCheck,
  litterNudges,
  purgeNudges,
  maxBlockedPerTurn,
} = {}) {
  const blocks = [RULE_TEXT]
  blocks.push(reuseSection(reusePolicy === 'new' ? 'new' : 'reuse'))
  blocks.push(redispatchSection())
  blocks.push(resumeSection(resume))
  // 关掉时这一段是空串，不能 push：join('\n\n') 会把空串也当成一段，
  // 白白多出两个空行。用户关掉的就是「不检查」，prompt 里连位置都不该留。
  const preflight = preflightSection(preflightCheck)
  if (preflight !== '') blocks.push(preflight)
  // 两条提醒被关掉时，上面「会被拒绝 / 会被催的情况」里对应的行就是假话。
  // 与其留着让人以为会被催，不如明说这一条没开。
  if (litterNudges === false || purgeNudges === false || redispatch === false) {
    const off = []
    if (litterNudges === false) off.push('催收提醒（建了任务没 complete）')
    if (purgeNudges === false) off.push('催删提醒（完成了没 delete）')
    if (redispatch === false) off.push('连续派发的补充提醒（规则本身还作数）')
    blocks.push(`## 本会话关掉的提醒\n${off.join('、')}已关，不会收到，但任务板上的规矩没变——收工照样 complete + delete。`)
  }
  const cap = Number.isFinite(maxBlockedPerTurn) && maxBlockedPerTurn > 0
    ? `本会话每轮最多拦 ${Math.floor(maxBlockedPerTurn)} 次`
    : '本会话每轮拦截次数按默认上限'
  blocks.push(`## 本会话的上限\n${cap}；超过之后放行并记账，那是防死锁，不是许可。`)
  return blocks.join('\n\n')
}

/**
 * The extra block the settings add to every dispatch.
 *
 * Two knobs need wording in the prompt rather than a rewritten argument, and
 * this is where they land: `tools/pre-execute` receives arguments the host has
 * already deep-frozen (`createExecution` snapshots and freezes them before the
 * gate runs), so a plugin cannot rewrite a subagent's prompt or route. What it
 * *can* do is say, in the rules the lead reads before it writes that prompt,
 * what the prompt must contain. That makes the expectation explicit and the
 * ledger records it as an expectation, not as a guarantee.
 *
 * Empty string when neither knob is on, so an untouched install pays nothing.
 *
 * @param {object} options
 * @param {boolean} [options.goalMode] - prepend the goal-mode instruction.
 * @param {string} [options.model] - a model id, or 'same'.
 * @param {string} [options.reasoning] - a reasoning effort, or 'same'.
 * @param {string} [options.target] - the subagent name this applies to.
 * @returns {string}
 */
export function buildDispatchAddendum ({ goalMode, meaningfulSubject, model, reasoning, target, mode, followMainModel } = {}) {
  const lines = []
  if (mode === 'A' || mode === 'B') {
    lines.push(
      '',
      '## 本会话的派发模式',
      mode === 'B'
        ? '模式 B：主代理自己也占一条任务。在任务板上给主代理建一条任务并 claim，剩下的再派给团队；主代理那条收工也要 complete，否则它一直挂着算烂尾。'
        : '模式 A：能派的都派出去，主代理只做拆解、判定与汇总。自己的动作限于读、判定、派单和最终汇总，不要把能切出去的子任务留给自己做。',
    )
  }
  if (goalMode === true) {
    lines.push(
      '',
      '## 本会话的派发附加要求',
      '每次调用 subagent / subagent_fork 时，prompt 的第一个段落必须是下面这段目标模式指令（原样抄进去，不要改写）：',
      '「先调用 create_goal 写清这次任务的目标与验收标准，按轮推进；收工前调用 update_goal action=complete，未达成则说明差在哪。」',
    )
  }
  if (meaningfulSubject === true) {
    lines.push(
      '',
      '## 子代理要有名字',
      '派活时给对方起一个能看出在做什么的名字（例如 `roster-parse`、`css-theme`），不要用 `t1`/`t2`/`agent-1` 这类编号。编号在台账和任务板上看不出谁在干什么，事后也搜不回来；名字只起一次、之后不改，所以起名成本只付一遍。',
      '`team_task_list` 的「主题」列取的就是这个名字。',
    )
  }
  const route = []
  if (typeof model === 'string' && model !== '' && model !== 'same') route.push(`模型 ${model}`)
  if (typeof reasoning === 'string' && reasoning !== '' && reasoning !== 'same') route.push(`推理强度 ${reasoning}`)
  if (route.length > 0) {
    const who = typeof target === 'string' && target !== '' ? `给 ${target} 的` : ''
    lines.push(
      '',
      `派发时请使用${who}${route.join('、')}：在 prompt 开头写明这两个要求，并在 subagent 调用里带上对应的 provider/model/reasoning_effort 参数。`,
      '工具层无法改写已冻结的调用参数，所以这一条是要求而不是保证；台账按期望值记录 requestedModel / requestedReasoning。',
    )
  }
  // The follow switch is the one routing rule that has to be said even when no
  // model is named: "inherit silently" and "inherit only because nobody wrote a
  // value" look identical in a prompt, and only one of them survives the user
  // switching the main conversation to another model mid-run.
  if (followMainModel === true) {
    lines.push(
      '',
      '## 模型跟随主对话',
      '本会话跟随主对话换模型：主对话换了模型之后，新派的子代理也用它，不要在 prompt 里钉死某个模型名。已经在跑的子代理不换——宿主在调用前就冻结了参数，中途改不了。',
    )
  } else if (followMainModel === false) {
    lines.push(
      '',
      '## 模型不跟随主对话',
      '本会话关掉了跟随：派发时按下面写的固定模型来，主对话自己换模型不影响子代理。',
    )
  }
  return lines.join('\n')
}
