/**
 * The dispatch protocol text injected as a system prompt section.
 *
 * This is the main deliverable of the plugin: the rules the model reads on
 * every request. Kept under 60 lines because it is paid on every turn.
 *
 * @module dsh-team-dispatch/protocol
 */

import { parseBook, requirementBlock } from './requirements.js'

// 两本清单一条都没有时注入这一段。
//
// 清单空着、却还在派活，说明活只记在模型心里——下一个进程、下一次压缩之后
// 没人说得清还剩什么，用户看到的也是「都做完了」和「还在派活」同时成立
// （req-177）。这里走注入而不是再加一道闸门：会话刚开始时清单本来也是空的，
// 硬拦会把第一个任务挡在门外，而这个场景要的只是「写下来」。
// 措辞用条件句而不是指控——这段每轮都在，不能一上来就说人家没记。
// 写成一行是有意的：注入段每轮都进上下文，一句提醒不值得占六行。
const EMPTY_REQUIREMENT_NUDGE = '## 清单是空的：两本一条都没有。手上还有活（在拆任务、正要派 task 或 subagent）就先写下来——自己梳理的记 list="notes"，用户提过的记用户那本；这一趟确实没事可做，就 team_requirement action=add text="..." scope=skip 标一下。'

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
  POLL_BLOCKED: 'TEAM_POLL_BLOCKED',
  PRESENCE: 'TEAM_PRESENCE',
  REUSE_REQUIRED: 'TEAM_REUSE_REQUIRED',
  TEAM_CAP_REACHED: 'TEAM_CAP_REACHED',
  PREFLIGHT_REQUIRED: 'TEAM_PREFLIGHT_REQUIRED',
  REQUIREMENTS_REQUIRED: 'TEAM_REQUIREMENTS_REQUIRED',
  DIRECTION_REQUIRED: 'TEAM_DIRECTION_REQUIRED',
  NAME_REQUIRED: 'TEAM_NAME_REQUIRED',
  COLD_START: 'TEAM_COLD_START',
})

/** The three closed exceptions where working serially is legitimate. */
export const SERIAL_REASONS = Object.freeze({
  real_dependency: '真实依赖：B 的输入是 A 的产出，无法同时开始',
  same_files: '改同一批文件：两个执行者会写同一个文件',
  shared_state: '共用外部状态：同一个端口、同一登录态、同一份正在被写的产物',
})

export const SERIAL_REASON_CODES = Object.freeze(Object.keys(SERIAL_REASONS))

// 派发顺序第 2 步：回读是开工动作，不是撞了之后的补救。
// 开关关掉时整句不留——用户关掉的就是这个动作，注入里连「回读」两个字都不该出现。
const STEP_PREFLIGHT = '2. spawn 之前先回读：team_task_get <task-id> 拿 revision 和当前内容，核对四件事——任务还在（不是 completed / deleted）、write_scopes 非空、description 写得清验收标准、blocked_by 为空；四项全过才 subagent / subagent_fork（owner 用返回的 name），任何一项不过就先 team_task_update action=edit 改好再派。这是开工动作，不是撞了之后的补救。'
const STEP_PLAIN = '2. 再 subagent / subagent_fork，prompt 里的 owner 用返回的 name。'

const ruleText = (preflightCheck) => `# 调度纪律（由 dsh-team-dispatch 强制）

规则不是建议。下面每一条都对应一个钩子，违反会被工具层拒绝，不是被提醒。

## 团队是什么
团队 = 共享任务板 + subagent 当执行者。不是"拉一堆 subagent"。
四个任务板工具：team_task_create / team_task_list / team_task_get / team_task_update。
subagent / subagent_fork 返回的 name 就是任务的 owner。

## 派发顺序（不许跳级）
1. 先 team_task_create 建任务，description 写验收标准，write_scopes 写预期改动的文件/目录前缀。
${preflightCheck === true ? STEP_PREFLIGHT : STEP_PLAIN}
3. 执行者自己 claim：team_task_get 拿 revision，team_task_update action=claim + expected_revision。
4. 收工 team_task_update action=complete。
5. 收工之后立刻清：completed 只是标记，任务还留在板上。同一步里再 team_task_update action=delete 把它删掉。板子是待办队列，不是完成记录，留着已完成的行会让后面的派发看不清还剩什么。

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
本会话没有任务板工具（Team 模式关闭）时，拦截自动失效并在台账记 board-unavailable——插件不要求一个你根本没有的工具。此时直接派发即可。`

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
两道闸门都不认"我心里想过了"：没查花名册就 spawn 会被拒（TEAM_REUSE_REQUIRED）；查了、候选也命中了、
却还是新开一个，同样会被拒。第二道只有一个出口：send_message 唤醒候选，或 team_roster action=skip
query="为什么这些候选都不合适" 把理由写成一条记录——只写进回复不算，插件读不到回复正文。
花名册跨会话，send_message 不跨：只有当前会话树里真能唤醒的候选才作数。`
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
 * @param {number} [attempts] - 救几次才放弃，默认 2。
 * @returns {string}
 */
export function resumeSection (resume, attempts) {
  const tries = Number.isFinite(attempts) && attempts >= 1 ? Math.floor(attempts) : 2
  if (resume === false) {
    return `## 子代理中断：主对话接手
子代理报错、卡住或被中断时，不要叫它继续——本会话的策略是由你自己接手。
先读它的产出和这一步的证据（它已经写下的文件和结论都算数），再接着往下做，
不要从零重来。接手之后记得在任务板上把那条任务 reassign 给自己，并在花名册补一行。`
  }
  // 「再发一次」这一条原来写死两次，用户要能自己定几轮才算够。句子跟着数字走，
  // 否则设置成 3 之后正文还在教它「两次就接手」，读的人只会照正文做。
  const second = tries >= 2
    ? `② 没动静就再发一次，换更具体的指令（最多 ${tries} 次）；`
    : '② 发过一条就没动静，就别再发了——这个会话只给一次机会；'
  return `## 子代理中断：先救它
子代理因为报错、卡住或被中断停下来，先别自己接手——它手里的上下文还在，一次
send_message 带上「上次之后发生了什么 / 卡在哪 / 下一步做什么」通常就能接着走。
判断顺序：① 先 send_message 说明现状并要求继续；${second}
③ ${tries} 次都救不回来才由主对话接手，接手时先读它已经写下的文件，别从零重来。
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

// 清单还有 open 的时候，每轮再补一句。清单本身是欠账，不是参考资料。
const REQUIREMENT_NUDGE = `## 需求清单还有没做完的
上面那张清单不是参考，是欠账。每轮开头先看一遍，挑一条能推进的做；
用户中途插的新要求也要先 add 进清单再动手，不许只记在脑子里。
三本账各记什么：用户要求清单只放「用户确实说过、原句读得回来」的；你拆的方案、步骤、要加个图标这类待办进 list="notes"；约束/方向/说明是身份不是清单，用户说的标 [约束] 留在用户那本，你推出来的进 notes。
两本都要清：做完的标 done，想错或过时的用 team_requirement action=delete 删掉。
卡在用户身上的（要他登录、装依赖、把设备接上、拍板选一个）标 action=wait：这类不算你的欠账，不挡这一轮结束，但会留在清单上等他操作完接着做。别把它们标 done 糊过去——那是撒谎，下一轮真需要它的时候找不到。
换了任务、换了方向之后，上一轮那批条目就是过时的：先 delete 清掉再写新的，别让作废的条目一直挂在清单上冒充前提。
其他说明（约束、方向、补充说明）没有「做完」这一档：它们成立就一直留着，只有过时或写错了才删——标 done 会被拒。
它们是清单里最容易被当背景噪音跳过的一类，也是最贵的：忘一条约束，前面干的活全部返工。动代码、改方案、收尾之前，先回头把这一组对一遍。
归类记错了不用删掉重来：同一条文本再 add 一次、带上对的 kind，原地改分类，不会多出一条。`

// 需求闸门开着时多一段。关掉就整段不留，跟 preflightSection 一个写法。
export function requirementGateSection (on) {
  if (on !== true) return ''
  // 注入文本有行数预算，这段压成一行：说清"先写清单、不写就拦、中途补用 add"就够了。
  return '## 开工前先梳理需求：接到任务第一件事，用 team_requirement action=sync 把用户从头到尾提的要求一次性写进清单'
    + '（items 一条一行，做完的加 "[x] " 前缀）。写之前 team_task_create 和 spawn 都会被拒，错误码 TEAM_REQUIREMENTS_REQUIRED；'
    + '中途补的新要求、用户每次插话带来的新要求，都 team_requirement action=add 加一条再动手，只记在脑子里不算记下来。写过一次不等于之后免检：插话后没 add，team_task_create 和 spawn 同样会被拒。'
    + '真没有要记的（用户只是问一句、没有可执行的活），用 team_requirement action=add text="..." scope=skip 标一下：只记「看过、判定不用记」，不进上下文也不上面板，闸门同样放行。'
}

// 交付闸门的说明。闸门本身是硬拦（turn 关不掉），这段只是提前告诉模型有这回事，
// 免得它撞上拦截后以为自己犯了什么错。
//
// 这里还要替一个已经拆掉的拦截说一句话：子代理还在跑曾经也会拦住收尾，现在不拦了，
// 因为在这个宿主里「结束这一轮」就是等它的正确姿势——它的结果会作为一条新消息进来。
// 但「不能宣布做完」这半句得留着，否则模型会拿「我派了三个」当成交付。
export function deliverSection (on, poll) {
  if (on !== true) return ''
  // 压成一行：注入文本有行数预算，而这段有一半是下面清单段已经说过的话，
  // 这里只补「子代理在跑时可以收尾」「清单没清完会被顶回来」这两件别处没有的事。
  return '## 收尾前先看两件事：子代理还在跑吗？清单还有活吗？'
    + '**子代理在跑，你可以什么都不做就结束这一轮**——它的结果会作为一条新消息进来，'
    + '别为了等它去调没用的工具凑步数。**清单还有没做完的活，宿主会把你顶回来**，'
    + '这时候才需要再跑一步：要么做掉，要么说明为什么做不了。'
    // 「在跑就结束这一轮」和「清单没清就继续」会在同一条消息里同时成立：
    // 子代理在跑、清单也还有活。不说清楚优先级，模型就会两边都不动，卡在那。
    + '两件事同时成立时，先结束这一轮等结果——活要等子代理回来才做得下去。'
    // 约束与方向不挡收尾：它们永远做不完，把它们算进欠账就只剩撒谎一条路。
    + '清单里的其他说明不算：它们不是活。'
    // 还有第三种合法的停：等用户。它和「等子代理」一样不该被当成没做完。
    + '要用户回复或者要用户动手（登录、装依赖、把设备接上）才能往下走的，'
    + '先用 ask_user_question 把要用户做的事问清楚，再说这一轮停在哪——'
    + '这种停是允许的，不要为了凑进度去调没用的工具。'
    // 允许结束不等于可以就这么走。用户看到一条没有任何交代的收尾，只会以为
    // 活干完了；写清「在等谁」，这一轮才叫等待，不叫交差。
    + '**结束这一轮时，回复里要写明「等待子代理结束再进行下一步」**（说清在等谁）——'
    + '这是给用户看的进度，不写他就以为做完了。'
    // 交付那一刻要说全套：两本账都清空了，说明这轮的活真的做完了，但用户手上
    // 只有最后一条消息。逐条复述是他核对「我提的每一件都做了吗」的唯一凭据；
    // 只说「都做完了」，他就得自己翻记录去比（req-180）。
    + '**两本清单都清空、这一轮真正要交付时，输出里逐条复述这轮用户提的每一条要求**'
    + '（一条一句、说清结果），不许用「都做完了」一句带过——用户核对的是那一份清单。'
    // 轮询这条规矩跟在这句后面，不另起一段：说「可以走」和说「走的时候别去
    // 敲门」本来是一句话的两面，拆成两段只多花一行，模型还未必把两段连起来看。
    + (poll === true
      ? '走的时候别去敲它的门：**子代理还在跑时 wait_agent 和 list_agents 都会被拒**'
        + '（错误码 TEAM_POLL_BLOCKED）——等它的唯一做法就是结束这一轮，它的结果会作为新消息进来。'
      : '')
}

/**
 * 等子代理的时候不许轮询。
 *
 * 「等」只有一种正当做法：把这一轮结束掉。宿主会在子代理收工时把结果作为
 * 一条新消息送进来，那才是它「回来了」。反过来，`wait_agent` 超时一次、
 * `list_agents` 再看一眼，每一次都是一轮完整的请求——钱和时间都花在确认
 * 一件还没发生的事上。
 *
 * 这段话和收尾那段是同一个意思的两面，所以默认拼在同一行里（`deliverSection`
 * 的第二个参数）：说「可以走」和说「走的时候别去敲门」分开成两段，注入文本
 * 要多花一行，而那一行本来就该加在它后面。
 *
 * @param {boolean} on
 * @returns {string}
 */
export function pollSection (on) {
  if (on !== true) return ''
  return '## 等子代理的时候别去敲它的门'
    + '**子代理还在跑时，wait_agent 和 list_agents 都会被拒**（错误码 TEAM_POLL_BLOCKED）。'
    + '这不是让你改去别的工具轮询，而是：等它的唯一做法就是结束这一轮。它的结果会作为一条新消息进来，'
    + '在那之前你调什么都拿不到新信息，只会一次次超时。没有子代理在跑时这两个工具照常可用。'
}

/**
 * 给子代理看的那一段。
 *
 * 派发纪律是写给主代理的：它管任务板、派活、判定、汇总。子代理拿到同一段
 * 文本只会得到一串它根本不该做的动作——它会去建任务、去找别人的活、去等
 * 自己的子代理。上一版就是这样，子代理会话里收到了「连续派发·第 N 步还没
 * 派发」，而它压根没有派发的权力。
 *
 * 子代理真正需要知道的只有三件事：这一趟干什么、干完怎么交、别自己再往下派。
 * 任务范围由派它的那条 prompt 决定，这里不重复，只提醒它范围在哪。
 */
export function subagentSection () {
  return '# 你的角色（由 dsh-team-dispatch 注入）'
    + '\n你是子代理，不是主对话。这一趟的任务范围和验收标准写在派你来的那条消息里，按那个做，不要自己扩大或缩小范围。'
    + '你不能派发：没有任务板、没有 team_task_* 工具、没有子代理。看到相关字眼就当它不存在，别去凑一份任务出来。'
    + '干完直接把结果说清楚（做了什么、证据在哪、还剩什么），主对话会根据你的回报判定并决定下一步。'
    + '中途发现方向不对、缺输入或者任务本身不成立，直接说明并停下——不要自己换一个目标继续做，那比不做更贵。'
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
 * @param {boolean} [options.requirementGate] - 没写过需求清单是否拦住建任务和派发。
 * @param {boolean} [options.litterNudges] - 催收提醒是否开着。
 * @param {boolean} [options.purgeNudges] - 催删提醒是否开着。
 * @param {number} [options.maxBlockedPerTurn] - 每轮拦截上限，写进"关不掉的部分"。
 * @param {object} [options.requirements] - 需求清单 book，没传就不注入。
 * @param {boolean} [options.requirementNudge] - 有 open 项时是否再加一段每轮提醒。
 * @param {boolean} [options.deliverGate] - 清单没清空时是否拦住收尾。
 * @param {boolean} [options.pollGuard] - 子代理在跑时是否拦轮询。
 * @returns {string} the section body.
 */
/**
 * 每个代理在做什么。
 *
 * 这张表是用户要的「派发前把台账里每个子代理对应的方向注入上下文」。它跟面板
 * 读的是同一份台账（同一个文件、同一个 `scope` 字段），所以两边不可能各说一套。
 *
 * 只放前 8 行：花名册能长到几百行，全塞进 prompt 会把真正要看的规则挤到后面，
 * 而且方向和人数越多越该合并——表太长本身就是「该合并了」的信号，不是要全看。
 *
 * @param {object[]} [directions] - `{ name, scope }` rows.
 * @returns {string} the block, or '' when the roster is empty.
 */
function directionsSection (directions) {
  const rows = Array.isArray(directions) ? directions : []
  const live = rows.filter((row) => row && typeof row.name === 'string' && row.name !== '').slice(0, 8)
  if (live.length === 0) return ''
  return [
    '## 每个代理在做什么',
    ...live.map((row) => {
      const scope = typeof row.scope === 'string' && row.scope.trim() !== '' ? row.scope.trim() : '（还没有方向，先 append 写一句）'
      return `- ${row.name}：${scope}`
    }),
    '派新的活之前先对一遍这张表：同方向的活归给已经在跑的那个人，别为了同一类事再开一个。',
    '方向变多了要合并：先让被合并的那个用 send_message 把干过的活、进度、近况、结果交代给留下的那个，',
    '再 team_roster action=merge；合并完给空出来的代理 action=append 一个新方向，它才算真的在做事。',
    '派完不写方向，下一个 spawn 会被 TEAM_DIRECTION_REQUIRED 挡住。',
    '新开一个代理之前也要先写：team_roster action=append name=t7 scope=<这个方向负责什么>，',
    '台账里没有方向的代理派不出去——名字不在表上、或者表上方向空着，spawn 一律被挡。',
    '团队累计派到数量上限后不再放行，那时只能把活归给已有方向的人。',
  ].join('\n')
}

export function buildProtocolText ({
  reusePolicy,
  teamCap,
  directions,
  redispatch,
  resume,
  rescueAttempts,
  preflightCheck,
  requirementGate,
  litterNudges,
  purgeNudges,
  maxBlockedPerTurn,
  requirements,
  notesBook,
  requirementNudge,
  deliverGate,
  pollGuard,
} = {}) {
  const blocks = [ruleText(preflightCheck)]
  blocks.push(reuseSection(reusePolicy === 'new' ? 'new' : 'reuse'))
  blocks.push(redispatchSection())
  blocks.push(resumeSection(resume, rescueAttempts))
  const deliver = deliverSection(deliverGate, pollGuard)
  if (deliver !== '') blocks.push(deliver)
  else {
    // 收尾那段关掉了，轮询这条规矩还得说，只是没地方拼，只好自己占一段。
    const poll = pollSection(pollGuard)
    if (poll !== '') blocks.push(poll)
  }
  // 关掉时这一段是空串，不能 push：join('\n\n') 会把空串也当成一段，
  // 白白多出两个空行。用户关掉的就是「不检查」，prompt 里连位置都不该留。
  const preflight = preflightSection(preflightCheck)
  if (preflight !== '') blocks.push(preflight)
  // 需求清单跟任务板是两件事：任务板记派出去的活，这里记用户说过的要求。
  // 三组一起渲染：用户提的、主代理自己梳理的、约束与方向。
  // 一组都没有时 requirementBlock 返回空串，不 push——空段会多占两个空行。
  if (requirements != null) {
    const list = requirementBlock(parseBook(requirements), notesBook == null || notesBook === '' ? null : parseBook(notesBook))
    if (list !== '') {
      blocks.push(list)
      // 关掉的只是「每轮催」，不是清单本身。
      if (requirementNudge === true) blocks.push(REQUIREMENT_NUDGE)
    } else if (requirementNudge === true) {
      // 两本都空：这时候没有清单可看。NUDGE 通篇在讲「上面那张清单」，
      // 没有清单时贴出去只会让人找一张不存在的表，所以换成这一句。
      blocks.push(EMPTY_REQUIREMENT_NUDGE)
    }
  }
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
  // 闸门那句接在这一段后面，不另起一段：单独成段要多占一个空行，注入文本有行数预算。
  // 换行接上去，标题仍在行首，不影响可读性。
  // 团队规模上限。写进 prompt 是因为这条要模型自己按方向归类：插件只看数量，
  // 看不出「这三件是同一个方向该归一个人」。数说给模型听，归类由它做，数量由
  // 闸门管——两边都做，才既不会摊流水线，也不会为同一件事开三个人。
  const teamCapNumber = Math.trunc(Number(teamCap))
  const teamCapLine = Number.isFinite(teamCapNumber) && teamCapNumber > 0
    ? `团队规模上限：本会话最多派 ${teamCapNumber} 个代理，按方向与场景归类，一个方向一个代理，同一类活归给已经在跑的那个人；到顶就派不出去。`
    : ''
  const gateLine = requirementGateSection(requirementGate)
  const tail = gateLine === '' ? '' : `\n${gateLine}`
  const directionBlock = directionsSection(directions)
  if (directionBlock !== '') blocks.push(directionBlock)
  blocks.push(`## 本会话的上限\n${cap}；超过之后放行并记账，那是防死锁，不是许可。${teamCapLine}${tail}`)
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
      '派活时给对方起一个能看出在做什么的名字（例如 `roster-parse`、`css-theme`），不要用 `t1`/`t2`/`agent-1` 这类编号：编号会被 `TEAM_NAME_REQUIRED` 当场挡回，而名字只起一次、之后不改，起名成本只付一遍。',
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
