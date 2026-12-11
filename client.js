/**
 * dsh-team-dispatch — client half: the dispatch chip, the settings page, and the
 * subagent panel.
 *
 * One source of truth, three views of it. Every view reads and writes the same
 * settings namespace through the `settings` remote, exactly the way the plugin's
 * host half reads its config — so a click in the composer, a row in the settings
 * page and the segmented control in the sidebar tab are all the *same* write, and
 * the gate that decides whether a spawn is allowed sees the result on the next
 * tool call. There is no second store; there is a cache of the last read and a
 * `refresh()` that replaces it.
 *
 * What each surface is for:
 *
 * - `conversation.input.right` — a *list* slot, so the chip can never be shadowed
 *   by another plugin (the single slots next to it render only their first
 *   registrant). Left click is this conversation's switch; right click is the
 *   five high-frequency preferences.
 * - `settings.section` — the authoritative form, sixteen fields in three groups.
 *   The panel is a mirror of the frequent ones; when the two disagree, this page
 *   is what the host actually stores.
 * - `conversation.view` — one tab in the strip beside Chat / Trajectory / Bill:
 *   the switch, the stance, and one row per subagent. This is the ledger's only
 *   home; an earlier attempt put it in the right sidebar and that was the wrong
 *   seat for a per-conversation readout.
 *
 * Failure containment, because a UI half must never take the composer down: every
 * remote call sits inside a try/catch behind a deadline, an unreadable
 * configuration renders an explanatory chip rather than throwing, and a refused
 * slot registration is logged instead of escaping `apply`.
 */
window.__ModuleLoader__.load({
  id: 'dsh-team-dispatch',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')

    /** Dictionary namespace owned by this client half. */
    const NS = 'team-dispatch'
    /** Composer slot: a list, so this entry sits beside fast-mode rather than over it. */
    const SLOT = 'conversation.input.right'
    /** The tab kind this plugin registers and opens. */
    const STYLE_ID = 'dsh-team-dispatch/panel.css'
    /**
     * Entry ids this plugin may be mounted under. The patch id in
     * `cordis.patch.yml` is `team-dispatch`; the package name is the fallback for
     * an operator who renamed the entry.
     */
    const ENTRY_IDS = ['team-dispatch', 'dsh-team-dispatch']

    /** Client services: slots, dictionaries, the settings remote, and sessions. */
    const inject = ['slots', 'locale', 'remote', 'remote.settings', 'remote.session']

    // ---------------------------------------------------------------- dictionaries

    /**
     * Dictionaries, written with **dotted top-level keys on purpose**.
     *
     * `dsh-client-locale` resolves a key by indexing the dictionary flat, so a
     * nested object would never resolve `'chip.on'` and the chip would paint raw
     * keys instead of words.
     */
    const zh = {
      'nav': '智能体调度',
      'chip.on': '本会话派发已开启',
      'chip.off': '本会话派发已关闭',
      'chip.busy': '正在写入设置…',
      'chip.absent': '找不到本插件的配置分节',
      'chip.error': '读取配置失败',
      'chip.loading': '读取配置中…',
      'chip.disabled': '插件总开关关闭',
      'panel.title': '派发快捷设置',
      'panel.reusePolicy': '子代理复用策略',
      'panel.reusePolicyDesc': '这个对话里派发时怎么挑人',
      'panel.teamCap': '团队数量上限',
      'panel.teamCapDesc': '这个对话最多派几个代理，同一方向的活归给同一个',
      'panel.directions': '子代理从事方向',
      'panel.cap.6': '最多 6 个',
      'panel.cap.12': '最多 12 个（默认）',
      'panel.cap.24': '最多 24 个',
      'panel.cap.0': '不限',
      'panel.preflight': '派发前先检查',
      'panel.preflightDesc': '派之前先把任务读回来，四项都过了才放行',
      'panel.policy.reuse': '优先复用已有的子代理',
      'panel.policy.new': '始终新派子代理',
      'panel.dispatchMode': '本会话派发模式',
      'panel.dispatchModeDesc': '这个对话用哪种派发模式',
      'panel.modeA': 'A · 全部派给团队',
      'panel.modeB': 'B · 主代理也占一条',
      'panel.purge': '自动清理已完成任务',
      'panel.purgeDesc': '收工后把完成的任务从板上删掉',
      'panel.goal': '为子代理开启目标模式',
      'panel.goalDesc': '派发时要求子代理先定目标再动手',
      'panel.subject': '要求子代理用有意义的名字',
      'panel.subjectDesc': '不要用 t1/t2 这类编号当名字',
      'panel.resume': '子代理中断后先救它',
      'panel.resumeDesc': '出错中断先发消息让它继续，不开则由你接手',
      'panel.deliver': '没干完不许收尾',
      'panel.deliverDesc': '子代理还在跑或清单没清空时把这一轮顶回去',
      'panel.followModel': '跟随主对话换模型',
      'panel.followModelDesc': '打开后主对话换模型，新派的子代理也跟着换；关掉则用固定模型',
      'panel.detail': '进入详细设置',
      'promo.star': '点个 Star ⭐',
      'promo.issue': '遇到问题？提 issue ↗',
      'panel.on': '开',
      'panel.off': '关',
      'panel.follow': '与主对话一致',
      'panel.saved': '已保存',
      'panel.saveFailed': '保存失败',
      'tab.title': '子代理',
      'tab.refresh': '刷新',
      'tab.modeA': 'A 全部派给团队',
      'tab.modeB': 'B 主代理也占一条',
      'tab.empty': '本会话还没有子代理。把任务派给团队后，这里会出现每个子代理一行。',
      'view.agents': '子智能体',
      'view.agentsCount': '共 {n} 个 · {live} 个在跑',
      'view.agentsIdle': '共 {n} 个',
      'view.tasks': '任务板',
      'view.tasksCount': '共 {n} 条 · {open} 条未完成',
      'view.tasksIdle': '共 {n} 条',
      'view.tasksEmpty': '任务板上还没有任务。派活前先 team_task_create。',
      'task.col.id': '任务号',
      'task.col.subject': '标题',
      'task.col.status': '状态',
      'task.col.owner': '谁在做',
      'task.col.blocked': '等谁',
      'task.status.pending': '待认领',
      'task.status.in_progress': '进行中',
      'task.status.completed': '已完成',
      'task.status.deleted': '已删除',
      'view.requirements': '用户要求清单',
      'view.requirementsCount': '共 {n} 条 · {open} 条待办',
      'view.requirementsEmpty': '还没有记录用户需求。用户提了新要求就先记一条：team_requirement action=add text="..."',
      'view.showDoneRequirements': '显示已完成',
      'req.col.status': '状态',
      'req.col.order': '顺序',
      'req.moveUp': '往上挪一格，越靠上越先做',
      'req.moveDown': '往下挪一格',
      'req.status.open': '待办',
      'req.status.in_progress': '进行中',
      'req.status.waiting': '等你',
      'req.status.done': '已完成',
      'req.kind.need': '需求',
      'req.kind.direction': '方向',
      'req.kind.note': '说明',
      'req.kind.constraint': '约束',
      'req.error': '读不到需求清单：',
      'req.notesError': '读不到主代理总结的清单：',
      'view.notes': '主代理总结的清单',
      'view.notesEmpty': '主代理还没自己梳理出什么。方案、方向、从环境里推出来的约束记到这本：team_requirement action=add list="notes" text="..."',
      'view.notesCount': '{n} 条',
      // 这一组里除了约束和方向，还有「说明」。标题只写前两个会把第三条漏在名字外。
      'view.background': '其他说明',
      'view.backgroundCount': '{n} 条',
      'view.backgroundMore': '展开全部 {n} 条',
      'view.backgroundLess': '收起',
      'view.backgroundMoreInGroup': '还有 {n} 条',
      'group.requirements': '用户要求清单',
      'group.requirements.desc': '记用户从头到尾提的要求，跟任务板分开。有未完成项时每轮注入提醒。',
      'field.requirementTracking': '启用用户要求清单',
      'field.requirementTracking.desc': '关掉就不注入、不拦，面板里这块也不显示。',
      'field.requirementGate': '开工前先梳理需求',
      'field.requirementGate.desc': '本会话还没记过需求时，team_task_create 和 subagent / subagent_fork 都会先被拒；之后每次插话，新要求没 add 进清单也会再拒一次。',
      'field.requirementNudge': '有未完成需求时提醒',
      'field.requirementNudge.desc': '每轮开头提醒还有欠账；关掉只是不提醒，清单本身照常注入。',
      'field.showCompletedRequirements': '面板里显示已完成需求',
      'field.showCompletedRequirements.desc': '只影响需求清单这一块。',
      'field.autoPurgeRequirements': '自动清理已完成需求',
      'field.autoPurgeRequirements.desc': '开：做完的需求会被清掉；关：一直留着。',
      'field.requirementPurgeTiming': '需求清理时机',
      'field.requirementPurgeTiming.desc': '越早清越干净，越晚越不打断当前这一步。',
      'field.requirementPurgeTiming.off': '不清理',
      'field.requirementPurgeTiming.next-turn': '下一轮',
      'field.requirementPurgeTiming.immediate': '立即',
      'field.requirementDir': '需求清单目录',
      'field.requirementDir.desc': '一个会话一个 JSON 文件，team_requirement 读写这里。',
      'view.label': '调度',
      'view.title': '子代理台账',
      'view.showDone': '显示已完成任务',
      'view.agentsRunningEmpty': '当前没有运行中的子代理。打开「显示未运行子代理」看全部。',
      'view.showIdle': '显示未运行子代理',
      'tab.loading': '读取中…',
      'tab.route': '模型与推理强度',
      'tab.routeHint': '只对这一条横条生效；写进台账的 requestedModel / requestedReasoning 是期望值。',
      'col.index': '编号',
      'col.agent': '子智能体',
      'col.state': '状态',
      'col.doing': '在做什么',
      'state.running': '运行中',
      'state.settled': '已收工',
      'col.model': '模型',
      'col.spend': '花费',
      'col.duration': '耗时',
      'col.cache': '缓存命中',
      'col.turns': '轮数',
      'col.steps': '步数',
      'group.policy': '派发策略 · 新对话默认',
      'group.policy.desc': '这里改的是新对话一开始用的值；单个对话在快捷面板里覆盖，互不影响。',
      'group.runtime': '子代理运行',
      'group.purge': '已完成任务清理',
      'group.files': '文件与台账',
      'field.mode': '工作模式',
      'field.mode.desc': 'enforce 拒绝不合规的派发；warn 只记账不拒绝。',
      'field.defaultDispatchOn': '新会话默认开启派发',
      'field.defaultDispatchOn.desc': '没有自己开关记录的会话沿用这个值。',
      'field.dispatchMode': '派发模式',
      'field.dispatchMode.desc': 'A 全部派给团队、主代理只做拆解与汇总；B 主代理也占一条任务。',
      'field.reusePolicy': '子代理复用策略',
      'field.reusePolicy.desc': '复用已有的子代理，还是每次都新开一个。',
      'field.preflightCheck': '派发前先检查',
      'field.preflightCheck.desc': '打开之后，派发前必须先用 team_task_get 把任务读回来核对：任务还在、写作用域写了、验收标准写清了、没被上游挡着。四项全过才让派。关掉就是直接派。',
      'field.reusePolicy.reuse': '优先复用已有的子代理',
      'field.reusePolicy.new': '始终新派子代理',
      'field.followMainModel': '跟随主对话换模型',
      'field.followMainModel.desc': '打开后主对话换模型，新派的子代理也跟着换；关掉则用固定模型。',
      'field.subagentModel': '子代理默认模型',
      'field.subagentModel.desc': '选项来自 DSH 的模型注册表；选了就写进 prompt 与台账。',
      'field.subagentReasoning': '子代理默认推理强度',
      'field.subagentReasoning.desc': '随所选模型变；跟随主对话时不指定。',
      'field.modelLoading': '正在读取模型注册表…',
      'field.modelUnavailable': '读不到模型注册表：',
      'field.subagentGoalMode': '为子代理开启目标模式',
      'field.subagentGoalMode.desc': '派发时要求子代理先 create_goal 再动手。',
      'field.meaningfulSubject': '要求子代理用有意义的名字',
      'field.meaningfulSubject.desc': '派活时给它起个能看出在做什么的名字，别用 t1/t2 编号。',
      'field.resumeInterrupted': '子代理中断后先救它',
      'field.resumeInterrupted.desc': '出错或卡住时先 send_message 让它接着做；关掉则由主对话接手剩余工作。',
      'field.rescueAttempts': '救几次才算够',
      'field.rescueAttempts.desc': '发几条消息还没动静就由主对话接手。1 表示发一条就接手，默认 2。',
      'field.deliverGate': '没干完不许收尾',
      'field.deliverGate.desc': '清单还有没清完的条目时，宿主会把这一轮顶回去再跑一步。子代理还在跑不算——那一轮结束就是等它。关掉等于不拦。',
      'field.pollGuard': '等子代理时不许轮询',
      'field.pollGuard.desc': '子代理还在跑的时候，wait_agent 和 list_agents 会被拒（TEAM_POLL_BLOCKED）——它的结果会作为新消息进来，结束这一轮就是等它。关掉则允许反复查状态。',
      'field.maxBlockedPerTurn': '每轮拦截上限',
      'field.maxBlockedPerTurn.desc': '超过就放行并记账，防止把任务锁死。只在 enforce 下生效。',
      'field.litterNudges': '烂尾催收提醒',
      'field.litterNudges.desc': '任务板上有未关闭的任务时提醒收口。',
      'field.redispatchNudge': '连续派发',
      'field.redispatchNudge.desc': '拿到子代理的结果之后、或者接到用户的新要求之后，会继续派发给子代理。',
      'field.autoPurgeCompleted': '自动清理已完成任务',
      'field.autoPurgeCompleted.desc': '开：收工后提醒模型把完成的任务从板上删掉；关：一直保留。',
      'field.purgeTiming': '清理时机',
      'field.purgeTiming.desc': '越早清越干净，越晚提醒越不打断当前这一步。',
      'field.purgeTiming.next-turn': '下一轮',
      'field.purgeTiming.immediate': '立即',
      'field.purgeTiming.off': '不提醒',
      'field.purgeNudgeLimit': '催删次数上限',
      'field.purgeNudgeLimit.desc': '同一批任务催这么多次还不删就放弃，省得刷屏。',
      'field.showCompletedInPanel': '面板里显示已完成任务',
      'field.showCompletedInPanel.desc': '只影响任务板：开，已完成的任务置灰留在底部；关，直接不显示。子智能体表永远列全部子代理。',
      'field.purgeArchive': '删除前留档',
      'field.purgeArchive.desc': '把任务完整字段写进台账再删，事后还能查。',
      'field.rosterPath': '花名册路径',
      'field.rosterPath.desc': '跨会话代理台账，team_roster 读写它。',
      'field.metricsPath': '调度台账路径',
      'field.metricsPath.desc': 'JSONL，一行一个事件，可 grep。',
      'field.rosterBackupDir': '花名册备份目录',
      'field.rosterBackupDir.desc': '每次 append 前把原文件复制到这里。',
      'group.session': '本会话',
      'save.persistFailed': '保存失败：写进去的值没有回读一致',
      'save.notLoaded': '配置还没加载完',
      'save.readonly': '当前不可写',
      'err.noNamespace': '找不到本插件的配置分节（settings.describe 里没有 team-dispatch）',
    }
    const en = {
      'nav': 'Agent dispatch',
      'chip.on': 'Dispatch is on for this conversation',
      'chip.off': 'Dispatch is off for this conversation',
      'chip.busy': 'Saving settings…',
      'chip.absent': 'This plugin has no settings section',
      'chip.error': 'Could not read the configuration',
      'chip.loading': 'Reading the configuration…',
      'chip.disabled': 'The plugin is switched off',
      'panel.title': 'Dispatch shortcuts',
      'panel.reusePolicy': 'Subagent reuse policy',
      'panel.reusePolicyDesc': 'How dispatch picks people in this conversation',
      'panel.teamCap': 'Team size cap',
      'panel.teamCapDesc': 'How many agents this conversation may field, one per direction',
      'panel.directions': 'Subagent directions',
      'panel.cap.6': 'Up to 6',
      'panel.cap.12': 'Up to 12 (default)',
      'panel.cap.24': 'Up to 24',
      'panel.cap.0': 'No limit',
      'panel.preflight': 'Check before dispatching',
      'panel.preflightDesc': 'Read the task back first; all four checks must pass',
      'panel.policy.reuse': 'Reuse an existing subagent',
      'panel.policy.new': 'Always spawn a new subagent',
      'panel.dispatchMode': 'Stance for this conversation',
      'panel.dispatchModeDesc': 'Dispatch stance for this conversation',
      'panel.modeA': 'A · everything goes out',
      'panel.modeB': 'B · the lead keeps one task',
      'panel.purge': 'Purge completed tasks',
      'panel.purgeDesc': 'Drop finished tasks off the board after reporting',
      'panel.goal': 'Goal mode for subagents',
      'panel.goalDesc': 'Ask the child to set a goal before it starts',
      'panel.subject': 'Name subagents for their work',
      'panel.subjectDesc': 'No t1/t2 style labels',
      'panel.resume': 'Rescue a stopped subagent',
      'panel.resumeDesc': 'Message it to carry on, or take the work back yourself',
      'panel.deliver': 'No closing early',
      'panel.deliverDesc': 'Bounce the turn while a teammate runs or the list is open',
      'panel.followModel': 'Follow the main model',
      'panel.followModelDesc': 'When on, a newly dispatched subagent uses whatever model the main conversation switched to; when off it keeps the fixed one',
      'panel.detail': 'Open the full settings',
      'promo.star': 'Star the repo ⭐',
      'promo.issue': 'Something wrong? File an issue ↗',
      'panel.on': 'on',
      'panel.off': 'off',
      'panel.follow': 'Same as the conversation',
      'panel.saved': 'Saved',
      'panel.saveFailed': 'Save failed',
      'tab.title': 'Subagents',
      'tab.refresh': 'Refresh',
      'tab.modeA': 'A — all to the team',
      'tab.modeB': 'B — the lead keeps a task',
      'tab.empty': 'No subagents in this conversation yet. Dispatch work to the team and one row per subagent appears here.',
      'view.agents': 'Subagents',
      'view.agentsCount': '{n} total · {live} running',
      'view.agentsIdle': '{n} total',
      'view.tasks': 'Task board',
      'view.tasksCount': '{n} total · {open} open',
      'view.tasksIdle': '{n} total',
      'view.tasksEmpty': 'The board has no tasks yet. Call team_task_create before dispatching.',
      'task.col.id': 'Task',
      'task.col.subject': 'Subject',
      'task.col.status': 'Status',
      'task.col.owner': 'Owner',
      'task.col.blocked': 'Waits on',
      'task.status.pending': 'pending',
      'task.status.in_progress': 'in progress',
      'task.status.completed': 'done',
      'task.status.deleted': 'deleted',
      'view.label': 'Dispatch',
      'view.title': 'Subagent ledger',
      'view.showDone': 'Show completed',
      'view.agentsRunningEmpty': 'No subagent is running right now. Turn on "Show idle subagents" to see them all.',
      'view.showIdle': 'Show idle subagents',
      'tab.loading': 'Loading…',
      'tab.route': 'Model and effort',
      'tab.routeHint': 'Applies to this row only; requestedModel / requestedReasoning in the ledger are expectations.',
      'col.index': '#',
      'col.agent': 'Subagent',
      'col.state': 'State',
      'col.doing': 'Working on',
      'state.running': 'Running',
      'state.settled': 'Settled',
      'col.model': 'Model',
      'col.spend': 'Spend',
      'col.duration': 'Elapsed',
      'col.cache': 'Cache',
      'col.turns': 'Turns',
      'col.steps': 'Steps',
      'group.policy': 'Dispatch policy · defaults for new conversations',
      'group.policy.desc': 'These are the values a new conversation starts with. Each conversation can override them from the shortcut panel; neither changes the other.',
      'group.runtime': 'Subagent runtime',
      'group.purge': 'Completed task cleanup',
      'group.files': 'Files and ledger',
      'field.mode': 'Mode',
      'field.mode.desc': 'enforce refuses, warn only records.',
      'field.defaultDispatchOn': 'Dispatch on for a new conversation',
      'field.defaultDispatchOn.desc': 'Used by conversations with no choice of their own.',
      'field.dispatchMode': 'Dispatch stance',
      'field.dispatchMode.desc': 'A sends everything out; B keeps one task with the lead.',
      'field.reusePolicy': 'Subagent reuse policy',
      'field.reusePolicy.desc': 'Reuse an existing subagent, or always start a new one.',
      'field.preflightCheck': 'Check before dispatching',
      'field.preflightCheck.desc': 'When on, a dispatch must first read the task back with team_task_get and pass four checks: still open, write scopes written, acceptance criteria written, nothing blocking it upstream. Off means dispatch straight away.',
      'field.reusePolicy.reuse': 'Reuse an existing subagent',
      'field.reusePolicy.new': 'Always spawn a new subagent',
      'field.followMainModel': 'Follow the main model',
      'field.followMainModel.desc': 'When on, a newly dispatched subagent uses whatever model the main conversation switched to; when off it keeps the fixed one.',
      'field.subagentModel': 'Default subagent model',
      'field.subagentModel.desc': 'Options come from the DSH model registry; a value is recorded as an expectation.',
      'field.subagentReasoning': 'Default subagent reasoning effort',
      'field.subagentReasoning.desc': 'Follows the chosen model; following the conversation leaves it unset.',
      'field.modelLoading': 'Reading the model registry…',
      'field.modelUnavailable': 'Model registry unavailable: ',
      'field.subagentGoalMode': 'Goal mode for subagents',
      'field.subagentGoalMode.desc': 'Ask the child to create a goal before working.',
      'field.meaningfulSubject': 'Require meaningful subagent names',
      'field.meaningfulSubject.desc': 'Ask for a name that says what the work is, not t1/t2.',
      'field.resumeInterrupted': 'Rescue a stopped subagent',
      'field.resumeInterrupted.desc': 'Message it to carry on when it errors out; off means the lead takes the work back.',
      'field.rescueAttempts': 'Rescue attempts',
      'field.rescueAttempts.desc': 'How many messages before the lead takes the work back. 1 means one try, default 2.',
      'field.deliverGate': 'No closing early',
      'field.deliverGate.desc': 'While the requirement list still has open rows the host bounces the turn so the lead takes one more step. A teammate still running does not count — ending the turn is how you wait for it.',
      'field.pollGuard': 'No polling while waiting',
      'field.pollGuard.desc': 'While a teammate is still running, wait_agent and list_agents are refused (TEAM_POLL_BLOCKED): its result arrives as a new message, so ending the turn is how you wait. Off allows repeated status checks.',
      'field.maxBlockedPerTurn': 'Deny ceiling per turn',
      'field.maxBlockedPerTurn.desc': 'Past it the gate allows and records, so nothing deadlocks. Only under enforce.',
      'field.litterNudges': 'Open-task reminder',
      'field.litterNudges.desc': 'Remind the lead to close what is still open.',
      'field.redispatchNudge': 'Keep dispatching',
      'field.redispatchNudge.desc': 'After a teammate reports back, or after the user asks for something new, keep sending work out instead of stopping.',
      'field.autoPurgeCompleted': 'Purge completed tasks',
      'field.autoPurgeCompleted.desc': 'On: remind the model to delete finished tasks. Off: keep them.',
      'field.purgeTiming': 'Purge timing',
      'field.purgeTiming.desc': 'The earlier it is cleared the cleaner the board; the later it is, the less it interrupts.',
      'field.purgeTiming.next-turn': 'Next turn',
      'field.purgeTiming.immediate': 'Immediately',
      'field.purgeTiming.off': 'Never',
      'field.purgeNudgeLimit': 'Purge reminder ceiling',
      'field.purgeNudgeLimit.desc': 'Give up on a batch after this many reminders.',
      'field.showCompletedInPanel': 'Show completed rows',
      'field.showCompletedInPanel.desc': 'Task board only: on keeps finished tasks greyed out at the bottom, off hides them. The subagent table always lists every subagent.',
      'field.purgeArchive': 'Archive before deleting',
      'field.purgeArchive.desc': 'Write the whole task into the ledger before it goes.',
      'field.rosterPath': 'Roster path',
      'field.rosterPath.desc': 'The cross-session agent roster team_roster reads and writes.',
      'field.metricsPath': 'Ledger path',
      'field.metricsPath.desc': 'JSONL, one event per line, greppable.',
      'field.rosterBackupDir': 'Roster backup directory',
      'field.rosterBackupDir.desc': 'The original file is copied here before every append.',
      'group.session': 'This conversation',
      'view.requirements': 'User requirements',
      'view.requirementsCount': '{n} total · {open} open',
      'view.requirementsEmpty': 'No user requirements recorded yet. When the user asks for something new, record it first: team_requirement action=add text="..."',
      'view.showDoneRequirements': 'Show completed',
      'req.col.status': 'Status',
      'req.col.order': 'Order',
      'req.moveUp': 'Move up — higher rows go first',
      'req.moveDown': 'Move down',
      'req.status.open': 'Open',
      'req.status.in_progress': 'In progress',
      'req.status.waiting': 'Waiting on you',
      'req.status.done': 'Done',
      'req.kind.need': 'Need',
      'req.kind.direction': 'Direction',
      'req.kind.note': 'Note',
      'req.kind.constraint': 'Constraint',
      'req.error': 'Could not read the requirement list: ',
      'req.notesError': 'Could not read the summary list: ',
      'view.notes': 'What the agent worked out',
      'view.notesEmpty': 'The agent has not worked anything out yet. Plans, directions and constraints it inferred go on this list: team_requirement action=add list="notes" text="..."',
      'view.notesCount': '{n}',
      'view.background': 'Other notes',
      'view.backgroundCount': '{n}',
      'view.backgroundMore': 'Show all {n}',
      'view.backgroundLess': 'Collapse',
      'view.backgroundMoreInGroup': '{n} more',
      'group.requirements': 'User requirements',
      'group.requirements.desc': 'Everything the user asked for, kept apart from the task board. Open items are injected every turn.',
      'field.requirementTracking': 'Track user requirements',
      'field.requirementTracking.desc': 'Off means no injection, no gate, and no block in the panel.',
      'field.requirementGate': 'Gate dispatch on requirements',
      'field.requirementGate.desc': 'Blocks team_task_create and subagent / subagent_fork until one requirement is recorded this conversation; after that, each new user message must be added to the list before dispatch resumes.',
      'field.requirementNudge': 'Remind while items are open',
      'field.requirementNudge.desc': 'Reminds at the start of each turn. Off only drops the reminder, not the list.',
      'field.showCompletedRequirements': 'Show completed requirements',
      'field.showCompletedRequirements.desc': 'Affects this block only.',
      'field.autoPurgeRequirements': 'Auto-purge completed requirements',
      'field.autoPurgeRequirements.desc': 'On removes a requirement once it is done; off keeps it.',
      'field.requirementPurgeTiming': 'Requirement purge timing',
      'field.requirementPurgeTiming.desc': 'Earlier is tidier, later interrupts this step less.',
      'field.requirementPurgeTiming.off': 'Never',
      'field.requirementPurgeTiming.next-turn': 'Next turn',
      'field.requirementPurgeTiming.immediate': 'Immediately',
      'field.requirementDir': 'Requirement directory',
      'field.requirementDir.desc': 'One JSON file per conversation, read and written by team_requirement.',
      'save.persistFailed': 'Save failed: the value did not read back',
      'save.notLoaded': 'The configuration has not loaded',
      'save.readonly': 'Not writable right now',
      'err.noNamespace': 'No team-dispatch section in settings.describe',
    }

    // ------------------------------------------------------------------- helpers

    /**
     * Strip the remote envelope.
     *
     * The bridge answers `{ ok, value }`, so reading the payload directly yields
     * `undefined` and every downstream check sees an absent namespace — which is
     * how a working plugin renders as a dead control.
     */
    function unwrap (response) {
      if (response === null || typeof response !== 'object' || typeof response.ok !== 'boolean') return response
      if (!response.ok) {
        const error = response.error
        const message = error !== null && typeof error === 'object' && typeof error.message === 'string'
          ? error.message
          : 'settings request was refused'
        throw new Error(message)
      }
      return response.value
    }

    /** Bound a remote call so a pending bridge shows an error instead of hanging. */
    function withTimeout (promise, ms, label) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms)
        Promise.resolve(promise).then(
          (value) => { clearTimeout(timer); resolve(value) },
          (error) => { clearTimeout(timer); reject(error) },
        )
      })
    }

    function describeError (error) {
      if (error === null || error === undefined) return ''
      if (typeof error === 'string') return error
      const text = typeof error.message === 'string' && error.message !== ''
        ? error.message
        : String(error)
      // 宿主的原子写有一把文件锁，并发保存会等超时。原文是
      // "atomic-write: timed out waiting for the writer lock at ..."，
      // 对着这行英文点第二次保存没有意义，所以说清楚发生了什么、该怎么做。
      if (/writer lock|timed out waiting/i.test(text)) {
        return '配置文件正被另一个写入占用，等一秒再点一次'
      }
      return text
    }

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    /** 保存撞上宿主写锁时的等待间隔，用完就认输。 */
    const LOCK_RETRY_DELAYS = [250, 700, 1500]

    /** Whether a namespace view is this plugin's, judged by schema before value. */
    function looksLikeThisPlugin (view) {
      if (view === null || typeof view !== 'object') return false
      const value = view.value !== null && typeof view.value === 'object' ? view.value : {}
      if (typeof value.enabled === 'boolean' || typeof value.dispatchMode === 'string') return true
      const schema = view.schema
      const fields = schema !== null && typeof schema === 'object' ? (schema.dict ?? schema.properties) : undefined
      if (fields !== null && typeof fields === 'object' && 'enabled' in fields && 'dispatchMode' in fields) return true
      return false
    }

    function pickNamespace (namespaces) {
      if (!Array.isArray(namespaces)) return undefined
      for (const id of ENTRY_IDS) {
        const exact = namespaces.find((view) => view && view.ns === id)
        if (exact !== undefined) return exact
      }
      return namespaces.find(looksLikeThisPlugin)
    }

    // ------------------------------------------------------------- presentation

    // The view maths lives in `src/ui.js` so it is testable without React; this
    // half re-implements nothing. A drift between the two is a row whose header
    // and cells disagree about which columns exist.

    // Nine columns, in the order the row draws them. `model` is new: a spend
    // column makes you ask which model the money went to, and answering that in a
    // detail drawer instead of the row hides the one number the ledger exists for.
    // The first two columns name the agent and say what it is doing. They used to
    // be task/subject, which made the ledger read like a task list: a row is a
    // subagent, and the work it happens to hold is one of its attributes. The task
    // board is a separate block below, so the two never get confused again.
    const COLUMNS = ['index', 'agent', 'state', 'doing', 'model', 'spend', 'duration', 'cache', 'turns', 'steps']
    const COLUMN_FRACTIONS = [4, 15, 8, 18, 21, 9, 8, 7, 5, 5]
    const NARROW = 640
    // 表格能用的宽度不是容器宽:外层 .td-view 左右各 4px,.td-view__body 左右各 12px。
    // 这两笔只有这里算一次,别在各张表里各减一遍,否则改一条 CSS 就得回来找三处。
    const CHROME_X = 4 * 2 + 12 * 2
    const ROW_PADDING = CHROME_X
    const COLUMN_GAP = 16
    // Floors, not just proportions: a 5% track is 24px at 640 and "缓存命中"
    // needs 44px, so each column reserves what its own header needs and only the
    // surplus is split by COLUMN_FRACTIONS.
    const COLUMN_MIN_PX = {
      index: 26, agent: 52, state: 44, doing: 52, model: 106,
      spend: 46, duration: 42, cache: 46, turns: 24, steps: 24,
    }
    // No `off`: that is what the plugin's own switch means, and it lives in the
    // plugin list. A second off in the form is how one of them says on while the
    // other says off.
    const MODES = ['enforce', 'warn']
    const PURGE_TIMINGS = ['next-turn', 'immediate', 'off']
    const REQUIREMENT_PURGE_TIMINGS = ['off', 'next-turn', 'immediate']
    // Same path the host route registers. Kept as a literal here rather than
    // imported, because the client bundle cannot reach the server entry.
    const ROSTER_ROUTE_URL = '/api/team-dispatch/roster'
    // 派发与登记方向是同一步的事，间隔不会长；留一个宽窗口是为了容忍慢启动
    // 和时钟抖动，不是为了让别的对话的记录挤进来。
    const ROSTER_LINK_MS = 6 * 60 * 60 * 1000
    // 需求清单的只读通道，路径跟 index.js 那条一致。
    const REQUIREMENTS_ROUTE_URL = '/api/team-dispatch/requirements'

    function visibleColumns (width) {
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

    function columnWidths (width) {
      const w = Number.isFinite(width) && width > 0 ? width : 720
      const visible = visibleColumns(w)
      const content = Math.max(0, w - CHROME_X - COLUMN_GAP * Math.max(0, visible.length - 1))
      const floors = visible.reduce((sum, column) => sum + COLUMN_MIN_PX[column], 0)
      const total = visible.reduce((sum, column) => sum + COLUMN_FRACTIONS[COLUMNS.indexOf(column)], 0)
      const rows = content <= floors
        ? visible.map((column) => ({
            column,
            px: Math.max(0, Math.round((COLUMN_FRACTIONS[COLUMNS.indexOf(column)] / total) * content)),
          }))
        : visible.map((column) => ({
            column,
            px: COLUMN_MIN_PX[column] + Math.round((COLUMN_FRACTIONS[COLUMNS.indexOf(column)] / total) * (content - floors)),
          }))
      // 每列各自取整会攒出几个 px 的残差,最后一列吃掉它,轨道总和才跟 content 严丝合缝
      const last = rows[rows.length - 1]
      if (last !== undefined) {
        const used = rows.reduce((sum, entry) => sum + entry.px, 0)
        last.px = Math.max(0, last.px + (content - used))
      }
      return rows
    }

    function gridTemplate (width) {
      // Pixels, not percentages: `gap` is taken out of the container after the
      // percentage tracks are resolved, so nine tracks summing to 100% plus eight
      // 16px gaps is a row wider than the pane and the right-hand columns clip.
      return columnWidths(width).map((entry) => `${entry.px}px`).join(' ')
    }

    function formatTokens (value) {
      if (!Number.isFinite(value) || value < 0) return '—'
      if (value < 1000) return String(Math.round(value))
      if (value < 1e6) return `${(value / 1000).toFixed(value < 1e4 ? 1 : 0)}k`
      return `${(value / 1e6).toFixed(1)}M`
    }

    function formatDuration (ms) {
      if (!Number.isFinite(ms) || ms < 0) return '—'
      if (ms < 1000) return `${Math.round(ms)}ms`
      if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
      const total = Math.floor(ms / 1000)
      return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, '0')}s`
    }

    function formatSpend (usd) {
      if (!Number.isFinite(usd) || usd < 0) return '—'
      if (usd === 0) return '$0'
      if (usd < 0.01) return `$${usd.toFixed(4)}`
      if (usd < 1) return `$${usd.toFixed(3)}`
      return `$${usd.toFixed(2)}`
    }

    /**
     * USD per token for the shipping route. An estimate: the client has no pricing
     * service, and the ledger keeps the exact counters either way.
     */
    /**
     * How often a running row's clock is repainted.
     *
     * The duration is computed from the projection's `active.since`, not from a
     * counter, so repainting is all it takes to make the number advance. It used
     * to advance only when the session projection store happened to publish
     * something, which is why the clock jumped in fits instead of ticking.
     */
    // 250ms 而不是 1000ms：数字按 0.1s 的精度显示，一秒才重画一次的话每次
    // 直接跳 1.0s，看着就是一卡一卡（req-175）。一秒四帧在台账这种行数下
    // 不会有任何可感知的开销，而秒表看起来是在走的。
    const TICK_MS = 250

    // 需求清单的重拉节奏。有活跑着就勤一点，闲下来 15 秒一次——它不是投影，
    // 没有推送，只能自己问。
    const REQUIREMENTS_BUSY_MS = 4000
    const REQUIREMENTS_IDLE_MS = 15000

    const PRICES = Object.freeze({
      input: 0.27 / 1e6,
      output: 1.1 / 1e6,
      cacheRead: 0.07 / 1e6,
      cacheWrite: 0.27 / 1e6,
    })

    function elapsedMs (timing, running, now) {
      if (timing === null || typeof timing !== 'object') return Number.NaN
      const settled = Number.isFinite(timing.settledMs) ? timing.settledMs : 0
      const active = timing.active
      if (active === null || typeof active !== 'object') return settled
      const through = running ? now : active.through
      return settled + Math.max(0, (Number.isFinite(through) ? through : now) - active.since)
    }

    /**
     * The four billed buckets out of a `tokenUsage` projection.
     *
     * The host publishes them flat on the projection (`values.tokenUsage.outputTokens`),
     * which is what every other reader on the client does — fast-mode reads
     * `tokenUsage.outputTokens` and the bill view reads `cacheReadTokens` the same
     * way. The nested `totals` shape is kept as a fallback only because a
     * projection written by an older host carried it; reading `totals` first is
     * what made spend and cache hit render as em dashes while duration and model,
     * which come from other projections, still worked.
     */
    function usageBuckets (usage) {
      if (usage === null || typeof usage !== 'object') return undefined
      const flat = usage
      const nested = usage.totals !== null && typeof usage.totals === 'object' ? usage.totals : undefined
      const pick = (key) => {
        if (Number.isFinite(flat[key])) return flat[key]
        if (nested !== undefined && Number.isFinite(nested[key])) return nested[key]
        return undefined
      }
      const buckets = {
        uncachedInputTokens: pick('uncachedInputTokens'),
        outputTokens: pick('outputTokens'),
        cacheReadTokens: pick('cacheReadTokens'),
        cacheWriteTokens: pick('cacheWriteTokens'),
      }
      // The host's own TokenUsage carries `inputTokens` (everything sent, cached
      // or not); `uncachedInputTokens` is what dsh-bill subtracts out of it and
      // publishes. Depending on the host build only one of the two exists, so
      // derive the missing one rather than pricing the whole prompt at full rate.
      if (buckets.uncachedInputTokens === undefined) {
        const total = pick('inputTokens')
        if (Number.isFinite(total)) {
          const cached = (Number.isFinite(buckets.cacheReadTokens) ? buckets.cacheReadTokens : 0)
            + (Number.isFinite(buckets.cacheWriteTokens) ? buckets.cacheWriteTokens : 0)
          buckets.uncachedInputTokens = Math.max(0, total - cached)
        }
      }
      for (const value of Object.values(buckets)) {
        if (value !== undefined) return buckets
      }
      return undefined
    }

    function spendOf (usage) {
      const buckets = usageBuckets(usage)
      if (buckets === undefined) return Number.NaN
      const at = (key) => (Number.isFinite(buckets[key]) ? buckets[key] : 0)
      return at('uncachedInputTokens') * PRICES.input
        + at('outputTokens') * PRICES.output
        + at('cacheReadTokens') * PRICES.cacheRead
        + at('cacheWriteTokens') * PRICES.cacheWrite
    }

    function cacheHitOf (usage) {
      const buckets = usageBuckets(usage)
      if (buckets === undefined) return '—'
      const read = buckets.cacheReadTokens ?? 0
      const fresh = buckets.uncachedInputTokens ?? 0
      const write = buckets.cacheWriteTokens ?? 0
      const total = read + fresh + write
      if (total <= 0) return '—'
      return `${Math.round((read / total) * 100)}%`
    }

    function textOrDash (value) {
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : '—'
    }

    /**
     * Turns and steps come from `sessionStats`, not from `tokenUsage`.
     *
     * They are two separate projections: the host's own footer reads steps off
     * `sessionStats.steps`, and `dsh-context` folds the same key into
     * `{turns, steps}`. `usage.last` was this plugin's guess and the host never
     * published it, which is why both columns stayed em dashes.
     */
    function countOf (stats, key, usage, timeline) {
      if (stats !== null && typeof stats === 'object' && Number.isFinite(stats[key])) return stats[key]
      // A subagent session rarely carries `sessionStats` — nothing folds that
      // projection for a child — but `dsh-context` folds the same two counters
      // into `contextTimeline.counts`, which a child does have. Reading the
      // second source is what keeps these two columns from being em dashes on
      // every row of a table whose other columns are full.
      const counts = timeline !== null && typeof timeline === 'object' ? timeline.counts : undefined
      if (counts !== null && typeof counts === 'object' && Number.isFinite(counts[key])) return counts[key]
      if (usage && usage.last && Number.isFinite(usage.last[key === 'turns' ? 'turn' : 'step'])) {
        return usage.last[key === 'turns' ? 'turn' : 'step']
      }
      return Number.NaN
    }

    function rowCells ({ index, agent, doing, model, usage, stats, timing, running, now, timeline }) {
      const turns = countOf(stats, 'turns', usage, timeline)
      const steps = countOf(stats, 'steps', usage, timeline)
      return {
        index: String(Number.isFinite(index) ? index : ''),
        agent: textOrDash(agent),
        // The dictionary key, not the word: rowCells is pure and has no `t`.
        // SubagentRows translates it at the point of render.
        state: running === true ? 'state.running' : 'state.settled',
        doing: textOrDash(doing),
        model: textOrDash(model),
        spend: formatSpend(spendOf(usage)),
        duration: formatDuration(elapsedMs(timing, running === true, Number.isFinite(now) ? now : Date.now())),
        cache: cacheHitOf(usage),
        turns: Number.isFinite(turns) ? String(turns) : '—',
        steps: Number.isFinite(steps) ? String(steps) : '—',
      }
    }

    // ------------------------------------------------------------ the sessions column

    function sanitiseChoices (map, limit = 200) {
      const out = {}
      if (map === null || typeof map !== 'object') return out
      for (const [sessionId, entry] of Object.entries(map)) {
        if (typeof sessionId !== 'string' || sessionId === '') continue
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
        const clean = {}
        if (typeof entry.dispatchOn === 'boolean') clean.dispatchOn = entry.dispatchOn
        if (entry.dispatchMode === 'A' || entry.dispatchMode === 'B') clean.dispatchMode = entry.dispatchMode
        if (entry.reusePolicy === 'reuse' || entry.reusePolicy === 'new') clean.reusePolicy = entry.reusePolicy
        // Every switch the shortcut panel writes has to survive this list. A key
        // missing here is a row that looks live, accepts the click, and does
        // nothing — the write goes out and the sanitiser drops it on the floor.
        for (const key of ['autoPurgeCompleted', 'resumeInterrupted', 'subagentGoalMode', 'meaningfulSubject', 'followMainModel', 'preflightCheck', 'deliverGate', 'pollGuard']) {
          if (typeof entry[key] === 'boolean') clean[key] = entry[key]
        }
        // 数字字段不能混进上面那个 boolean 循环——混进去的结果是写出去的每个值都被
        // 静默丢掉，面板上点了跟没点一样，而这正是这段注释在防的事。
        if (Number.isFinite(entry.rescueAttempts)) clean.rescueAttempts = Math.floor(entry.rescueAttempts)
        // 团队上限走同一条数字路。0 是合法值（不限），所以判的是「是不是有限数」，
        // 不是真假；混进上面那个 boolean 循环就会被静默丢掉——面板上点了没效果。
        if (Number.isFinite(entry.teamCap) && entry.teamCap >= 0) clean.teamCap = Math.floor(entry.teamCap)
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

    function parseChoices (raw) {
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return sanitiseChoices(raw)
      if (typeof raw !== 'string' || raw.trim() === '') return {}
      try {
        const parsed = JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? sanitiseChoices(parsed) : {}
      } catch {
        return {}
      }
    }

    const encodeChoices = (map) => JSON.stringify(sanitiseChoices(map))

    function ownChoice (map, sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return undefined
      const entry = map && typeof map === 'object' ? map[sessionId] : undefined
      return entry === undefined || entry === null || typeof entry !== 'object' ? undefined : entry
    }

    function withOwn (map, sessionId, patch) {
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

    function dispatchOnOf (map, sessionId, sharedDefault) {
      const own = ownChoice(map, sessionId)
      if (own !== undefined && typeof own.dispatchOn === 'boolean') return own.dispatchOn
      return sharedDefault !== false
    }

    function dispatchModeOf (map, sessionId, sharedDefault) {
      const own = ownChoice(map, sessionId)
      if (own !== undefined && (own.dispatchMode === 'A' || own.dispatchMode === 'B')) return own.dispatchMode
      return sharedDefault === 'B' ? 'B' : 'A'
    }

    /**
     * The reuse policy in force. One radio group instead of two checkboxes: two
     * mutually exclusive boxes cannot express "decide when the task arrives", and
     * the old build papered over that with a conflict warning. The old boolean
     * spellings still resolve so an older stored patch keeps its meaning.
     */
    function reusePolicyOf (value) {
      const source = value && typeof value === 'object' ? value : {}
      if (source.reusePolicy === 'new' || source.reusePolicy === 'reuse') return source.reusePolicy
      if (source.alwaysSpawnNew === true) return 'new'
      return 'reuse'
    }

    /** Flatten the host's model catalog into select options. */
    function modelChoices (catalog) {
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

    function effortChoices (catalog, value) {
      const route = parseRoute(value) ?? defaultRoute(catalog)
      if (route === undefined) return []
      const key = JSON.stringify([route.provider, route.model])
      const found = modelChoices(catalog).find((choice) => choice.value === key)
      return found === undefined ? [] : found.efforts
    }

    /** The model a "follow" route lands on, so effort can follow it too. */
    function defaultRoute (catalog) {
      const fallback = catalog !== null && typeof catalog === 'object' ? catalog.default : undefined
      if (fallback === null || typeof fallback !== 'object') return undefined
      if (typeof fallback.provider !== 'string' || typeof fallback.model !== 'string') return undefined
      return { provider: fallback.provider, model: fallback.model }
    }

    /** Split a stored route value into provider and model; undefined means "follow". */
    function parseRoute (value) {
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

    function routeLabel (value, catalog) {
      const parsed = parseRoute(value)
      if (parsed === undefined) return '与主对话一致'
      if (catalog !== undefined) {
        const found = modelChoices(catalog).find((choice) => choice.value === value)
        if (found !== undefined) return found.label
      }
      return parsed.model
    }

    // --------------------------------------------------------------------- icons

    /**
     * The dispatch mark: one root node fanning out into three children.
     *
     * The two grids are drawn separately rather than scaled, because a 24-unit
     * shape rendered at 16px puts every node off the pixel grid. Spokes stop short
     * of each child's edge — the spec's own path data ends exactly on it, which at
     * 16px leaves no gap and reads as a blob.
     */
    const ICON_24 = {
      viewBox: '0 0 24 24',
      strokeWidth: 1.5,
      nodes: [[5, 12, 1.75], [19.5, 5.5, 1.5], [19.5, 12, 1.5], [19.5, 18.5, 1.5]],
      path: 'M7.5 12H10.5M10.5 5.5V18.5M10.5 5.5H17M10.5 12H17M10.5 18.5H17',
    }
    const ICON_16 = {
      viewBox: '0 0 16 16',
      strokeWidth: 1.5,
      nodes: [[3.5, 8, 1.5], [12.5, 3.5, 1.5], [12.5, 8, 1.5], [12.5, 12.5, 1.5]],
      path: 'M5.75 8H8M8 3.5V12.5M8 3.5H9.75M8 8H9.75M8 12.5H9.75',
    }

    /**
     * The icon, in one of four states.
     *
     * `on` is the active state (accent colour, full opacity), `off` the default,
     * `hover` the pointer state, `disabled` the unavailable one. Colour comes from
     * `currentColor` and the CSS variables, so the icon follows the theme instead
     * of hard-coding a palette.
     */
    function DispatchIcon (props) {
      const size = Number.isFinite(props.size) ? props.size : 16
      const grid = size <= 16 ? ICON_16 : ICON_24
      return react.createElement(
        'svg',
        {
          viewBox: grid.viewBox,
          width: size,
          height: size,
          fill: 'none',
          'aria-hidden': 'true',
          focusable: 'false',
          className: 'td-icon',
          'data-state': props.state ?? 'off',
        },
        react.createElement('path', {
          d: grid.path,
          stroke: 'currentColor',
          strokeWidth: grid.strokeWidth,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        ...grid.nodes.map((node, index) => react.createElement('circle', {
          key: index,
          cx: node[0],
          cy: node[1],
          r: node[2],
          fill: 'currentColor',
          stroke: 'none',
        })),
      )
    }

    // --------------------------------------------------------------------- state

    /**
     * The single cache every view reads.
     *
     * Not a second source of truth: `refresh()` replaces it wholesale from
     * `settings.describe()`, and every write goes through `settings.update` first.
     * `patch` is the panel's own per-conversation entry, applied on read so a row
     * paints immediately and is corrected by the next refresh.
     */
    const store = {
      phase: 'loading',
      error: '',
      ns: undefined,
      revision: undefined,
      value: {},
      sessions: {},
      busy: false,
      writeError: '',
      sessionId: undefined,
      panelOpen: false,
      tabOpen: false,
      routeFor: undefined,
      catalog: undefined,
      catalogLoading: false,
      catalogError: '',
      roster: undefined,
      rosterSession: '',
      rosterError: '',
      requirements: undefined,
      // 这两份数据属于哪个会话。store 是全局的一份，切会话时如果新数据还没回来，
      // 面板会把上一个会话的清单顶上来——用户看到的就是「把别的对话的内容整过来了」。
      // 数据带着归属走，读的时候只认匹配的那份，对不上就当没有。
      requirementsFor: undefined,
      requirementError: '',
      notes: undefined,
      notesFor: undefined,
      notesError: '',
      now: Date.now(),
      listeners: new Set(),
    }

    function emit () {
      for (const listener of [...store.listeners]) {
        try {
          listener()
        } catch {
          // A broken subscriber must not break the others.
        }
      }
    }

    function subscribe (listener) {
      store.listeners.add(listener)
      return () => store.listeners.delete(listener)
    }

    // ------------------------------------------------------------------ registry

    /**
     * Which surfaces are currently registered.
     *
     * The plugin's master switch has to remove all three at once, and a slot
     * entry cannot be hidden by rendering `null` — the settings nav builds its
     * rows from the slot ledger, so a null entry would leave an empty nav row.
     * Registration is therefore conditional, and this is the handle that makes it
     * so.
     */
    const registry = { registered: false, disposers: [] }

    function disposeAll () {
      for (const dispose of registry.disposers.splice(0)) {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          // Disposal of one surface must not strand the others.
        }
      }
      registry.registered = false
    }

    // ------------------------------------------------------------------- refresh

    /**
     * Read the host's model catalog once.
     *
     * The dropdowns offer what the user can actually choose, which is the host's
     * answer, not a list this plugin could keep in sync. Failure is not fatal: the
     * selects fall back to showing the stored value with a "same" option, and the
     * next refresh tries again.
     */
    /**
     * Fetch the host's model registry, once.
     *
     * `remote.session` is its own injected service — it does not arrive with
     * plain `remote` — so an incomplete inject list used to leave `session`
     * undefined here and the failure was swallowed into the log. The dropdown
     * then showed only "follow the main conversation", which looks exactly like
     * a host that has one model. Whatever goes wrong is kept in `catalogError`
     * so the dropdown can say so instead of silently rendering short.
     */
    /**
     * The roster, fetched over the plugin's own read-only route.
     *
     * The host freezes a subagent's `label` at creation and offers no rename, so
     * a reused agent keeps showing the job it was made for. The roster's "干过什么"
     * column is the only field that moves, which makes it the only honest answer
     * to "what is this one doing now". A failure leaves the cache undefined and
     * the table falls back to the frozen label — never to a blank column.
     */
    async function loadRoster () {
      if (typeof fetch !== 'function') return
      const sessionId = typeof store.sessionId === 'string' ? store.sessionId : ''
      store.rosterSession = sessionId
      try {
        // 花名册是跨会话的，路由按会话把范围收窄到本会话派过的代理，
        // 否则表格看着像别的对话的队友也归在这里（req-19）。
        const url = sessionId === ''
          ? ROSTER_ROUTE_URL
          : `${ROSTER_ROUTE_URL}?session=${encodeURIComponent(sessionId)}`
        const response = await withTimeout(fetch(url, { credentials: 'same-origin' }), 6000, 'roster')
        if (response === null || typeof response !== 'object' || response.ok !== true) {
          store.rosterError = 'http'
          return
        }
        const body = await response.json()
        const records = body && Array.isArray(body.records) ? body.records : []
        // One name, many rows: the roster is shared by every conversation and
        // project, and agent names are reusable serials. Keep the whole history
        // per name and let the reader pick by time — a Map of one row per name
        // silently overwrote every older entry, which is what made the table
        // show other conversations' work.
        const byName = new Map()
        for (const record of records) {
          if (record === null || typeof record !== 'object') continue
          if (typeof record.name !== 'string' || record.name === '') continue
          const history = byName.get(record.name)
          if (history === undefined) byName.set(record.name, [record])
          else history.push(record)
        }
        store.roster = byName
        // 方向块只认这份按会话取出来的表：台账里没有本会话写过的方向，就
        // 什么都不显示，不再从花名册按名字猜（req-22）。
        store.directions = body && body.directions !== null && typeof body.directions === 'object'
          ? body.directions
          : {}
        store.rosterError = ''
      } catch (error) {
        store.rosterError = describeError(error)
      }
    }

    /**
     * 用户要求清单，走插件自己的只读通道。
     *
     * 失败不静默：错误写进 store.requirementError，区块顶上直接显示。
     * 空清单是正常结果，不是错误。
     */
    async function readRequirements (sessionId, which = 'user') {
      if (typeof sessionId !== 'string' || sessionId === '') return []
      if (typeof fetch !== 'function') return []
      const notes = which === 'notes'
      try {
        const url = `${REQUIREMENTS_ROUTE_URL}?session=${encodeURIComponent(sessionId)}${notes ? '&list=notes' : ''}`
        const response = await withTimeout(fetch(url, { credentials: 'same-origin' }), 6000, 'requirements')
        if (response === null || typeof response !== 'object' || response.ok !== true) {
          store[notes ? 'notesError' : 'requirementError'] = 'http'
          emit()
          return []
        }
        const body = await response.json()
        if (body === null || typeof body !== 'object' || body.ok !== true) {
          store[notes ? 'notesError' : 'requirementError'] =
            typeof body === 'object' && body !== null && typeof body.error === 'string' ? body.error : 'bad-body'
          emit()
          return []
        }
        const raw = Array.isArray(body.items) ? body.items : []
        const items = []
        for (const item of raw) {
          if (item === null || typeof item !== 'object') continue
          if (typeof item.id !== 'string' || item.id === '') continue
          if (typeof item.text !== 'string' || item.text === '') continue
          items.push({
            id: item.id,
            text: item.text,
            // 三态原样带过来：面板要能分开「没动」和「在办」，
            // 而认不出来的一律当 open——宁可多显示一条待办，也别把活藏了。
            status: item.status === 'done' ? 'done' : (item.status === 'in_progress' ? 'in_progress' : (item.status === 'waiting' ? 'waiting' : 'open')),
            // 后端只认这四个；认不出来的一律当真需求，宁可多拦一次也别把活漏了。
            kind: item.kind === 'direction' || item.kind === 'note' || item.kind === 'constraint' ? item.kind : 'need',
            ts: Number.isFinite(item.ts) ? item.ts : 0,
          })
        }
        store[notes ? 'notes' : 'requirements'] = items
        store[notes ? 'notesFor' : 'requirementsFor'] = sessionId
        store[notes ? 'notesError' : 'requirementError'] = ''
        emit()
        return items
      } catch (error) {
        store[notes ? 'notesError' : 'requirementError'] = describeError(error)
        emit()
        return []
      }
    }

    // 顺序就是优先级，所以「调优先级」在界面上就是上移一格（req-182）。
    // 写回之后直接把服务端返回的那份塞进 store：本地自己重排一遍也行，
    // 但服务端还会顺手处理跳过条目的位置，两边算法不一致时面板会跳一下。
    async function moveRequirement (sessionId, which, id, direction, neighborId) {
      if (typeof sessionId !== 'string' || sessionId === '' || typeof fetch !== 'function') return false
      const notes = which === 'notes'
      try {
        const response = await withTimeout(fetch(REQUIREMENTS_ROUTE_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session: sessionId, list: notes ? 'notes' : 'user', id, direction, neighbor: neighborId }),
        }), 6000, 'requirements-move')
        const body = response !== null && typeof response === 'object' && response.ok === true ? await response.json() : null
        if (body === null || typeof body !== 'object' || body.ok !== true) {
          store[notes ? 'notesError' : 'requirementError'] =
            typeof body === 'object' && body !== null && typeof body.error === 'string' ? body.error : 'http'
          emit()
          return false
        }
        const raw = Array.isArray(body.items) ? body.items : []
        const items = []
        for (const item of raw) {
          if (item === null || typeof item !== 'object') continue
          if (typeof item.id !== 'string' || item.id === '' || typeof item.text !== 'string') continue
          items.push({
            id: item.id,
            text: item.text,
            status: item.status === 'done' ? 'done' : (item.status === 'in_progress' ? 'in_progress' : (item.status === 'waiting' ? 'waiting' : 'open')),
            kind: item.kind === 'direction' || item.kind === 'note' || item.kind === 'constraint' ? item.kind : 'need',
            ts: Number.isFinite(item.ts) ? item.ts : 0,
          })
        }
        store[notes ? 'notes' : 'requirements'] = items
        store[notes ? 'notesFor' : 'requirementsFor'] = sessionId
        store[notes ? 'notesError' : 'requirementError'] = ''
        emit()
        return true
      } catch (error) {
        store[notes ? 'notesError' : 'requirementError'] = describeError(error)
        emit()
        return false
      }
    }

    async function loadCatalog (remote) {
      if (store.catalogLoading) return
      const session = remote && remote.session
      if (session === undefined || typeof session.modelCatalog !== 'function') {
        store.catalogError = 'no-remote'
        emit()
        return
      }
      store.catalogLoading = true
      try {
        const result = unwrap(await withTimeout(session.modelCatalog(), 8000, 'session/modelCatalog'))
        store.catalog = result
        store.catalogError = ''
      } catch (error) {
        store.catalogError = describeError(error)
        hostLogger?.warn?.('team-dispatch: model catalog unavailable: %s', store.catalogError)
      } finally {
        store.catalogLoading = false
        emit()
      }
    }

    /**
     * Re-read the configuration.
     *
     * Safe to call at any time: a failure is stored as state, never thrown at the
     * caller. The shared fields are the default and the `sessions` column
     * overrides them for this conversation, which is why two open tabs can show
     * different switches at the same time.
     */
    async function refresh (remote, sessionId) {
      if (typeof sessionId === 'string' && sessionId !== '') store.sessionId = sessionId
      if (store.catalog === undefined) void loadCatalog(remote)
      if (store.roster === undefined || (typeof store.sessionId === 'string' && store.rosterSession !== store.sessionId)) void loadRoster()
      try {
        const result = unwrap(await withTimeout(remote.settings.describe(), 6000, 'settings/describe'))
        const view = pickNamespace(result && result.namespaces)
        if (view === undefined) {
          store.phase = 'absent'
          store.error = ''
          store.ns = undefined
          store.revision = undefined
          store.value = {}
          store.sessions = {}
          emit()
          return false
        }
        const value = view.value !== null && typeof view.value === 'object' ? view.value : {}
        store.value = value
        store.sessions = parseChoices(value.sessions)
        store.ns = view.ns
        store.revision = view.revision
        store.phase = 'ready'
        store.error = ''
        emit()
        return true
      } catch (error) {
        store.phase = 'error'
        store.error = describeError(error)
        emit()
        return false
      }
    }

    /**
     * Write one patch.
     *
     * `options.entry` writes only this conversation's row inside the `sessions`
     * column; anything else goes to the shared fields. Optimistic state is applied
     * first (so a click paints at once) and rolled back from the re-read on
     * failure — a stale revision is the likeliest refusal, so the failure path also
     * resyncs.
     */
    async function write (remote, patch, options = {}) {
      if (store.phase !== 'ready' || store.ns === undefined) return false
      if (store.busy) return false
      const before = { value: store.value, sessions: store.sessions, revision: store.revision }
      const shared = patch && typeof patch === 'object' ? patch : {}
      const entry = options.entry
      const scoped = entry !== undefined && typeof entry === 'object'
      const outgoing = scoped
        ? { ...shared, sessions: encodeChoices(withOwn(store.sessions, store.sessionId, entry)) }
        : { ...shared }
      if (scoped) {
        store.sessions = parseChoices(outgoing.sessions)
      }
      store.busy = true
      store.writeError = ''
      emit()
      try {
        // 连续点两下会撞上宿主的写锁，第一次超时并不代表这次保存失败。
        // 退避重试比重放整段乐观状态便宜，也不会让用户看到假失败。
        for (let attempt = 0; ; attempt += 1) {
          try {
            unwrap(await withTimeout(remote.settings.update(store.ns, outgoing, store.revision), 15000, 'settings/update'))
            break
          } catch (error) {
            const locked = /writer lock|timed out waiting/i.test(describeError(error))
            if (!locked || attempt >= LOCK_RETRY_DELAYS.length) throw error
            await sleep(LOCK_RETRY_DELAYS[attempt])
          }
        }
        store.busy = false
        // The host may answer before the mirror observes the new revision; a short
        // settle loop is cheaper than a flickering chip.
        for (const delay of [0, 120, 300, 700]) {
          if (delay > 0) await sleep(delay)
          await refresh(remote)
          if (store.phase === 'ready') break
        }
        emit()
        return true
      } catch (error) {
        store.busy = false
        store.value = before.value
        store.sessions = before.sessions
        store.revision = before.revision
        store.writeError = describeError(error)
        emit()
        await refresh(remote)
        return false
      }
    }

    // ---------------------------------------------------------------- CSS

    const CSS = `
.td-chip{display:inline-flex;align-items:center;position:relative}
.td-icon{opacity:.78;transition:opacity .12s ease,color .12s ease;color:currentColor}
.td-icon[data-state='on']{opacity:1;color:var(--dsh-accent,currentColor)}
.td-icon[data-state='disabled']{opacity:.4}
.td-chip__button{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;cursor:pointer}
.td-chip__button:hover{background:var(--dsh-hover-bg,rgba(127,127,127,.14))}
/* Hover changes the background only. An earlier rule also forced opacity 1 here,
   which meant the one moment you look at the icon to decide whether to click it
   was the moment it stopped telling you the answer. */
.td-chip__button[data-disabled='true']{cursor:not-allowed}
.td-chip__button[data-disabled='true']:hover{background:transparent}
.td-chip__button[data-disabled='true'] .td-icon{opacity:.4}
.td-panel{position:absolute;right:0;bottom:calc(100% + 8px);z-index:60;width:320px;max-height:min(70vh,540px);overflow-y:auto;overscroll-behavior:contain;padding:8px;border-radius:10px;background:var(--dsh-menu-bg,var(--dsh-surface,#1c1c1e));border:1px solid var(--dsh-border,rgba(127,127,127,.25));box-shadow:0 10px 30px rgba(0,0,0,.28);display:flex;flex-direction:column;gap:2px}
.td-panel__row{display:flex;align-items:center;gap:10px;width:100%;padding:7px 8px;border:0;border-radius:7px;background:transparent;color:inherit;font-size:13px;text-align:left;cursor:pointer}
.td-panel__row:hover{background:var(--dsh-hover-bg,rgba(127,127,127,.14))}
.td-panel__row[disabled]{cursor:not-allowed;opacity:.55}
.td-panel__row[disabled]:hover{background:transparent}
.td-panel__label{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.td-panel__sub{font-size:11px;opacity:.6;white-space:normal;line-height:1.35}
/* 台账里的同一份行样式只读，不点开任何东西，光标别装成按钮。 */
.td-dirs{margin:2px 0 12px}
.td-dirs__idle{opacity:.55}
.td-dirs .td-panel__row{cursor:default}
.td-panel__value{flex:none;font-size:12px;opacity:.85}
.td-panel__group{display:flex;flex-direction:column;gap:2px;padding:2px 0}
.td-panel__group+.td-panel__group{border-top:1px solid var(--dsh-border,rgba(127,127,127,.18));margin-top:4px;padding-top:6px}
.td-panel__grouphead{display:flex;flex-direction:column;gap:1px;padding:4px 8px 4px;opacity:.62}
.td-panel__grouplabel{font-size:11px;letter-spacing:.03em}
.td-panel__mark{flex:none;width:14px;height:14px;display:inline-flex;align-items:center;justify-content:center;font-size:10px;line-height:1}
.td-panel__mark--checkbox{border-radius:4px;border:1px solid currentColor}
.td-panel__mark--checkbox[data-on='true']{background:currentColor}
.td-panel__mark--checkbox[data-on='true'] span{color:var(--dsh-menu-bg,var(--dsh-surface,#1c1c1e))}
/* One row per one-of-N question: label and explanation on the left, a native
   select on the right. It replaced two radio rows per question, which cost three
   lines each and still made you read both options to see which was in force. */
.td-panel__pick{display:flex;align-items:center;gap:10px;padding:7px 8px;border-radius:7px}
.td-panel__pick:hover{background:var(--dsh-hover-bg,rgba(127,127,127,.14))}
.td-panel__pickhead{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.td-panel__picklabel{font-size:13px}
.td-panel__select{flex:none;max-width:168px;padding:4px 6px;font-size:12px;background:rgba(127,127,127,.08);color:inherit;border:1px solid var(--dsh-border,rgba(127,127,127,.28));border-radius:5px;color-scheme:dark light}
.td-panel__select option{background:var(--dsh-bg,#1b1b1f);color:var(--dsh-fg,#e6e6e6)}
.td-panel__select:disabled{opacity:.55;cursor:not-allowed}
.td-panel__error{margin:2px 8px 4px;font-size:11px;line-height:1.4;padding:6px 8px;border-radius:6px;background:rgba(200,60,60,.14);border:1px solid rgba(200,60,60,.32)}
.td-panel__footer{margin-top:4px;border-top:1px solid var(--dsh-border,rgba(127,127,127,.22));padding-top:6px}
.td-panel__row--footer{font-size:12px;opacity:.9}
/* 撑满宿主给的那一格。宿主把 view 塞在一条横向 flex 里，默认 align-items:stretch
   只在交叉轴上生效，主轴方向不给宽，块级元素就按内容收缩——台账左边有字、右边
   一大片空白就是这么来的（req-179）。width:100% 把主轴也钉死，max-width:none 挡住
   宿主可能加的上限，box-sizing 让 padding 不再从宽度里倒扣。 */
.td-view{display:flex;flex-direction:column;width:100%;max-width:none;box-sizing:border-box;height:100%;min-height:0;font-size:12px;padding:0 4px}
.td-view__bar{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--dsh-border,rgba(127,127,127,.18));flex:none}
.td-view__title{font-size:13px;font-weight:600;margin-right:auto}
.td-view__body{flex:1;min-height:0;overflow:auto;padding:0 12px 16px}
.td-tab{display:flex;flex-direction:column;height:100%;min-height:0;font-size:12px}
.td-tab__bar{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--dsh-border,rgba(127,127,127,.18));flex:none}
.td-tab__title{font-size:12px;font-weight:600;margin-right:auto}
.td-tab__btn{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border:1px solid var(--dsh-border,rgba(127,127,127,.28));border-radius:6px;background:transparent;color:inherit;font-size:11px;cursor:pointer}
.td-tab__btn:hover{background:var(--dsh-hover-bg,rgba(127,127,127,.14))}
.td-tab__btn[data-on='true']{border-color:var(--dsh-accent,currentColor);color:var(--dsh-accent,currentColor)}
.td-tab__modes{display:flex;gap:0;padding:8px 12px;border-bottom:1px solid var(--dsh-border,rgba(127,127,127,.18));flex:none}
.td-tab__mode{flex:1;padding:5px 10px;border:1px solid var(--dsh-border,rgba(127,127,127,.28));background:transparent;color:inherit;font-size:11px;cursor:pointer}
/* Overlap the shared edge instead of deleting it. Removing the last segment's
   left border makes the selected state lose that edge entirely, because the
   highlight paints the border it has — so the box looked open on the left
   whenever B was chosen. */
.td-tab__mode:first-child{border-radius:6px 0 0 6px}
.td-tab__mode:last-child{border-radius:0 6px 6px 0;margin-left:-1px}
.td-tab__mode[data-on='true']{background:rgba(127,127,127,.2);color:var(--dsh-accent,inherit);border-color:var(--dsh-accent,currentColor);font-weight:600;position:relative;z-index:1}
.td-tab__body{flex:1;min-height:0;overflow:auto;padding:0 12px 12px}
.td-row{display:grid;align-items:center;gap:16px;height:44px;box-sizing:border-box;border-bottom:1px solid var(--dsh-border,rgba(127,127,127,.12));cursor:pointer}
.td-row[data-done='true']{opacity:.5}
.td-row:hover{background:var(--dsh-hover-bg,rgba(127,127,127,.09))}
.td-row__head{height:26px;cursor:default;font-size:11px;opacity:.62;letter-spacing:.02em}
.td-row__head:hover{background:transparent}
.td-cell{min-width:0;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:18px}
.td-cell--agent{font-size:13px;font-weight:600}
.td-cell--state{font-size:12px;opacity:.86}
.td-cell--doing{font-size:13px}
.td-cell--model{opacity:.82}
.td-cell--num{font-variant-numeric:tabular-nums;text-align:right}
.td-row__head .td-cell--num{text-align:right}
.td-empty{padding:16px 2px;font-size:12px;line-height:1.5;opacity:.7;overflow-wrap:anywhere}
/* Two blocks, one surface: the agents above, the task board below. The heading
   carries the counts because "how many subagents are there" was a question the
   table could not answer without counting rows. */
.td-sec{display:flex;align-items:baseline;gap:8px;padding:12px 0 4px;flex:none}
.td-sec:first-child{padding-top:2px}
.td-sec__name{font-size:12px;font-weight:600;opacity:.9}
.td-sec__note{font-size:11px;opacity:.55;font-variant-numeric:tabular-nums}
/* The block's own control sits at the far right of its heading, so it reads as
   belonging to the rows underneath it and not to the block above. */
.td-sec>.td-tab__btn{margin-left:auto;align-self:center}
.td-task{display:grid;align-items:center;gap:12px;min-height:34px;padding:5px 0;box-sizing:border-box;border-bottom:1px solid var(--dsh-border,rgba(127,127,127,.12))}
.td-task[data-status='completed']{opacity:.5}
.td-task[data-status='deleted']{opacity:.35;text-decoration:line-through}
.td-task[data-status='done']{opacity:.5}
.td-task__cell{min-width:0;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:17px}
.td-task__subject{font-size:12.5px}
.td-task__owner{opacity:.82}
.td-task__status{font-size:11px;opacity:.72}
.td-task__status[data-open='true']{opacity:.95}
/* 在办用强调色，但只染文字不铺底：一列铺底的色块会把整张表撕成格子。 */
.td-task__status[data-status='in_progress']{color:var(--dsh-accent,inherit);opacity:1;font-weight:500}
.td-task[data-kind='direction'] .td-task__subject,.td-task[data-kind='note'] .td-task__subject,.td-task[data-kind='constraint'] .td-task__subject{opacity:.72}
/* 需求正文是整句话，不是标签：nowrap 截断在窄容器里会一路顶到边界外，
   换行到两行既读得完，也保证行宽永远不超过容器。 */
.td-task__subject--wrap{white-space:normal;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;line-height:16px;padding:2px 0}
.td-move__box{display:flex;align-items:center;justify-content:flex-end;gap:2px}.td-move{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:1px solid var(--dsh-border,rgba(127,127,127,.28));border-radius:4px;background:transparent;color:inherit;font-size:11px;line-height:1;cursor:pointer}.td-move:hover{background:var(--dsh-hover-bg,rgba(127,127,127,.14))}.td-move[disabled]{opacity:.25;cursor:default}.td-move[disabled]:hover{background:transparent}
.td-group{margin:2px 0 6px}
.td-group__head{padding:2px 0;font-size:11px;opacity:.62}
.td-group__count{opacity:.8}
.td-group__more{padding:1px 0 3px;font-size:11px;opacity:.5}
.td-route{display:flex;flex-direction:column;gap:8px;padding:10px 0;border-bottom:1px solid var(--dsh-border,rgba(127,127,127,.12))}
.td-route__hint{font-size:11px;opacity:.62;line-height:1.45}
.td-route__row{display:flex;align-items:center;gap:8px}
.td-route__row label{font-size:11px;opacity:.7;width:78px;flex:none}
.td-route__row input,.td-route__row select{flex:1;min-width:0;padding:4px 7px;font-size:11px;background:transparent;color:inherit;border:1px solid var(--dsh-border,rgba(127,127,127,.28));border-radius:5px}
.td-form{display:flex;flex-direction:column;gap:18px;padding:2px 0 24px}
.td-form__group{display:flex;flex-direction:column;gap:2px}
.td-form__legend{font-size:12px;font-weight:600;padding:0 0 6px;opacity:.9}
.td-form__legenddesc{font-size:11px;line-height:1.45;opacity:.62;padding:0 0 8px}
/* Quiet, one line, above everything else: it is a nudge, not a setting. */
.td-form__promo{display:flex;align-items:center;gap:6px;font-size:11px;opacity:.62;padding:0 0 12px}
.td-form__promo a{color:inherit;text-decoration:none}
.td-form__promo a:hover{opacity:1;text-decoration:underline}
.td-form__promo span{opacity:.5}
.td-form__field{display:flex;flex-wrap:wrap;align-items:flex-start;gap:12px;padding:8px 0;border-bottom:1px solid var(--dsh-border,rgba(127,127,127,.12))}
.td-form__meta{flex:1 1 200px;min-width:0;display:flex;flex-direction:column;gap:3px}
.td-form__label{font-size:13px}
.td-form__desc{font-size:11px;line-height:1.45;opacity:.62;white-space:normal}
.td-form__control{flex:0 1 auto;min-width:0;display:flex;align-items:center;gap:6px;padding-top:2px}
.td-form__control input:not([type='checkbox']):not([type='radio']),.td-form__control select{min-width:0;box-sizing:border-box;padding:4px 7px;font-size:12px;background:rgba(127,127,127,.08);color:inherit;border:1px solid var(--dsh-border,rgba(127,127,127,.28));border-radius:5px}
.td-form__control input[type='text']{width:320px;max-width:100%}
.td-form__pair{display:inline-flex;align-items:center;gap:8px}
.td-form__note{font-size:11px;opacity:.62;white-space:nowrap}
.td-form__control input.td-form__wide{width:460px;max-width:100%}
/* The dropdown list is drawn by the OS, not by this stylesheet, so it does not
   inherit our colours. Without color-scheme, Windows paints a light popup under
   our light-on-dark text and the options become unreadable: the option{background}
   rule alone never applies to the native popup. */
.td-form__control select,.td-route__row select{color-scheme:dark light}
.td-form__control select option,.td-route__row select option{background:var(--dsh-bg,#1b1b1f);color:var(--dsh-fg,#e6e6e6)}
.td-switch{position:relative;flex:none;width:34px;height:20px;padding:0;border-radius:10px;cursor:pointer;border:1px solid var(--dsh-border,rgba(127,127,127,.32));background:rgba(127,127,127,.18);transition:background .15s ease,border-color .15s ease}
.td-switch__knob{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsh-text,currentColor);opacity:.72;transition:transform .15s ease,opacity .15s ease}
.td-switch[data-on='true']{background:var(--dsh-accent,#4a8cff);border-color:var(--dsh-accent,#4a8cff)}
.td-switch[data-on='true'] .td-switch__knob{transform:translateX(14px);background:#fff;opacity:1}
.td-switch:disabled{opacity:.4;cursor:not-allowed}
.td-switch:not(:disabled):hover{background:rgba(127,127,127,.3)}
.td-switch[data-on='true']:not(:disabled):hover{background:var(--dsh-accent,#4a8cff)}
.td-switch:focus-visible{outline:2px solid var(--dsh-accent,#4a8cff);outline-offset:2px}
.td-form__error{margin:6px 0 0;padding:7px 9px;border-radius:6px;font-size:11px;line-height:1.4;background:rgba(200,60,60,.14);border:1px solid rgba(200,60,60,.32)}
`

    // -------------------------------------------------------------------- the chip

    /**
     * The composer chip.
     *
     * Left click flips *this conversation's* switch and nothing else; right click
     * opens the panel. The chip is never `disabled`: a click while the
     * configuration is unknown re-reads it, and an unreadable configuration says
     * why in the tooltip — a control hidden behind a tooltip that cannot show is
     * the failure this avoids.
     */
    function DispatchChip (props) {
      const { t, remote } = props
      const [, bump] = react.useState(0)
      react.useEffect(() => subscribe(() => bump((count) => count + 1)), [])

      const chat = typeof props.sessionId === 'string' && props.sessionId !== ''
        ? props.sessionId
        : typeof props.chatId === 'string' && props.chatId !== ''
          ? props.chatId
          : undefined
      react.useEffect(() => {
        void refresh(remote, chat)
      }, [chat])

      const ready = store.phase === 'ready'
      const shared = store.value
      const on = ready && dispatchOnOf(store.sessions, chat, shared.defaultDispatchOn)
      const masterOff = ready && shared.enabled === false
      const absent = store.phase === 'absent'
      const status = masterOff
        ? t('chip.disabled')
        : absent
          ? t('chip.absent')
          : store.phase === 'error'
            ? `${t('chip.error')}: ${store.error}`
            : store.busy
              ? t('chip.busy')
              : ''
      const title = status !== '' ? status : t(on ? 'chip.on' : 'chip.off')

      const toggle = async () => {
        if (!ready) {
          await refresh(remote, chat)
          return
        }
        await write(remote, {}, { entry: { dispatchOn: !on } })
      }

      return react.createElement(
        'span',
        { className: 'td-chip' },
        react.createElement(
          'button',
          {
            type: 'button',
            className: 'td-chip__button',
            'data-on': on ? 'true' : 'false',
            'data-disabled': masterOff ? 'true' : 'false',
            role: 'switch',
            'aria-checked': on,
            'aria-label': t(on ? 'chip.on' : 'chip.off'),
            title,
            onContextMenu: (event) => {
              if (event && typeof event.preventDefault === 'function') event.preventDefault()
              if (masterOff) return
              store.panelOpen = !store.panelOpen
              store.routeFor = undefined
              emit()
            },
            onClick: () => {
              if (masterOff) return
              void toggle()
            },
          },
          react.createElement(DispatchIcon, { size: 16, state: masterOff ? 'disabled' : on ? 'on' : 'off' }),
        ),
        ...(store.panelOpen && !masterOff ? [panelNode(t, remote, chat)] : []),
      )
    }

    function openSectionThroughStoreSeat (get, sectionId) {
      let slots
      try {
        slots = get('slots')
      } catch {
        return false
      }
      if (slots === undefined || typeof slots.entries !== 'function') return false
      let seat
      try {
        seat = slots.entries('sidebar.settings')[0]?.store
      } catch {
        return false
      }
      if (seat === null || typeof seat !== 'object' || typeof seat.create !== 'function') return false
      try {
        const instance = seat.create()
        const openSection = instance?.actions?.openSection
        if (typeof openSection === 'function') {
          openSection(sectionId)
          return true
        }
        const open = instance?.actions?.open
        if (typeof open === 'function') {
          open()
          return true
        }
      } catch {
        return false
      }
      return false
    }

    /**
     * The right-click panel: the handful of preferences worth reaching without
     * opening settings, plus a way into the full form.
     *
     * Two of the rows are one-of-N choices, not checkboxes. Two mutually exclusive
     * checkboxes cannot express a third state, and the old build tried to patch
     * that with a "both are on, this one wins" warning — a form that has to explain
     * itself that way is the wrong shape. Radios say what is true: exactly one of
     * these is in force.
     */
    function panelNode (t, remote, chat) {
      const ready = store.phase === 'ready'
      const value = store.value
      const canWrite = ready && !store.busy
      // The panel edits this conversation; the settings page holds what the next
      // conversation starts from. Every row reads the per-conversation entry
      // first and falls back to the shared default, so a value set here never
      // leaks into a conversation you have not opened yet.
      const own = ownChoice(store.sessions, chat) ?? {}
      const policy = own.reusePolicy === 'reuse' || own.reusePolicy === 'new' ? own.reusePolicy : reusePolicyOf(value)
      // 团队上限：本对话自己选过就用它，否则用设置页的默认值。0 是「不限」，
      // 是个合法值，所以不能用 `|| ` 兜底——那会把 0 当成没设置。
      const capRaw = typeof own.teamCap === 'number' ? own.teamCap : value.teamCap
      const capNum = Math.trunc(Number(capRaw))
      const capNow = Number.isFinite(capNum) && capNum >= 0 ? capNum : 12
      const stance = dispatchModeOf(store.sessions, chat, value.dispatchMode)
      const purge = typeof own.autoPurgeCompleted === 'boolean' ? own.autoPurgeCompleted : value.autoPurgeCompleted === true
      const goal = typeof own.subagentGoalMode === 'boolean' ? own.subagentGoalMode : value.subagentGoalMode === true
      const subject = typeof own.meaningfulSubject === 'boolean' ? own.meaningfulSubject : value.meaningfulSubject !== false
      const resume = typeof own.resumeInterrupted === 'boolean' ? own.resumeInterrupted : value.resumeInterrupted !== false
      // 默认开：这条是用户点名要的硬拦，只有明确关掉才不拦。
      const deliver = typeof own.deliverGate === 'boolean' ? own.deliverGate : value.deliverGate !== false
      // 默认开：没写过的会话跟着主对话走，只有明确关掉才用固定模型。
      const followModel = typeof own.followMainModel === 'boolean' ? own.followMainModel : value.followMainModel !== false
      // 默认关：多一次 team_task_get 有人就是不想要，所以打开才是例外。
      const preflight = typeof own.preflightCheck === 'boolean' ? own.preflightCheck : value.preflightCheck === true

      const mark = (on) => react.createElement(
        'span',
        { className: 'td-panel__mark td-panel__mark--checkbox', 'data-on': on ? 'true' : 'false' },
        on ? react.createElement('span', null, '✓') : null,
      )

      // A row is a switch: one question with two states, both of them true at
      // different times. The one-of-N questions above are dropdowns instead,
      // because a checkbox cannot say "exactly one" and needs a tie-break rule.
      const item = (key, labelKey, descKey, on, act, live) => react.createElement(
        'button',
        {
          key,
          type: 'button',
          role: 'menuitemcheckbox',
          className: 'td-panel__row',
          disabled: !live,
          title: t(descKey),
          'aria-checked': on,
          onClick: act,
        },
        react.createElement('span', { className: 'td-panel__label' },
          react.createElement('span', null, t(labelKey)),
          react.createElement('span', { className: 'td-panel__sub' }, t(descKey)),
        ),
        mark(on),
      )

      // One dropdown per one-of-N question, and no checkboxes for them. The panel
      // used to draw these as two radio rows; a dropdown costs one line instead of
      // three, and the answer is legible without reading both labels to work out
      // which one is ticked. A select also cannot express "both", which is the
      // property we actually want.
      const picker = (key, labelKey, descKey, current, options, apply, live) => react.createElement(
        'label',
        { key, className: 'td-panel__pick' },
        react.createElement('span', { className: 'td-panel__pickhead' },
          react.createElement('span', { className: 'td-panel__picklabel' }, t(labelKey)),
          react.createElement('span', { className: 'td-panel__sub' }, t(descKey)),
        ),
        react.createElement(
          'select',
          {
            className: 'td-panel__select',
            value: current,
            disabled: !live,
            'aria-label': t(labelKey),
            onChange: (event) => apply(event.target.value),
          },
          ...options.map((option) => react.createElement(
            'option',
            { key: option.value, value: option.value },
            t(option.labelKey),
          )),
        ),
      )

      // One write path for the whole panel: an entry in the sessions column,
      // never the shared row. The settings page is the only thing that writes
      // defaults, which is what makes "this conversation only" true.
      const setOwn = (entry) => { void write(remote, {}, { entry }) }

      return react.createElement(
        'div',
        { className: 'td-panel', role: 'menu', 'aria-label': t('panel.title') },
        // 团队数量上限。用户点名要「在右键图标的快速设置里可以选择」，所以它
        // 必须在这一层能改；写进 sessions 的 per-session 记录，宿主侧的
        // configOverridesFor 把 teamCap 送进 resolveConfig，下一次派发就按新值算。
        picker('teamCap', 'panel.teamCap', 'panel.teamCapDesc', capNow, [
          { value: 6, labelKey: 'panel.cap.6' },
          { value: 12, labelKey: 'panel.cap.12' },
          { value: 24, labelKey: 'panel.cap.24' },
          { value: 0, labelKey: 'panel.cap.0' },
        ], (next) => setOwn({ teamCap: Number(next) }), canWrite),
        picker('policy', 'panel.reusePolicy', 'panel.reusePolicyDesc', policy, [
          { value: 'reuse', labelKey: 'panel.policy.reuse' },
          { value: 'new', labelKey: 'panel.policy.new' },
        ], (next) => setOwn({ reusePolicy: next }), canWrite),
        // Per-conversation, not saved into the shared column: the settings page
        // holds the value new conversations inherit, and this one overrides it for
        // the conversation you are in — which is the only place the distinction is
        // visible, so it belongs here and not only in the full form.
        picker('stance', 'panel.dispatchMode', 'panel.dispatchModeDesc', stance, [
          { value: 'A', labelKey: 'panel.modeA' },
          { value: 'B', labelKey: 'panel.modeB' },
        ], (next) => setOwn({ dispatchMode: next }), canWrite),
        item('preflight', 'panel.preflight', 'panel.preflightDesc', preflight, () => setOwn({ preflightCheck: !preflight }), canWrite),
        item('purge', 'panel.purge', 'panel.purgeDesc', purge, () => setOwn({ autoPurgeCompleted: !purge }), canWrite),
        item('resume', 'panel.resume', 'panel.resumeDesc', resume, () => setOwn({ resumeInterrupted: !resume }), canWrite),
        item('deliver', 'panel.deliver', 'panel.deliverDesc', deliver, () => setOwn({ deliverGate: !deliver }), canWrite),
        item('followModel', 'panel.followModel', 'panel.followModelDesc', followModel, () => setOwn({ followMainModel: !followModel }), canWrite),
        item('goal', 'panel.goal', 'panel.goalDesc', goal, () => setOwn({ subagentGoalMode: !goal }), canWrite),
        item('subject', 'panel.subject', 'panel.subjectDesc', subject, () => setOwn({ meaningfulSubject: !subject }), canWrite),
        ...(store.writeError !== ''
          ? [react.createElement('div', { key: 'err', className: 'td-panel__error' }, `${t('panel.saveFailed')}: ${store.writeError}`)]
          : []),
        react.createElement(
          'div',
          { className: 'td-panel__footer' },
          react.createElement(
            'button',
            {
              type: 'button',
              role: 'menuitem',
              className: 'td-panel__row td-panel__row--footer',
              onClick: () => {
                store.panelOpen = false
                emit()
                openSectionThroughStoreSeat((name) => (name === 'slots' ? slotsRef : undefined), ENTRY_IDS[0])
              },
            },
            t('panel.detail'),
          ),
        ),
      )
    }

    // ------------------------------------------------------------------ the tab

    /**
     * One row per subagent: nine fixed columns, no wrapping, and an em dash for
     * anything the projections cannot supply.
     *
     * `model` sits right after the subject because the question this view answers
     * is "what is each agent burning, and on which model" — the spend column is
     * half an answer without it.
     */
    /**
     * One block heading. The note is the count, because the first thing anyone
     * asked this surface was "how many subagents are there" and a table of rows
     * makes you count them by eye.
     */
    function Section (props) {
      const { t, nameKey, note, action } = props
      return react.createElement(
        'div',
        { className: 'td-sec' },
        react.createElement('span', { className: 'td-sec__name' }, t(nameKey)),
        note === '' ? null : react.createElement('span', { className: 'td-sec__note' }, note),
        // A control that changes what this block lists belongs on this block's
        // heading. In the bar it sat above the subagent table, so "show completed
        // tasks" read as if it filtered the agents.
        action === undefined || action === null ? null : action,
      )
    }

    /**
     * 每个代理在做什么。读的是 team_roster 写的那份台账（同一个文件、同一个
     * scope 字段），所以表和系统提示里注入的方向不会各说一套。
     *
     * 一个名字会有多行历史（append-only），这里只取最后一行：要回答的是
     * 「它现在干什么」，不是流水账。台账为空时整块不出现，不留一个空标题。
     */
    function directionsBlock (t, agents) {
      // 这一块列的是「每个子代理负责哪片范围」——花名册的职责范围那一列，
      // 不是这次派发让它干什么（那是上面那张表的「在做什么」，两回事）。
      //
      // 名单按对话取：本会话的子代理目录（目录天生只含这个对话的）+ 本会话
      // 台账里记过方向的名字。花名册是全机共用的一份文件，直接倒出来会把别的
      // 对话的 t1、别的项目的活一起堆上（req-19/20/23）。没登记过方向的不出现：
      // 派发前一定写过方向，没有方向说明这行不归这条链路。
      const running = new Set()
      const agentByName = new Map()
      for (const agent of Array.isArray(agents) ? agents : []) {
        if (typeof agent?.name !== 'string' || agent.name === '') continue
        agentByName.set(agent.name, agent)
        if (agent.running === true) running.add(agent.name)
      }
      // 一个名字可能有多行：最后一行才是当前方向。
      const latest = new Map()
      if (store.roster instanceof Map) {
        for (const [name, history] of store.roster) {
          if (!Array.isArray(history) || history.length === 0) continue
          const row = history[history.length - 1]
          const scope = typeof row?.scope === 'string' ? row.scope.trim() : ''
          if (scope !== '') latest.set(name, scope)
        }
      }
      const assigned = store.directions !== null && typeof store.directions === 'object' ? store.directions : {}
      // 主对话只留 teamCap 个方向：在跑的排前面，其余按派发时间从新到旧。
      // 一个对话干了几十轮、派过几十个代理，不代表现在手上还带着几十个。
      const capRaw = Number(store.value?.teamCap)
      const cap = Number.isFinite(capRaw) && capRaw >= 0 ? Math.floor(capRaw) : 12
      const names = new Set(
        [...agentByName.values()]
          .sort((a, b) => (Number(b.running === true) - Number(a.running === true))
            || ((Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)))
          .map((agent) => agent.name),
      )
      for (const name of Object.keys(assigned)) names.add(name)
      const rows = []
      for (const name of names) {
        if (cap > 0 && rows.length >= cap) break
        // 优先用本会话台账里那一条（完全准确）；老代理没有台账行，就按它
        // 的创建时间从花名册里挑「这之后写的」行——同名 t1 在别的对话里
        // 写过方向也不会被算进来（req-23）。
        const created = agentByName.get(name)?.createdAt
        const scope = String(assigned[name] ?? rosterRecord(name, created)?.scope ?? '').trim()
        if (scope === '') continue
        const live = running.has(name)
        rows.push(react.createElement(
          'div',
          {
            key: `dir-${name}`,
            className: live ? 'td-panel__row' : 'td-panel__row td-dirs__idle',
            title: scope,
          },
          react.createElement(
            'div',
            { className: 'td-panel__label' },
            react.createElement('span', null, name),
            react.createElement('span', { className: 'td-panel__sub' }, scope),
          ),
        ))
      }
      if (rows.length === 0) return []
      return [
        react.createElement(Section, {
          key: 'dir-sec',
          t,
          nameKey: 'panel.directions',
          note: String(rows.length),
        }),
        react.createElement('div', { key: 'dir-rows', className: 'td-dirs' }, ...rows),
      ]
    }

    function SubagentRows (props) {
      const { t, rows, width, onPick } = props
      const visible = visibleColumns(width)
      const template = gridTemplate(width)
      if (rows.length === 0) {
        return react.createElement('div', { className: 'td-empty' }, t('tab.empty'))
      }
      const header = react.createElement(
        'div',
        { className: 'td-row td-row__head', style: { gridTemplateColumns: template } },
        ...visible.map((column) => react.createElement('div', {
          key: column,
          className: `td-cell${column === 'spend' || column === 'duration' || column === 'cache' || column === 'turns' || column === 'steps' ? ' td-cell--num' : ''}`,
        }, t(`col.${column}`))),
      )
      const body = rows.map((row, index) => react.createElement(
        'div',
        {
          key: row.id,
          className: 'td-row',
          // Finished rows stay in place, dimmed. Removing them would make the
          // table jump under the pointer every time a child settles, and hiding
          // the fact that it finished entirely leaves no way to notice a stall.
          'data-done': row.running === true ? 'false' : 'true',
          style: { gridTemplateColumns: template },
          onClick: () => onPick(row),
        },
        ...visible.map((column) => react.createElement('div', {
          key: column,
          className: `td-cell${column === 'agent' ? ' td-cell--agent' : ''}${column === 'state' ? ' td-cell--state' : ''}${column === 'doing' ? ' td-cell--doing' : ''}${column === 'model' ? ' td-cell--model' : ''}${column === 'spend' || column === 'duration' || column === 'cache' || column === 'turns' || column === 'steps' ? ' td-cell--num' : ''}`,
          title: column === 'state' ? t(row.cells[column]) : row.cells[column],
        }, column === 'index' ? String(index + 1) : column === 'state' ? t(row.cells[column]) : row.cells[column])),
      ))
      return react.createElement('div', null, header, ...body)
    }


    /**
     * The task board as rows. Four columns, fixed order, no responsive dropping:
     * every one of them answers a question the board exists to answer, and the
     * narrowest useful width still fits them.
     */
    function TaskRows (props) {
      const { t, tasks, width } = props
      if (tasks.length === 0) {
        return react.createElement('div', { className: 'td-empty' }, t('view.tasksEmpty'))
      }
      const w = Number.isFinite(width) && width > 0 ? width : 720
      const showOwner = w >= 520
      const showBlocked = w >= 700
      const columns = ['id', 'subject', 'status']
      if (showOwner) columns.push('owner')
      if (showBlocked) columns.push('blocked')
      const fractions = { id: 12, subject: 48, status: 14, owner: 14, blocked: 12 }
      const floors = { id: 62, subject: 96, status: 58, owner: 60, blocked: 62 }
      const gap = 12
      const padding = CHROME_X
      const content = Math.max(0, w - padding - gap * Math.max(0, columns.length - 1))
      const minTotal = columns.reduce((sum, key) => sum + floors[key], 0)
      const fracTotal = columns.reduce((sum, key) => sum + fractions[key], 0)
      const widths = columns.map((key) => (content <= minTotal
        ? Math.max(0, Math.round((fractions[key] / fracTotal) * content))
        : floors[key] + Math.round((fractions[key] / fracTotal) * (content - minTotal))))
      // 逐列取整会攒出 1px 残差，窄档正好顶出横向滚动条，让最后一列吃掉它
      const used = widths.reduce((sum, px) => sum + px, 0)
      widths[widths.length - 1] = Math.max(0, widths[widths.length - 1] + (content - used))
      const template = widths.map((px) => `${px}px`).join(' ')
      const header = react.createElement(
        'div',
        { className: 'td-task', style: { gridTemplateColumns: template } },
        ...columns.map((key) => react.createElement('div', {
          key,
          className: 'td-task__cell td-task__status',
          style: { opacity: '.62' },
        }, t(`task.col.${key}`))),
      )
      const body = tasks.map((task) => react.createElement(
        'div',
        {
          key: task.id,
          className: 'td-task',
          'data-status': task.status,
          style: { gridTemplateColumns: template },
        },
        ...columns.map((key) => {
          if (key === 'id') {
            return react.createElement('div', { key, className: 'td-task__cell td-task__status', title: task.id }, task.id)
          }
          if (key === 'subject') {
            return react.createElement('div', { key, className: 'td-task__cell td-task__subject', title: task.subject }, task.subject)
          }
          if (key === 'status') {
            return react.createElement('div', {
              key,
              className: 'td-task__cell td-task__status',
              'data-open': task.status === 'completed' ? 'false' : 'true',
            }, t(`task.status.${task.status}`))
          }
          if (key === 'owner') {
            return react.createElement('div', { key, className: 'td-task__cell td-task__owner' }, task.owner === '' ? '—' : task.owner)
          }
          return react.createElement('div', {
            key,
            className: 'td-task__cell td-task__status',
            title: task.blocked.join(', '),
          }, task.blocked.length === 0 ? '—' : task.blocked.join(', '))
        }),
      ))
      return react.createElement('div', null, header, ...body)
    }

    /**
     * 用户要求清单的行。跟任务板同一个形状，但只有两列：状态、内容。
     */
    function RequirementRows (props) {
      // plain=true 是约束与方向那一段：它们没有状态，只有「还成立」和「该删了」。
      // 给它们留着状态列，面板上就会有一列永远写着「待办」，看着像活没干完。
      // emptyKey 让每一段说自己的空话：用户清单空了是「还没记」，
      // 主代理那份空了是「我自己还没梳理出什么」。同一句文案套两段，
      // 读的人会以为两段是同一张表被拆开的。
      const { t, items, width, plain, emptyKey, onMove } = props
      if (items.length === 0) {
        return react.createElement('div', { className: 'td-empty' }, t(emptyKey === undefined ? 'view.requirementsEmpty' : emptyKey))
      }
      const w = Number.isFinite(width) && width > 0 ? width : 720
      const statusPx = Math.min(96, Math.max(64, Math.round(w * 0.14)))
      // 顺序就是优先级（req-182），所以干活的两段每行末尾挂两个箭头。
      // 「其他说明」那一段不给：约束和方向的先后不影响做事的次序，
      // 给它们加箭头只会让第三段看着像待办。
      const canMove = plain !== true && typeof onMove === 'function'
      // 第三段（其他说明）只有一个满宽的文本列：身份已经由分组标题给过了，
      // 每行再印一遍「约束」「方向」就是同一列词从头印到尾，纯占地方（req-185）。
      const template = plain === true ? '1fr' : (canMove ? `${statusPx}px 1fr 40px` : `${statusPx}px 1fr`)
      // 第三段没有表头就别画表头。之前是画一个空的 .td-task 再塞 null 进去，
      // 表头那一格是没了，可它自己还占着一行的身高（min-height:34px），
      // 读者看到的是一条说不清来历的空白带——删了列却没删这一行（req-188）。
      const header = plain === true
        ? null
        : react.createElement(
          'div',
          { className: 'td-task', style: { gridTemplateColumns: template } },
          react.createElement('div', { className: 'td-task__cell td-task__status', style: { opacity: '.62' } }, t('req.col.status')),
          canMove ? react.createElement('div', { className: 'td-task__cell', style: { opacity: '.62' } }, t('req.col.order')) : null,
        )
      const body = items.map((item, index) => {
        const kind = item.kind === 'direction' || item.kind === 'note' || item.kind === 'constraint' ? item.kind : 'need'
        // 隔壁那一条按「看得见的邻居」算，不是按 items 里的下标。用户清单
        // 只画 need，中间夹着的约束/方向在屏幕上不存在；后端要是按全量数组
        // 的相邻位置换，用户点了箭头屏幕上一点变化都没有（req-193）。
        const step = (direction, labelKey, neighbor, disabled) => react.createElement('button', {
          key: direction,
          type: 'button',
          className: 'td-move',
          title: t(labelKey),
          disabled,
          onClick: disabled ? undefined : () => onMove(item.id, direction, neighbor === undefined ? undefined : neighbor.id),
        }, direction === 'up' ? '↑' : '↓')
        return react.createElement(
          'div',
          {
            key: item.id,
            className: 'td-task',
            'data-status': item.status,
            'data-kind': kind,
            title: plain === true ? t(`req.kind.${kind}`) : undefined,
            style: { gridTemplateColumns: template },
          },
          plain === true
            ? null
            : react.createElement('div', {
              className: 'td-task__cell td-task__status',
              'data-open': item.status === 'done' ? 'false' : 'true',
              'data-status': item.status,
            }, t(`req.status.${item.status}`)),
          react.createElement('div', {
            className: 'td-task__cell td-task__subject td-task__subject--wrap',
            title: `${item.id} ${item.text}`,
          }, item.text),
          canMove
            ? react.createElement(
              'div',
              { className: 'td-task__cell td-move__box' },
              // 首行不能再上、末行不能再下：按了没反应比按钮灰着更让人以为坏了。
              step('up', 'req.moveUp', items[index - 1], index === 0),
              step('down', 'req.moveDown', items[index + 1], index === items.length - 1),
            )
            : null,
        )
      })
      return react.createElement('div', null, header, ...body)
    }

    /**
     * The per-row route editor: applies to this agent only, stored in `sessions`.
     *
     * Both controls are dropdowns fed by the host's model catalog. A free-text box
     * here would let a user type a model the host cannot route, and the failure
     * would show up much later as a subagent that quietly fell back to the default.
     */
    function routeEditor (t, remote, sessionId, row) {
      const own = ownChoice(store.sessions, sessionId)
      const route = own && own.agents && own.agents[row.name] ? own.agents[row.name] : {}
      const set = (key, text) => {
        const agents = { ...(own && own.agents ? own.agents : {}) }
        const current = { ...(agents[row.name] ?? {}) }
        if (text === '') delete current[key]
        else current[key] = text
        if (Object.keys(current).length === 0) delete agents[row.name]
        else agents[row.name] = current
        void write(remote, {}, {
          entry: { agents: Object.keys(agents).length === 0 ? undefined : agents },
        })
      }
      const options = modelChoices(store.catalog)
      const storedModel = typeof route.model === 'string' ? route.model : 'same'
      const efforts = effortChoices(store.catalog, storedModel)
      const storedEffort = typeof route.reasoning === 'string' ? route.reasoning : 'same'
      return react.createElement(
        'div',
        { className: 'td-route' },
        react.createElement('div', { className: 'td-route__hint' }, `${row.name} · ${t('tab.routeHint')}`),
        react.createElement(
          'div',
          { className: 'td-route__row' },
          react.createElement('label', { htmlFor: `td-model-${row.name}` }, t('field.subagentModel')),
          react.createElement(
            'select',
            {
              id: `td-model-${row.name}`,
              value: storedModel,
              onChange: (event) => {
                const next = event.target.value
                set('model', next === 'same' ? '' : next)
                if (next === 'same') set('reasoning', '')
              },
            },
            react.createElement('option', { value: 'same' }, t('panel.follow')),
            ...options.map((choice) => react.createElement('option', { key: choice.value, value: choice.value }, choice.label)),
          ),
        ),
        react.createElement(
          'div',
          { className: 'td-route__row' },
          react.createElement('label', { htmlFor: `td-effort-${row.name}` }, t('field.subagentReasoning')),
          react.createElement(
            'select',
            {
              id: `td-effort-${row.name}`,
              value: storedEffort,
              disabled: efforts.length === 0,
              onChange: (event) => {
                const next = event.target.value
                set('reasoning', next === 'same' ? '' : next)
              },
            },
            react.createElement('option', { value: 'same' }, t('panel.follow')),
            ...efforts.map((effort) => react.createElement('option', { key: effort.id, value: effort.id }, effort.name ?? effort.id)),
          ),
        ),
      )
    }

    /**
     * Build the rows from the session projections.
     *
     * A missing projection is `—`, not `0`: the two mean different things and only
     * one of them is honest. `external` children are skipped, the same way the
     * host's own subagent list skips them.
     */
    let projectionSource
    /** Test seam: let the fixture harness supply projections without a live host. */
    function setProjectionSource (source) {
      projectionSource = typeof source === 'function' ? source : undefined
    }

    /**
     * Per-session entry in the host's own session list.
     *
     * Separate from `projectionSource` on purpose: that one returns a session's
     * PROJECTIONS (what a row should display, written when something happens),
     * this one answers a live question (is anything executing in that session
     * right now). They age differently, and only this one is authoritative about
     * a run that has ended — which is the bug in req-189.
     */
    let runningSource
    /** Test seam, same idea, for the per-session list entry. */
    function setRunningSource (source) {
      runningSource = typeof source === 'function' ? source : undefined
    }
    /** One session's list entry, or undefined when the list does not know it. */
    function runningOf (sessionId) {
      if (runningSource === undefined) return undefined
      try {
        const entry = runningSource(sessionId)
        return entry === null || typeof entry !== 'object' ? undefined : entry
      } catch {
        return undefined
      }
    }
    /**
     * Whether the host's session list knows this session at all.
     *
     * Undefined — not false — when there is no list to ask. A missing answer must
     * never evict rows: a host without the list would lose its whole table, and a
     * row evicted by mistake is invisible with no way to tell why.
     */
    function projectSourceHas (sessionId) {
      if (runningSource === undefined) return undefined
      return runningOf(sessionId) !== undefined
    }
    /**
     * The host's answer for "is this session running", or undefined when it does
     * not publish one. Undefined is not false: a host without the flag has to
     * fall back to the timing projection, and collapsing the two would either
     * hide every running agent or keep every dead one alive.
     */
    function sessionRunning (sessionId) {
      const entry = runningOf(sessionId)
      return entry !== undefined && typeof entry.running === 'boolean' ? entry.running : undefined
    }

    /**
     * What one agent is doing now, from its roster history.
     *
     * The roster is ONE file shared by every conversation and every project, and
     * agent names are bare serials (`t1`, `t2`) that get reused, so the same name
     * appears many times over. Looking a name up directly handed this session's
     * `t1` the last thing some other project's `t1` did — the table showed jobs
     * from other conversations.
     *
     * The catalog carries `createdAt`, so the only rows that can belong to this
     * agent are the ones written after it was created. Among those the newest
     * wins. A row whose clock could not be read is dropped rather than guessed
     * at: falling back to the frozen label is wrong but harmless, showing another
     * conversation's work is neither.
     */
    function rosterRecord (name, createdAt) {      if (store.roster === undefined) return undefined
      const history = store.roster.get(name)
      if (!Array.isArray(history) || history.length === 0) return undefined
      const since = typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : undefined
      let best
      for (const record of history) {
        if (record === null || typeof record !== 'object') continue
        const usedMs = typeof record.usedMs === 'number' ? record.usedMs : undefined
        if (usedMs === undefined) continue
        if (since !== undefined && usedMs < since) continue
        // 方向是派发当时登记的，所以只认创建之后不长的一段窗口。没有上界的话，
        // 另一个对话里同名的 t1 今天写的那行会挂到本会话的 t1 头上（req-23）。
        if (since !== undefined && usedMs - since > ROSTER_LINK_MS) continue
        // 取「创建之后最近的那一行」而不是最新的一行：同名 t1 在别的对话里
        // 后来也写过方向，最新一行往往是别人的；真正属于这个代理的是紧跟着
        // 它创建时间登记的那条。
        if (best === undefined || usedMs < best.usedMs) best = { record, usedMs }
      }
      return best === undefined ? undefined : best.record
    }

    function rosterDoing (name, createdAt) {
      const record = rosterRecord(name, createdAt)
      const doing = record === undefined ? undefined : record.doing
      return typeof doing === 'string' && doing.trim() !== '' ? doing.trim() : undefined
    }

    /**
     * The task board, read from the Lead session's `agentTeam` projection.
     *
     * `deleted` rows are dropped here rather than in the view: the host keeps them
     * in the projection for a while after the delete, and a struck-through row
     * that is already gone from the board is a ghost. `showDone === false` keeps
     * only what is still open.
     */
    function readTasks (sessionId, showDone = true) {
      if (typeof sessionId !== 'string' || sessionId === '' || projectionSource === undefined) return []
      let values
      try {
        values = projectionSource(sessionId)
      } catch {
        return []
      }
      if (values === null || typeof values !== 'object') return []
      const team = values.agentTeam
      if (team === null || typeof team !== 'object' || !Array.isArray(team.tasks)) return []
      const out = []
      for (const task of team.tasks) {
        if (task === null || typeof task !== 'object') continue
        if (typeof task.id !== 'string' || task.id === '') continue
        const status = typeof task.status === 'string' ? task.status : 'pending'
        if (status === 'deleted') continue
        if (status === 'completed' && showDone === false) continue
        const blocked = Array.isArray(task.blockedBy)
          ? task.blockedBy.filter((entry) => typeof entry === 'string' && entry !== '')
          : []
        out.push({
          id: task.id,
          subject: typeof task.subject === 'string' && task.subject !== '' ? task.subject : task.id,
          status,
          owner: typeof task.ownerName === 'string' ? task.ownerName : '',
          blocked,
          ready: task.ready === true,
        })
      }
      return out
    }

    // `showDone` is deliberately not a parameter: this table lists every
    // subagent the session ever spawned, running or settled. The task board
    // below is the only surface `showCompletedInPanel` filters — a settled
    // agent is still a row here, because "who worked on this" and "what work
    // is left" are two different questions and only one of them is a task.
    function readRows (sessionId, now) {
      if (typeof sessionId !== 'string' || sessionId === '' || projectionSource === undefined) return []
      let values
      try {
        values = projectionSource(sessionId)
      } catch {
        return []
      }
      if (values === null || typeof values !== 'object') return []
      const catalog = Array.isArray(values.subagentCatalog) ? values.subagentCatalog : []
      const rows = []
      for (const child of catalog) {
        if (child === null || typeof child !== 'object') continue
        if (child.mode === 'external') continue
        const id = typeof child.id === 'string' ? child.id : ''
        if (id === '') continue
        // A catalog row can outlive the session it points at: the list keeps the
        // entry, the child's own session is gone (evicted, or never restored
        // after a restart). Drawing it means showing an agent that cannot be
        // running, in a conversation that no longer owns it — exactly the
        // "别的对话的行" the user reported (req-189). Drop rows the list does not
        // know about, but only when the list can answer at all.
        if (runningSource !== undefined && projectSourceHas(id) === false) continue
        let childValues
        try {
          childValues = projectionSource(id)
        } catch {
          childValues = undefined
        }
        const usage = childValues && childValues.tokenUsage ? childValues.tokenUsage : undefined
        const stats = childValues && childValues.sessionStats ? childValues.sessionStats : undefined
        const timing = childValues && childValues.subagentTiming ? childValues.subagentTiming : undefined
        const timeline = childValues && childValues.contextTimeline ? childValues.contextTimeline : undefined
        const name = typeof child.name === 'string' && child.name !== ''
          ? child.name
          : typeof child.label === 'string' && child.label !== ''
            ? child.label
            : id.slice(0, 8)
        const task = typeof child.label === 'string' && child.label !== '' ? child.label : name
        // Whether it is still working.
        //
        // `subagentTiming.active !== undefined` alone is not enough, and the
        // reason is the bug the user kept hitting (req-189): `active` is a
        // snapshot written by the host, and after a crash or a restart the last
        // written value is still sitting there. Reading it alone made a
        // long-dead agent render as 运行中 forever — in whichever conversation
        // happened to have that catalog row.
        //
        // The host's own list keeps a per-session `running` flag, and that is
        // the one its own subagent views trust (dsh-better-sidebar reads
        // `byId[id]?.running`). It is `false` the moment the run ends, so it is
        // authoritative when present. `subagentTiming` stays as the fallback for
        // a host that does not publish the flag.
        const flagged = sessionRunning(id)
        const running = flagged === undefined
          ? Boolean(timing !== undefined && typeof timing === 'object' && timing.active !== undefined)
          : flagged === true
        // What it is doing right now. A roster row records what this agent did
        // *last time*, and it stays there after the agent reports back — so a
        // settled agent carrying its final entry reads as if that job were still
        // open, which is the task board's job to show, not this table's. Only a
        // running agent gets the roster line; a settled one gets an empty string
        // and textOrDash draws it as an em dash.
        //
        // A reused agent keeps its creation label forever, because the host
        // freezes it and offers no rename. The roster row written when it was last
        // dispatched is the only thing that moves, so it wins when one belongs to
        // this agent — see rosterDoing for why a bare name lookup is not enough.
        const doing = running === true ? (rosterDoing(name, child.createdAt) ?? task) : ''
        // What this agent is actually running on. `next` is the pending selection
        // and falls back to the last used one inside the projection's own view, so
        // reading `next` first is what the host itself does.
        const selection = childValues && childValues.modelSelection
          ? (childValues.modelSelection.next ?? childValues.modelSelection.lastUsed)
          : undefined
        const model = selection && typeof selection.model === 'string' && selection.model !== ''
          ? selection.model
          : undefined
        const cells = rowCells({
          index: rows.length + 1,
          agent: name,
          doing,
          model,
          usage,
          stats,
          timing,
          running,
          now,
          timeline,
        })
        rows.push({ id, name, doing, cells, model, running, state: cells.state })
      }
      return rows
    }

    // ------------------------------------------------------------------ settings

    /** One labelled field row in the settings form. */
    function Field (props) {
      const { t, name, children } = props
      return react.createElement(
        'div',
        { className: 'td-form__field' },
        react.createElement('div', { className: 'td-form__meta' },
          react.createElement('div', { className: 'td-form__label' }, t(`field.${name}`)),
          react.createElement('div', { className: 'td-form__desc' }, t(`field.${name}.desc`)),
        ),
        react.createElement('div', { className: 'td-form__control' }, children),
      )
    }

    /**
     * The same ledger, as a full-width conversation view.
     *
     * The sidebar pane and this tab share `SubagentRows`, so there is one
     * definition of what a row means — two independent tables would drift the
     * first time a column changed. What differs is only the frame: a view owns
     * the whole centre column, so it supplies its own scrollport and a wider
     * default (the centre column is not a 320px sidebar).
     */
    /**
     * The width the ledger actually got, measured rather than assumed.
     *
     * The view used to hard-code 860, so on a wide centre column the table
     * occupied the left half and the rest was empty. Measuring is the only way to
     * know: the column's width depends on the window, the sidebar state, and
     * whether the conversation panel is split. The observer keeps it honest when
     * any of those change. The initial value is the window, not a magic number,
     * so the first paint is already close instead of snapping once.
     */
    function useContainerWidth () {
      const ref = react.useRef(null)
      const [width, setWidth] = react.useState(() => (
        typeof window === 'object' && Number.isFinite(window.innerWidth) ? window.innerWidth : 960
      ))
      const measure = react.useCallback((node) => {
        if (node === null || typeof node !== 'object') return
        const box = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : undefined
        if (box === undefined || !Number.isFinite(box.width) || box.width <= 0) return
        setWidth((previous) => (Math.abs(previous - box.width) < 1 ? previous : box.width))
      }, [])
      react.useEffect(() => {
        const node = ref.current
        if (node === null) return undefined
        measure(node)
        if (typeof ResizeObserver !== 'function') return undefined
        const observer = new ResizeObserver(() => measure(node))
        observer.observe(node)
        return () => observer.disconnect()
      }, [measure])
      return { ref, width }
    }

    function DispatchView (props) {
      const { t, remote } = props
      const [, bump] = react.useState(0)
      react.useEffect(() => subscribe(() => bump((count) => count + 1)), [])
      // 第三段默认收起来。约束和方向永远不该删，条数只涨不跌，
      // 全摊开就是一面墙，把上面两块真活挤到屏幕外（req-184）。
      // 这是纯视图状态：存进配置的话，用户每换一个会话都得重新决定一次。
      const [showAllNotes, setShowAllNotes] = react.useState(false)

      const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : undefined
      const box = useContainerWidth()
      const width = box.width

      // The duration is derived from the projection, but React only repaints when
      // something changes. Without this the clock advanced in fits, whenever the
      // session projection store happened to publish. Only rows with an open
      // interval are worth repainting for, so an idle ledger schedules nothing.
      const live = readRows(sessionId, store.now).some((row) => row.running === true)
      react.useEffect(() => {
        if (!live) return undefined
        const timer = setInterval(() => {
          store.now = Date.now()
          emit()
        }, TICK_MS)
        return () => clearInterval(timer)
      }, [live, sessionId])

      react.useEffect(() => {
        void refresh(remote, sessionId)
      }, [sessionId])

      // 任务板靠投影推送自己会动，需求清单不会——它是插件自己的只读通道。
      // 只挂 sessionId 的话，模型写完清单、用户还停在团队 tab 上，看到的一直是旧数据，
      // 得切走再切回来才更新。所以跟着模型在跑这件事重拉：有子代理在跑就快一点，
      // 闲下来拉一次就够了。tab 一直挂着，这个 effect 不会因为切走而重跑。
      const requirementBusy = readRows(sessionId, store.now).some((row) => row.running === true)
      react.useEffect(() => {
        void readRequirements(sessionId)
        // 自己那份也拉。两本一起刷，不然面板上会一半新一半旧。
        void readRequirements(sessionId, 'notes')
        const timer = setInterval(() => {
          void readRequirements(sessionId)
          void readRequirements(sessionId, 'notes')
        }, requirementBusy ? REQUIREMENTS_BUSY_MS : REQUIREMENTS_IDLE_MS)
        return () => clearInterval(timer)
      }, [sessionId, requirementBusy])

      const showDoneNow = store.value.showCompletedInPanel !== false
      const rows = readRows(sessionId, store.now)
      const tasks = readTasks(sessionId, showDoneNow)
      const ready = store.phase === 'ready'
      const value = store.value
      const showDone = ready && value.showCompletedInPanel !== false
      const showDoneRequirements = ready && value.showCompletedRequirements === true
      // 关掉需求清单就整块不渲染。注入层已经按这个键早退了，面板这边之前没跟，
      // 于是设置页写着「面板里这块也不显示」而实际上一直显示。
      const requirementOn = ready && value.requirementTracking !== false
      const requirementItems = requirementOn && store.requirementsFor === sessionId
        ? (Array.isArray(store.requirements) ? store.requirements : [])
          .filter((item) => showDoneRequirements || item.status !== 'done')
        : []
      // 自己那份跟着同一个开关走：关掉跟踪就两份都不显示，不然面板还在教它记 notes。
      const noteItems = requirementOn && store.notesFor === sessionId
        ? (Array.isArray(store.notes) ? store.notes : [])
          .filter((item) => showDoneRequirements || item.status !== 'done')
        : []
      // 面板分三段（req-149）：用户提的活、主代理自己记的活、约束与方向。
      // 第三段不分来源——用户提的和主代理推的并在一起，因为看的人只关心
      // 「现在还有哪些前提成立」，不关心这句话当初谁说的。
      // 而且它们没有「做完」这一档，混在待办里会让人以为还有活没干。
      const isWork = (item) => item.kind !== 'direction' && item.kind !== 'note' && item.kind !== 'constraint'
      const userWork = requirementItems.filter(isWork)
      const ownWork = noteItems.filter(isWork)
      const background = requirementItems.filter((item) => !isWork(item))
        .concat(noteItems.filter((item) => !isWork(item)))
      // 收起来之后每组还露几条。一条都不露的话，「其他说明」这块在默认视图里
      // 等于不存在，用户根本不知道有约束挂在后面——露出最近的一条，
      // 让这组有存在感又不占屏。
      const COLLAPSED_PER_GROUP = 1
      // 顺序固定：约束最贵（忘了就返工），方向次之，说明最轻。
      // 按数据里出现的先后排的话，同一个面板每次刷新的分组顺序都可能不一样。
      const backgroundGroups = ['constraint', 'direction', 'note']
        .map((kind) => ({ kind, items: background.filter((item) => item.kind === kind) }))
        .filter((group) => group.items.length > 0)
      const showIdle = ready && value.showIdleSubagents === true
      const liveCount = rows.filter((row) => row.running === true).length
      // 开关只筛传进表里的那一份。标题上的「共 N 个 / M 个在跑」读全量，
      // 否则一开一关这个数就跟着变，看着像子代理凭空多出来。
      const shownRows = showIdle ? rows : rows.filter((row) => row.running === true)
      const openTasks = tasks.filter((task) => task.status !== 'completed').length
      const picked = store.routeFor === undefined ? undefined : rows.find((row) => row.id === store.routeFor)
      // Each block's switch sits on that block's heading: it filters what the block
      // lists, and a row cannot tell you by looking, so it belongs next to the table
      // rather than only in the settings page three clicks away.
      const barToggle = (key, labelKey, state) => react.createElement(
        'button',
        {
          type: 'button',
          className: 'td-tab__btn',
          'data-on': state ? 'true' : 'false',
          role: 'switch',
          'aria-checked': state,
          onClick: () => { if (ready) void write(remote, { [key]: !state }) },
        },
        t(labelKey),
      )
      return react.createElement(
        'div',
        { className: 'td-view', ref: box.ref },
        react.createElement(
          'div',
          { className: 'td-view__bar' },
          react.createElement('span', { className: 'td-view__title' }, t('view.title')),
          react.createElement(
            'button',
            {
              type: 'button',
              className: 'td-tab__btn',
              onClick: () => { void refresh(remote, sessionId) },
            },
            t('tab.refresh'),
          ),
        ),
        picked === undefined ? null : routeEditor(t, remote, sessionId, picked),
        react.createElement(
          'div',
          { className: 'td-view__body' },
          react.createElement(Section, {
            t,
            nameKey: 'view.agents',
            note: liveCount === 0
              ? t('view.agentsIdle').replace('{n}', String(rows.length))
              : t('view.agentsCount').replace('{n}', String(rows.length)).replace('{live}', String(liveCount)),
            action: barToggle('showIdleSubagents', 'view.showIdle', showIdle),
          }),
          shownRows.length === 0 && rows.length > 0
            ? react.createElement('div', { className: 'td-empty' }, t('view.agentsRunningEmpty'))
            : react.createElement(SubagentRows, { t, rows: shownRows, width, onPick: (row) => { store.routeFor = row.id; emit() } }),
          ...directionsBlock(t, rows),
          react.createElement(Section, {
            t,
            nameKey: 'view.tasks',
            note: openTasks === tasks.length
              ? t('view.tasksIdle').replace('{n}', String(tasks.length))
              : t('view.tasksCount').replace('{n}', String(tasks.length)).replace('{open}', String(openTasks)),
            action: barToggle('showCompletedInPanel', 'view.showDone', showDone),
          }),
          react.createElement(TaskRows, { t, tasks, width }),
          requirementOn ? react.createElement(Section, {
            t,
            nameKey: 'view.requirements',
            // 标题里的数字只数真需求。混着背景条目数的话，用户看到「3 条待办」
            // 却只找到 1 件该做的事，会以为面板坏了。在办的那几条也是没做完的活，
            // 得算进去，否则认领之后标题上的数字会掉下来，看着像做完了。
            note: t('view.requirementsCount')
              .replace('{n}', String(userWork.length))
              .replace('{open}', String(userWork.filter((item) => item.status !== 'done').length)),
            action: barToggle('showCompletedRequirements', 'view.showDoneRequirements', showDoneRequirements),
          }) : null,
          requirementOn && store.requirementError !== ''
            ? react.createElement('div', { className: 'td-empty' }, `${t('req.error')}${store.requirementError}`)
            : null,
          requirementOn ? react.createElement(RequirementRows, { t, items: userWork, width, onMove: (id, direction, neighbor) => { void moveRequirement(sessionId, 'user', id, direction, neighbor) } }) : null,
          // 自己那份单独一段，标题写明不是用户要求：两份表格长得一样，
          // 不标清楚用户会以为模型把它的方案记成了自己的需求。
          //
          // 这一段在没有条目时也要在。它是「主代理自己记了什么」的唯一可见处；
          // 空了就整段消失，用户看到的是它从没存在过，而不是「它现在一条都没有」。
          // 一个只在有内容时才出现的区域，等于告诉用户这块不该有内容。
          requirementOn ? react.createElement(Section, {
            t,
            nameKey: 'view.notes',
            note: t('view.notesCount').replace('{n}', String(ownWork.length)),
          }) : null,
          requirementOn && store.notesError !== ''
            ? react.createElement('div', { className: 'td-empty' }, `${t('req.notesError')}${store.notesError}`)
            : null,
          requirementOn
            ? react.createElement(RequirementRows, { t, items: ownWork, width, emptyKey: 'view.notesEmpty', onMove: (id, direction, neighbor) => { void moveRequirement(sessionId, 'notes', id, direction, neighbor) } })
            : null,
          // 第三段：不分来源的前提类条目。它们没有状态，只有「还成立」和「该删了」，
          // 所以这一段既不要状态列也不要条数小字——小字里写的「前提，不是活」
          // 用户读了两遍才明白，标题本身说清楚就够了。
          //
          // 按身份分三组（约束 / 方向 / 说明）默认收起：这三类永远不会被「做完」
          // 清掉，条数只涨不跌，全摊开会把上面两块真活顶到屏幕外（req-184）。
          requirementOn && background.length > 0 ? react.createElement(Section, {
            t,
            nameKey: 'view.background',
            action: react.createElement(
              'button',
              {
                type: 'button',
                className: 'td-tab__btn',
                'data-on': showAllNotes ? 'true' : 'false',
                onClick: () => setShowAllNotes(!showAllNotes),
              },
              showAllNotes
                ? t('view.backgroundLess')
                : t('view.backgroundMore').replace('{n}', String(background.length)),
            ),
          }) : null,
          requirementOn && background.length > 0
            ? backgroundGroups.map((group) => react.createElement(
              'div',
              { key: group.kind, className: 'td-group' },
              react.createElement(
                'div',
                { className: 'td-group__head' },
                t(`req.kind.${group.kind}`),
                react.createElement('span', { className: 'td-group__count' }, ` ${group.items.length}`),
              ),
              react.createElement(RequirementRows, {
                t,
                items: showAllNotes ? group.items : group.items.slice(0, COLLAPSED_PER_GROUP),
                width,
                plain: true,
              }),
              !showAllNotes && group.items.length > COLLAPSED_PER_GROUP
                ? react.createElement(
                  'div',
                  { className: 'td-group__more' },
                  t('view.backgroundMoreInGroup').replace('{n}', String(group.items.length - COLLAPSED_PER_GROUP)),
                )
                : null,
            ))
            : null,
        ),
      )
    }

    /**
     * The authoritative form.
     *
     * Sixteen fields in three groups, reading `scope.getSnapshot()` (the settings
     * service's own mirror) and writing through `savePatch`, which is the path the
     * host guarantees: `remote.settings.mutate` + `acceptView`, with a read-back
     * that fails if the value did not land.
     */
    function SettingsSection (props) {
      const { t, scope, savePatch, remote } = props
      const [, bump] = react.useState(0)
      react.useEffect(() => {
        if (scope === undefined || typeof scope.subscribe !== 'function') return undefined
        return scope.subscribe(() => bump((count) => count + 1))
      }, [scope])
      // The settings page can be the first surface opened, before any chip has
      // refreshed the store, so the model dropdown fetches the catalog itself
      // rather than waiting for a neighbour to have done it.
      react.useEffect(() => {
        if (store.catalog !== undefined || remote === undefined) return undefined
        void loadCatalog(remote)
        return subscribe(() => bump((count) => count + 1))
      }, [remote])

      const snapshot = scope !== undefined && typeof scope.getSnapshot === 'function'
        ? scope.getSnapshot()
        : { status: 'loading', value: {}, writable: false }
      const value = snapshot.value !== null && typeof snapshot.value === 'object' ? snapshot.value : {}
      const writable = snapshot.writable === true && snapshot.status === 'ready'
      const mode = value.mode === 'warn' ? 'warn' : 'enforce'
      const policy = reusePolicyOf(value)
      const [error, setError] = react.useState('')

      const save = async (patch) => {
        setError('')
        try {
          await savePatch(patch)
        } catch (failure) {
          setError(describeError(failure))
        }
      }

      // A real switch, not a native checkbox. The host's own checkbox chrome is the
      // browser default (a white square on a dark page), and a settings row where
      // the only affordance is a 15px box is the kind of control people click twice.
      const toggle = (name, current) => react.createElement(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': current === true,
          'aria-label': t(`field.${name}`),
          className: 'td-switch',
          'data-on': current === true ? 'true' : 'false',
          disabled: !writable,
          onClick: () => { void save({ [name]: current !== true }) },
        },
        react.createElement('span', { className: 'td-switch__knob' }),
      )

      const text = (name, current, placeholder, wide) => react.createElement('input', {
        type: 'text',
        defaultValue: typeof current === 'string' ? current : '',
        disabled: !writable,
        placeholder: placeholder ?? '',
        // Three absolute paths in one page; at the default width the tail that
        // actually distinguishes them is the part that gets cut off.
        className: wide === true ? 'td-form__wide' : undefined,
        onBlur: (event) => {
          if (event.target.value !== (typeof current === 'string' ? current : '')) void save({ [name]: event.target.value })
        },
      })

      const number = (name, current, min) => react.createElement('input', {
        type: 'number',
        defaultValue: typeof current === 'number' ? current : 0,
        min,
        disabled: !writable,
        onBlur: (event) => {
          const next = Number(event.target.value)
          if (Number.isFinite(next) && next !== current) void save({ [name]: next })
        },
      })

      const select = (name, current, values, labelPrefix) => react.createElement(
        'select',
        {
          value: typeof current === 'string' ? current : values[0],
          disabled: !writable,
          onChange: (event) => { void save({ [name]: event.target.value }) },
        },
        ...values.map((option) => react.createElement(
          'option',
          { key: option, value: option },
          labelPrefix === undefined ? option : t(`${labelPrefix}.${option}`),
        )),
      )

      // Two or three exclusive answers to one question are radio-like, so they are
      // one dropdown rather than a row of checkboxes: checkboxes let both be ticked
      // and then need a rule to say which one won.
      const choice = (name, current, values, labelPrefix) => select(name, current, values, labelPrefix)

      const catalogOptions = () => modelChoices(store.catalog)

      // A dropdown holding only "follow the main conversation" is ambiguous: it
      // means either the host exposes one model or the registry never arrived.
      // Say which, in the control itself, rather than leaving the reader to guess.
      const catalogNote = () => {
        if (store.catalog !== undefined) return null
        const why = store.catalogError === '' ? t('field.modelLoading') : `${t('field.modelUnavailable')}${store.catalogError}`
        return react.createElement('span', { className: 'td-form__note' }, why)
      }

      const modelSelect = (name, current) => {
        const options = catalogOptions()
        const stored = typeof current === 'string' && current !== '' ? current : 'same'
        return react.createElement(
          'span',
          { className: 'td-form__pair' },
          react.createElement(
            'select',
            {
              value: stored,
              disabled: !writable,
              onChange: (event) => { void save({ [name]: event.target.value }) },
            },
            react.createElement('option', { value: 'same' }, t('panel.follow')),
            ...options.map((option) => react.createElement('option', { key: option.value, value: option.value }, option.label)),
          ),
          options.length === 0 ? catalogNote() : null,
        )
      }

      const effortSelect = (name, current, modelValue) => {
        const efforts = effortChoices(store.catalog, typeof modelValue === 'string' ? modelValue : 'same')
        const stored = typeof current === 'string' && current !== '' ? current : 'same'
        return react.createElement(
          'select',
          {
            value: stored,
            disabled: !writable || efforts.length === 0,
            onChange: (event) => { void save({ [name]: event.target.value }) },
          },
          react.createElement('option', { value: 'same' }, t('panel.follow')),
          ...efforts.map((effort) => react.createElement('option', { key: effort.id, value: effort.id }, effort.name ?? effort.id)),
        )
      }

      const group = (titleKey, fields, descKey) => react.createElement(
        'div',
        { className: 'td-form__group' },
        react.createElement('div', { className: 'td-form__legend' }, t(titleKey)),
        // The policy block is the one place where "defaults, not live values" has
        // to be said out loud: every field below looks like it is in force right
        // now, and the shortcut panel is where the live value for a conversation
        // actually lives.
        descKey === undefined
          ? null
          : react.createElement('div', { className: 'td-form__legenddesc' }, t(descKey)),
        ...fields,
      )

      // Two real anchors, not click handlers: people copy these links into issues
      // and chat threads, and a right-click has to offer "copy link address".
      const promo = react.createElement(
        'div',
        { className: 'td-form__promo' },
        react.createElement('a', {
          href: 'https://github.com/yyyyyyyywsy/dsh-team-dispatch',
          target: '_blank',
          rel: 'noreferrer noopener',
        }, t('promo.star')),
        react.createElement('span', null, '·'),
        react.createElement('a', {
          href: 'https://github.com/yyyyyyyywsy/dsh-team-dispatch/issues',
          target: '_blank',
          rel: 'noreferrer noopener',
        }, t('promo.issue')),
      )

      return react.createElement(
        'div',
        { className: 'td-form' },
        promo,
        snapshot.status === 'loading'
          ? react.createElement('div', { className: 'td-empty' }, t('chip.loading'))
          : null,
        group('group.policy', [
          react.createElement(Field, { key: 'mode', t, name: 'mode' }, select('mode', value.mode, MODES)),
          react.createElement(Field, { key: 'defaultDispatchOn', t, name: 'defaultDispatchOn' },
            toggle('defaultDispatchOn', value.defaultDispatchOn)),
          react.createElement(Field, { key: 'dispatchMode', t, name: 'dispatchMode' }, select('dispatchMode', value.dispatchMode, ['A', 'B'])),
          react.createElement(Field, { key: 'reusePolicy', t, name: 'reusePolicy' },
            choice('reusePolicy', policy, ['reuse', 'new'], 'field.reusePolicy')),
          react.createElement(Field, { key: 'preflightCheck', t, name: 'preflightCheck' },
            toggle('preflightCheck', value.preflightCheck)),
        ], 'group.policy.desc'),
        group('group.runtime', [
          // 这一条是下面那个模型字段的前提：跟着主对话走的时候，固定模型只是个兜底。
          react.createElement(Field, { key: 'followMainModel', t, name: 'followMainModel' },
            toggle('followMainModel', value.followMainModel)),
          react.createElement(Field, { key: 'subagentModel', t, name: 'subagentModel' },
            modelSelect('subagentModel', value.subagentModel)),
          react.createElement(Field, { key: 'subagentReasoning', t, name: 'subagentReasoning' },
            effortSelect('subagentReasoning', value.subagentReasoning, value.subagentModel)),
          react.createElement(Field, { key: 'subagentGoalMode', t, name: 'subagentGoalMode' },
            toggle('subagentGoalMode', value.subagentGoalMode)),
          react.createElement(Field, { key: 'meaningfulSubject', t, name: 'meaningfulSubject' },
            toggle('meaningfulSubject', value.meaningfulSubject)),
          // The cap only means something under enforce; warn never denies, so the
          // field is hidden there rather than sitting there doing nothing.
          mode === 'warn' ? null : react.createElement(Field, { key: 'maxBlockedPerTurn', t, name: 'maxBlockedPerTurn' },
            number('maxBlockedPerTurn', value.maxBlockedPerTurn, 0)),
          react.createElement(Field, { key: 'litterNudges', t, name: 'litterNudges' }, toggle('litterNudges', value.litterNudges)),
          react.createElement(Field, { key: 'redispatchNudge', t, name: 'redispatchNudge' }, toggle('redispatchNudge', value.redispatchNudge)),
          react.createElement(Field, { key: 'resumeInterrupted', t, name: 'resumeInterrupted' },
            toggle('resumeInterrupted', value.resumeInterrupted)),
          // 数字只在上一个开关打开时才有意义，关着就藏起来——跟 maxBlockedPerTurn
          // 在 warn 下不显示是同一个道理：留着只会让人以为调了有用。
          value.resumeInterrupted === false ? null : react.createElement(Field, { key: 'rescueAttempts', t, name: 'rescueAttempts' },
            number('rescueAttempts', value.rescueAttempts, 1)),
          react.createElement(Field, { key: 'deliverGate', t, name: 'deliverGate' },
            toggle('deliverGate', value.deliverGate)),
          // 轮询闸门跟收尾闸门是一对：一个说「可以走」，一个说「走的时候别敲门」。
          // 分开放会有人只关一个，然后纳闷为什么关掉了还在拦。
          react.createElement(Field, { key: 'pollGuard', t, name: 'pollGuard' },
            toggle('pollGuard', value.pollGuard)),
        ]),
        group('group.purge', [
          react.createElement(Field, { key: 'autoPurgeCompleted', t, name: 'autoPurgeCompleted' },
            toggle('autoPurgeCompleted', value.autoPurgeCompleted)),
          react.createElement(Field, { key: 'purgeTiming', t, name: 'purgeTiming' },
            select('purgeTiming', value.purgeTiming, PURGE_TIMINGS, 'field.purgeTiming')),
          react.createElement(Field, { key: 'purgeNudgeLimit', t, name: 'purgeNudgeLimit' },
            number('purgeNudgeLimit', value.purgeNudgeLimit, 0)),
          react.createElement(Field, { key: 'purgeArchive', t, name: 'purgeArchive' },
            toggle('purgeArchive', value.purgeArchive)),
        ]),
        group('group.requirements', [
          react.createElement(Field, { key: 'requirementTracking', t, name: 'requirementTracking' },
            toggle('requirementTracking', value.requirementTracking)),
          react.createElement(Field, { key: 'requirementNudge', t, name: 'requirementNudge' },
            toggle('requirementNudge', value.requirementNudge)),
          react.createElement(Field, { key: 'requirementGate', t, name: 'requirementGate' },
            toggle('requirementGate', value.requirementGate)),
          react.createElement(Field, { key: 'autoPurgeRequirements', t, name: 'autoPurgeRequirements' },
            toggle('autoPurgeRequirements', value.autoPurgeRequirements)),
          react.createElement(Field, { key: 'requirementPurgeTiming', t, name: 'requirementPurgeTiming' },
            select('requirementPurgeTiming', value.requirementPurgeTiming, REQUIREMENT_PURGE_TIMINGS, 'field.requirementPurgeTiming')),
          react.createElement(Field, { key: 'requirementDir', t, name: 'requirementDir' },
            text('requirementDir', value.requirementDir, undefined, true)),
        ], 'group.requirements.desc'),
        group('group.files', [
          react.createElement(Field, { key: 'rosterPath', t, name: 'rosterPath' }, text('rosterPath', value.rosterPath, undefined, true)),
          react.createElement(Field, { key: 'metricsPath', t, name: 'metricsPath' }, text('metricsPath', value.metricsPath, undefined, true)),
          react.createElement(Field, { key: 'rosterBackupDir', t, name: 'rosterBackupDir' },
            text('rosterBackupDir', value.rosterBackupDir, undefined, true)),
        ]),
        error === '' ? null : react.createElement('div', { className: 'td-form__error' }, error),
      )
    }

    // ------------------------------------------------------------------- styles

    /**
     * Inject the stylesheet, returning a disposer.
     *
     * The master switch has to leave no residue, and a `<style>` tag is residue:
     * `enabled: false` removes it along with the three surfaces rather than leaving
     * dead CSS in the document.
     */
    function installStyles () {
      if (typeof document === 'undefined') return () => {}
      const selector = `style[data-plugin-css=${JSON.stringify(STYLE_ID)}]`
      const existing = document.querySelector(selector)
      if (existing !== null) return () => existing.remove()
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-team-dispatch'
      tag.dataset.pluginCss = STYLE_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => tag.remove()
    }

    // -------------------------------------------------------------------- apply

    /** The slots service, captured once so the panel can deep-link into settings. */
    let slotsRef

    /** The host logger, for the helpers that run outside `apply`'s closure. */
    let hostLogger

    /**
     * Register the dictionaries, the styles, and the three surfaces.
     *
     * Registration is conditional: the master switch has to remove the chip, the
     * settings entry and the tab together, and a nav row cannot be removed by
     * rendering `null` — the settings list is built from the slot ledger itself.
     */
    function apply (ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, 'zh-CN': zh, en }), 'team-dispatch: dictionaries')
      const t = ctx.locale.bind(NS)

      const remote = ctx.remote
      slotsRef = ctx.slots
      hostLogger = ctx.logger

      // Projections: the tab's rows come from other plugins' projections, so this
      // half reads the same store the subagent UI reads. The wiring is optional —
      // a build without the service still gets a working chip.
      try {
        ctx.inject(['sessions'], (scope) => {
          const sessions = scope.sessions
          if (sessions === null || typeof sessions !== 'object') return
          // Where the projection values actually live. The list store carries
          // them twice: `byId[id].projectionValues` is the older inline copy and
          // is often empty, while `projectionsBySession[id].values` is what the
          // host's own subagent views read (dsh-better-sidebar does exactly
          // this). Read the live map first and only fall back to the inline
          // copy — reading the wrong one is why spend/cache/turns/steps showed
          // as em dashes while duration and model — which come from different
          // projections — still worked.
          projectionSource =
            typeof sessions.list?.getSnapshot === 'function'
              ? (sessionId) => sessions.list.getSnapshot()?.projectionsBySession?.[sessionId]?.values
              : undefined
          // The live flag, read from the same snapshot but from `byId`. Do not
          // fold this into projectionSource: that one is a display cache and is
          // empty for a session whose projections have not loaded, while this
          // one has to answer for every session the list knows about. Return the
          // whole entry — "the list does not know it" and "the list says not
          // running" are different answers and the caller needs both.
          if (typeof sessions.list?.getSnapshot === 'function') {
            runningSource = (sessionId) => sessions.list.getSnapshot()?.byId?.[sessionId]
          }
          if (projectionSource === undefined && typeof sessions.projectionValues === 'function') {
            projectionSource = (sessionId) => sessions.projectionValues(sessionId)
          }
          if (projectionSource === undefined && typeof sessions.manager?.projectionValues === 'function') {
            projectionSource = (sessionId) => sessions.manager.projectionValues(sessionId)
          }
          if (projectionSource === undefined && typeof sessions.list?.getSnapshot === 'function') {
            projectionSource = (sessionId) => sessions.list.getSnapshot()?.byId?.[sessionId]?.projectionValues
          }
          if (projectionSource === undefined) return
          let unsubscribe
          const cleanup = () => {
            projectionSource = undefined
            runningSource = undefined
            if (typeof unsubscribe === 'function') unsubscribe()
          }
          if (typeof scope.on === 'function') scope.on('dispose', cleanup)
          const subscribeFn = typeof sessions.list?.subscribe === 'function'
            ? (listener) => sessions.list.subscribe(listener)
            : typeof sessions.subscribe === 'function'
              ? (listener) => sessions.subscribe(listener)
              : undefined
          if (subscribeFn === undefined) return
          unsubscribe = subscribeFn(() => {
            store.now = Date.now()
            emit()
          })
        })
      } catch (error) {
        ctx.logger?.warn?.('team-dispatch: session projections unavailable: %s', describeError(error))
      }

      // The form's own channel. `configForms.get(<patch id>)` is the entry the host
      // mounted for this plugin; its `namespace` is the patch id by construction.
      let formScope
      let formOwner
      try {
        ctx.inject(['configForms'], (owner) => {
          formOwner = owner
          if (owner === null || typeof owner !== 'object') return
          if (typeof owner.configForms?.get !== 'function') return
          formScope = owner.configForms.get(ENTRY_IDS[0])
        })
      } catch (error) {
        ctx.logger?.warn?.('team-dispatch: config form unavailable: %s', describeError(error))
      }

      /**
       * The same `savePatch` contract the shipped plugin pages use: mutate through
       * the modern remote, accept the returned view, and fail loudly when the value
       * did not read back — a silent no-op save is worse than an error.
       */
      async function savePatch (patch) {
        const scope = formScope
        if (scope === undefined) throw new Error(t('err.noNamespace'))
        const current = typeof scope.getSnapshot === 'function' ? scope.getSnapshot() : { status: 'loading' }
        if (current.status !== undefined && current.status !== 'ready') throw new Error(t('save.notLoaded'))
        const modern = formOwner && formOwner.remote && formOwner.remote.settings
        const ops = Object.entries(patch).map(([field, value]) => ({ op: 'set', path: [field], value }))
        if (modern && formOwner.configForms) {
          const response = await modern.mutate(ENTRY_IDS[0], ops, current.revision)
          if (response.ok) formOwner.configForms.describe().acceptView(response.value)
          else await formOwner.configForms.describe().load()
          if (!response.ok) throw new Error(response.error?.message ?? response.error?.code ?? t('save.persistFailed'))
        } else if (typeof scope.mutate === 'function') {
          const accepted = await scope.mutate(ops, current.revision)
          if (!accepted) throw new Error(t('save.persistFailed'))
        } else {
          throw new Error(t('save.readonly'))
        }
        const value = typeof scope.getSnapshot === 'function' ? (scope.getSnapshot().value ?? {}) : {}
        const bad = Object.entries(patch).find(([key, next]) => {
          const got = value[key]
          return typeof next === 'object' ? JSON.stringify(got) !== JSON.stringify(next) : got !== next
        })
        if (bad !== undefined) throw new Error(t('save.persistFailed'))
        await refresh(remote)
      }

      /** Register all three surfaces. Idempotent. */
      function register () {
        if (registry.registered) return
        registry.registered = true
        registry.disposers.push(installStyles())

        try {
          registry.disposers.push(ctx.slots.inject(SLOT, () => ctx.slots.register({
            name: SLOT,
            // A list slot rejects a registration without an id; the order puts this
            // chip between prompt-enhance (60) and fast-mode (70).
            id: ENTRY_IDS[0],
            order: 75,
            locale: NS,
            // The composer slot is session-scoped, and the kit calls this factory
            // with the binding key before the actions object, so the first argument
            // is the conversation id. It goes out as `chatId`: standard session
            // props may already own `sessionId`, and a colliding injected prop is a
            // slot-assembly error.
            inject: (sessionId) => ({ remote, chatId: typeof sessionId === 'string' ? sessionId : undefined }),
          }, DispatchChip)))
        } catch (error) {
          ctx.logger?.warn?.('team-dispatch: composer chip not registered: %s', describeError(error))
        }

        try {
          registry.disposers.push(ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: ENTRY_IDS[0],
            order: 40,
            label: () => t('nav'),
            locale: NS,
            inject: () => ({ scope: formScope, savePatch, remote }),
          }, SettingsSection)))
        } catch (error) {
          ctx.logger?.warn?.('team-dispatch: settings section not registered: %s', describeError(error))
        }

        // The nav row's icon is a *separate* list slot with `only: <row id>`; a
        // plugin without one falls back to the shell's generic glyph.
        try {
          registry.disposers.push(ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
            name: 'settings.section.icon',
            id: ENTRY_IDS[0],
            order: 40,
            locale: NS,
            inject: () => ({}),
          }, () => react.createElement(DispatchIcon, { size: 16, state: 'off' }))))
        } catch (error) {
          ctx.logger?.warn?.('team-dispatch: settings icon not registered: %s', describeError(error))
        }

        // One home, and this is it: the strip beside Chat / Trajectory /
        // Context / Bill / Fleet. A right-sidebar pane was the first attempt and
        // it was the wrong place — a per-conversation readout belongs in the
        // strip that switches the conversation's centre column, not in a pane
        // pinned beside it. Do not add a second surface back: two tables over
        // one projection drift apart the first time a column changes.
        try {
          registry.disposers.push(ctx.slots.inject('conversation.view', () => ctx.slots.register({
            name: 'conversation.view',
            id: ENTRY_IDS[0],
            order: 40,
            label: () => t('view.label'),
            locale: NS,
            inject: (sessionId) => ({ remote, t, sessionId: typeof sessionId === 'string' ? sessionId : undefined }),
          }, DispatchView)))
        } catch (error) {
          ctx.logger?.warn?.('team-dispatch: conversation view not registered: %s', describeError(error))
        }
      }

      // Read once to learn the master switch, then keep the three surfaces in step
      // with it: `enabled: false` must leave no chip, no nav row and no tab.
      void (async () => {
        for (const delay of [0, 200, 600, 1500]) {
          if (delay > 0) await sleep(delay)
          const ok = await refresh(remote)
          if (!ok && store.phase === 'absent') continue
          if (store.phase === 'ready') break
        }
        if (store.phase === 'ready' && store.value.enabled === false) {
          ctx.logger?.info?.('team-dispatch: master switch is off, no client surfaces registered')
          return
        }
        register()
      })()

      // The master switch can be flipped from the settings page while the composer
      // is open; re-check on every settings broadcast and add or remove all three.
      try {
        ctx.effect(() => ctx.remote.$on('settings/document-updated', () => {
          void (async () => {
            await refresh(remote)
            if (store.phase !== 'ready') return
            if (store.value.enabled === false) {
              disposeAll()
              return
            }
            register()
          })()
        }), 'team-dispatch: settings broadcast')
      } catch (error) {
        ctx.logger?.warn?.('team-dispatch: settings broadcast unavailable: %s', describeError(error))
      }

      // Close the panel on a click elsewhere or on Escape.
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        const onPointerDown = (event) => {
          if (!store.panelOpen) return
          const target = event && event.target
          if (target && typeof target.closest === 'function' && target.closest('.td-chip') !== null) return
          store.panelOpen = false
          emit()
        }
        const onKeyDown = (event) => {
          if (!store.panelOpen || !event || event.key !== 'Escape') return
          store.panelOpen = false
          emit()
        }
        document.addEventListener('mousedown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        ctx.effect(() => () => {
          document.removeEventListener('mousedown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
        }, 'team-dispatch: panel dismiss')
      }

      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        const onFocus = () => { void refresh(remote) }
        window.addEventListener('focus', onFocus)
        ctx.effect(() => () => window.removeEventListener('focus', onFocus), 'team-dispatch: focus resync')
      }
    }

    exports.apply = apply
    exports.inject = inject
    // Exposed for the UI unit test, which feeds the same fixtures to this copy and
    // to `src/ui.js`: the panel and the settings half must agree on what a switch
    // means, and a drift is a control that looks on and does nothing.
    exports.__internals = Object.freeze({
      COLUMNS,
      COLUMN_FRACTIONS,
      COLUMN_MIN_PX,
      ROW_PADDING,
      COLUMN_GAP,
      visibleColumns,
      gridTemplate,
      formatTokens,
      formatDuration,
      formatSpend,
      cacheHitOf,
      spendOf,
      elapsedMs,
      rowCells,
      parseChoices,
      encodeChoices,
      sanitiseChoices,
      withOwn,
      ownChoice,
      dispatchOnOf,
      dispatchModeOf,
      reusePolicyOf,
      modelChoices,
      effortChoices,
      parseRoute,
      routeLabel,
      defaultRoute,
      columnWidths,
      MODES,
      PURGE_TIMINGS,
      pickNamespace,
      looksLikeThisPlugin,
      ICON_24,
      ICON_16,
    })
    // The fixture harness renders the real components against a fake remote so the
    // styles and markup can be photographed without the whole application. It needs
    // the store (to inject a configuration) and the components themselves; neither
    // is part of the public surface.
    exports.__harness = Object.freeze({
      CSS,
      store,
      emit,
      loadCatalog,
      readRequirements,
      readRows,
      setProjectionSource,
      setRunningSource,
      routeEditor,
      disposeAll,
      registry,
      DispatchChip,
      panelNode,
      RequirementRows,
      SettingsSection,
      DispatchView,
      // 夹具要一份与真组件同一来源的字典。手抄副本每加一条文案就漂移一次，
      // 已经漂过三处（连续派发、meaningfulSubject.desc、两条 modelUnavailable），
      // 表现出来就是截图里写着旧文案 —— 图看着对，话是假的。
      dictionaries: { zh, en },
    })
    return module.exports
  },
})
